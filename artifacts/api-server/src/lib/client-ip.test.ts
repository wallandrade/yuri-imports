import assert from "node:assert/strict";
import test from "node:test";
import {
  UNVERIFIED_CLIENT_KEY,
  clientIpLogFields,
  clientIpSampleLog,
  limitForSource,
  parseClientIpEnforce,
  parseUnverifiedRateMax,
  reservationClientIp,
  resolveClientIp,
  selectRateLimitClient,
  shouldSampleClientIp,
} from "./client-ip";

const SECRET = "a".repeat(32);

function lookup(headers: Record<string, string>, secret: string | null = SECRET) {
  return resolveClientIp({
    get: (name) => headers[name.toLowerCase()],
    secret,
  });
}

test("reserva da página usa o visitante da Vercel e ignora o ingress", () => {
  const headers: Record<string, string> = {
    "x-storefront-proxy-secret": SECRET,
    "x-real-ip": "203.0.113.10",
  };
  assert.equal(reservationClientIp({ get: (name) => headers[name.toLowerCase()], secret: SECRET }), "203.0.113.10");
  assert.equal(reservationClientIp({ get: () => undefined, secret: SECRET }), null);
  assert.equal(reservationClientIp({
    get: (name) => (name.toLowerCase() === "x-real-ip" ? "203.0.113.10" : undefined),
    secret: "curto",
  }), null);
});

test("atrás da Vercel o visitante é o x-real-ip, não o primeiro encaminhado", () => {
  const decision = lookup({
    "x-storefront-proxy-secret": SECRET,
    "x-real-ip": "203.0.113.10",
    "x-forwarded-for": "198.51.100.1, 203.0.113.10",
    "x-vercel-forwarded-for": "198.51.100.9",
    "do-connecting-ip": "76.76.21.21",
  });
  assert.equal(decision.source, "vercel");
  assert.equal(decision.ip, "203.0.113.10");
});

test("lista no x-real-ip usa o último salto, nunca o primeiro", () => {
  const decision = lookup({
    "x-storefront-proxy-secret": SECRET,
    "x-real-ip": "198.51.100.1, 203.0.113.50",
  });
  assert.equal(decision.ip, "203.0.113.50");
});

test("sem x-real-ip o último de x-forwarded-for é o salto da Vercel", () => {
  const decision = lookup({
    "x-storefront-proxy-secret": SECRET,
    "x-forwarded-for": "198.51.100.9, 203.0.113.8",
    "x-vercel-forwarded-for": "203.0.113.77",
  });
  assert.equal(decision.ip, "203.0.113.8");
  assert.notEqual(decision.ip, "198.51.100.9");
  assert.notEqual(decision.ip, "203.0.113.77");
});

test("direto na DO ignora do-connecting-ip e headers forjados", () => {
  const decision = lookup({
    "do-connecting-ip": "203.0.113.40",
    "x-forwarded-for": "203.0.113.41",
    "x-real-ip": "203.0.113.42",
    "x-vercel-forwarded-for": "203.0.113.43",
  }, null);
  assert.equal(decision.source, "unverified");
  assert.equal(decision.ip, UNVERIFIED_CLIENT_KEY);
});

test("header forjado sem o segredo não abre balde novo", () => {
  const keys = ["203.0.113.1", "203.0.113.2", "198.51.100.7"].map((forged) => lookup({
    "x-forwarded-for": `1.1.1.1, ${forged}`,
    "do-connecting-ip": forged,
    "x-vercel-forwarded-for": forged,
    "x-real-ip": forged,
    "x-storefront-proxy-secret": "b".repeat(32),
  }).ip);
  assert.deepEqual(keys, [UNVERIFIED_CLIENT_KEY, UNVERIFIED_CLIENT_KEY, UNVERIFIED_CLIENT_KEY]);
});

test("muitos clientes atrás do mesmo proxy ficam em IPs distintos", () => {
  const chosen = new Set(Array.from({ length: 45 }, (_, index) => lookup({
    "x-storefront-proxy-secret": SECRET,
    "x-real-ip": `203.0.113.${index + 1}`,
    "x-forwarded-for": "198.51.100.1, 76.76.21.21",
    "do-connecting-ip": "76.76.21.21",
  }).ip));
  assert.equal(chosen.size, 45);
  assert.equal(chosen.has("76.76.21.21"), false);
  assert.equal(chosen.has(UNVERIFIED_CLIENT_KEY), false);
});

test("segredo curto ou ausente não autentica a Vercel", () => {
  const headers = {
    "x-storefront-proxy-secret": "curto",
    "x-real-ip": "203.0.113.15",
  };
  assert.equal(lookup(headers, "curto").ip, UNVERIFIED_CLIENT_KEY);
  assert.equal(lookup(headers, "").ip, UNVERIFIED_CLIENT_KEY);
  assert.equal(lookup({ "x-storefront-proxy-secret": SECRET }).ip, UNVERIFIED_CLIENT_KEY);
});

test("só true liga CLIENT_IP_ENFORCE, sem diferença de maiúsculas", () => {
  assert.deepEqual(parseClientIpEnforce(""), { enabled: false, invalid: false });
  assert.deepEqual(parseClientIpEnforce(undefined), { enabled: false, invalid: false });
  assert.deepEqual(parseClientIpEnforce("false"), { enabled: false, invalid: false });
  assert.deepEqual(parseClientIpEnforce("TRUE"), { enabled: true, invalid: false });
  assert.deepEqual(parseClientIpEnforce("True"), { enabled: true, invalid: false });
  for (const bad of ["1", "yes", "on", "lixo"]) {
    assert.deepEqual(parseClientIpEnforce(bad), { enabled: false, invalid: true }, bad);
  }
});

