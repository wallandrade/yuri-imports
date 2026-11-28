import assert from "node:assert/strict";
import test from "node:test";
import {
  UNVERIFIED_CLIENT_KEY,
  UNVERIFIED_RATE_MAX,
  clientIpLogFields,
  limitForSource,
  resolveClientIp,
  shouldSampleClientIp,
} from "./client-ip";

const SECRET = "a".repeat(32);

function lookup(headers: Record<string, string>, secret: string | null = SECRET) {
  return resolveClientIp({
    get: (name) => headers[name.toLowerCase()],
    secret,
  });
}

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

test("o balde sem prova tem teto menor que o do visitante", () => {
  const visitor = { windowMs: 600_000, max: 40 };
  assert.deepEqual(limitForSource(visitor, "vercel"), visitor);
  assert.deepEqual(limitForSource(visitor, "unverified"), { windowMs: 600_000, max: UNVERIFIED_RATE_MAX });
  assert.equal(UNVERIFIED_RATE_MAX < 40, true);
  assert.deepEqual(limitForSource({ windowMs: 600_000, max: 3 }, "unverified").max, 3);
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