test("RL_UNVERIFIED_MAX: vazio, lixo, zero, negativo, 5, 1000 e acima do teto", () => {
  assert.deepEqual(parseUnverifiedRateMax(""), { max: 5, ignored: false, clamped: false });
  assert.deepEqual(parseUnverifiedRateMax("lixo"), { max: 5, ignored: true, clamped: false });
  assert.deepEqual(parseUnverifiedRateMax("0"), { max: 5, ignored: true, clamped: false });
  assert.deepEqual(parseUnverifiedRateMax("-4"), { max: 5, ignored: true, clamped: false });
  assert.deepEqual(parseUnverifiedRateMax("5"), { max: 5, ignored: false, clamped: false });
  assert.deepEqual(parseUnverifiedRateMax("1000"), { max: 1000, ignored: false, clamped: false });
  assert.deepEqual(parseUnverifiedRateMax("999999"), { max: 1000, ignored: false, clamped: true });
  for (const bad of ["1e3", "0x10", "2.9"]) {
    assert.deepEqual(parseUnverifiedRateMax(bad), { max: 5, ignored: true, clamped: false }, bad);
  }
});

test("o teto unverified é o da env e pode passar do teto da rota", () => {
  const visitor = { windowMs: 600_000, max: 40 };
  assert.deepEqual(limitForSource(visitor, "vercel", 5), visitor);
  assert.equal(limitForSource(visitor, "unverified", 5).max, 5);
  assert.equal(limitForSource(visitor, "unverified", 80).max, 80);
  assert.equal(limitForSource(visitor, "unverified").max, 5);
});

test("modo off limita pelo primeiro IP e o log continua na regra nova", () => {
  const selected = selectRateLimitClient({
    get: (name) => {
      if (name === "x-storefront-proxy-secret") return SECRET;
      if (name === "x-real-ip") return "203.0.113.8";
      if (name === "x-forwarded-for") return "198.51.100.1, 203.0.113.8";
      return undefined;
    },
    secret: SECRET,
    enforce: false,
  });
  assert.equal(selected.limitIp, "198.51.100.1");
  assert.equal(selected.observed.source, "vercel");
  assert.equal(selected.observed.ip, "203.0.113.8");
  const log = clientIpSampleLog({
    enforce: false,
    observedIp: selected.observed.ip,
    observedSource: selected.observed.source,
    limitIp: selected.limitIp,
    secret: SECRET,
  });
  assert.equal(log.enforce, "off");
  assert.equal(log.source, "vercel");
  assert.equal(typeof log.passwordKey, "string");
  assert.notEqual(log.passwordKey, log.ipHash);
  const raw = JSON.stringify(log);
  assert.equal(raw.includes("203.0.113"), false);
  assert.equal(raw.includes("198.51.100"), false);
});

test("modo off usa o primeiro IP da main e 50 clientes não estouram o teto", () => {
  const buckets = new Map<string, number>();
  let blocked = 0;
  for (let index = 1; index <= 50; index += 1) {
    const selected = selectRateLimitClient({
      get: (name) => name === "x-forwarded-for" ? `203.0.113.${index}, 76.76.21.21` : undefined,
      reqIp: "100.127.0.1",
      secret: SECRET,
      enforce: false,
    });
    assert.equal(selected.limitIp, `203.0.113.${index}`);
    assert.equal(selected.enforce, false);
    const next = (buckets.get(selected.limitIp) ?? 0) + 1;
    buckets.set(selected.limitIp, next);
    if (next > 40) blocked += 1;
  }
  assert.equal(buckets.size, 50);
  assert.equal(blocked, 0);
});

test("modo on: o sexto unverified leva 429 e o modo off não aplica o teto 5", () => {
  function run(enforce: boolean) {
    const buckets = new Map<string, number>();
    let blocked = 0;
    for (let index = 1; index <= 6; index += 1) {
      const selected = selectRateLimitClient({
        get: (name) => name === "x-forwarded-for" ? `198.51.100.${index}` : undefined,
        reqIp: "100.127.0.1",
        secret: SECRET,
        enforce,
      });
      const max = enforce
        ? limitForSource({ windowMs: 1, max: 40 }, selected.observed.source, 5).max
        : 40;
      const next = (buckets.get(selected.limitIp) ?? 0) + 1;
      buckets.set(selected.limitIp, next);
      if (next > max) blocked += 1;
    }
    return { blocked, keys: buckets.size };
  }
  assert.deepEqual(run(true), { blocked: 1, keys: 1 });
  assert.deepEqual(run(false), { blocked: 0, keys: 6 });
});

test("o log leva o source e um HMAC truncado, sem o IP", () => {
  const fields = clientIpLogFields("203.0.113.10", "vercel", SECRET);
  assert.equal(fields.source, "vercel");
  assert.equal(fields.ipHash?.length, 12);
  assert.equal(fields.ipHash?.includes("203.0.113.10"), false);
  assert.equal(clientIpLogFields("203.0.113.11", "vercel", SECRET).ipHash === fields.ipHash, false);
  assert.equal(clientIpLogFields("203.0.113.10", "vercel", "curto").ipHash, null);
  const raw = JSON.stringify(fields);
  assert.equal(raw.includes("203.0.113"), false);
  assert.equal(raw.includes("do-connecting-ip"), false);
});

test("amostra do log pega a primeira chamada e depois uma a cada 50", () => {
  assert.equal(shouldSampleClientIp(1), true);
  assert.equal(shouldSampleClientIp(2), false);
  assert.equal(shouldSampleClientIp(50), true);
  assert.equal(shouldSampleClientIp(51), false);
});
