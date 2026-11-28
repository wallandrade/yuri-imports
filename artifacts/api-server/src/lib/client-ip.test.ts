import assert from "node:assert/strict";
import test from "node:test";
import { UNVERIFIED_CLIENT_KEY, resolveClientIp, shouldSampleClientIp } from "./client-ip";

const SECRET = "a".repeat(32);

function lookup(headers: Record<string, string>, reqIp = "100.127.0.8", secret: string | null = SECRET) {
  return resolveClientIp({
    get: (name) => headers[name.toLowerCase()],
    reqIp,
    secret,
  });
}

test("atrás da Vercel cada visitante fica no próprio IP", () => {
  const decision = lookup({
    "x-storefront-proxy-secret": SECRET,
    "x-vercel-forwarded-for": "203.0.113.10",
    "x-forwarded-for": "198.51.100.2",
    "do-connecting-ip": "76.76.21.21",
    "x-real-ip": "203.0.113.99",
  });
  assert.equal(decision.source, "vercel");
  assert.equal(decision.ip, "203.0.113.10");
  assert.equal(decision.doConnectingIp, "76.76.21.21");
  assert.equal(decision.reqIp, "100.127.0.8");
});

test("direto na DO não usa do-connecting-ip nem o x-forwarded-for", () => {
  const decision = lookup({
    "do-connecting-ip": "203.0.113.40",
    "x-forwarded-for": "203.0.113.41",
    "x-real-ip": "203.0.113.42",
    "x-vercel-forwarded-for": "203.0.113.43",
  }, "100.127.0.9", null);
  assert.equal(decision.source, "unverified");
  assert.equal(decision.ip, UNVERIFIED_CLIENT_KEY);
  assert.equal(decision.doConnectingIp, "203.0.113.40");
});

test("header forjado sem o segredo não abre balde novo", () => {
  const keys = ["203.0.113.1", "203.0.113.2", "198.51.100.7"].map((forged) => lookup({
    "x-forwarded-for": forged,
    "do-connecting-ip": forged,
    "x-vercel-forwarded-for": forged,
    "x-real-ip": forged,
    "x-storefront-proxy-secret": "b".repeat(32),
  }, "100.127.0.1").ip);
  assert.deepEqual(keys, [UNVERIFIED_CLIENT_KEY, UNVERIFIED_CLIENT_KEY, UNVERIFIED_CLIENT_KEY]);
});

test("com o segredo o x-forwarded-for forjado não troca o visitante", () => {
  const decision = lookup({
    "x-storefront-proxy-secret": SECRET,
    "x-vercel-forwarded-for": "203.0.113.8",
    "x-forwarded-for": "198.51.100.9, 203.0.113.8",
    "do-connecting-ip": "198.51.100.9",
  });
  assert.equal(decision.ip, "203.0.113.8");
});

test("muitos clientes atrás do mesmo proxy da Vercel não dividem o balde", () => {
  const ips = Array.from({ length: 45 }, (_, index) => `203.0.113.${index + 1}`);
  const chosen = new Set(ips.map((ip) => lookup({
    "x-storefront-proxy-secret": SECRET,
    "x-vercel-forwarded-for": ip,
    "do-connecting-ip": "76.76.21.21",
    "x-forwarded-for": "100.127.0.4",
  }).ip));
  assert.equal(chosen.size, 45);
  assert.equal(chosen.has("76.76.21.21"), false);
  assert.equal(chosen.has(UNVERIFIED_CLIENT_KEY), false);
});

test("segredo curto ou ausente não autentica a Vercel", () => {
  const headers = {
    "x-storefront-proxy-secret": "curto",
    "x-vercel-forwarded-for": "203.0.113.15",
  };
  assert.equal(lookup(headers, "100.127.0.1", "curto").ip, UNVERIFIED_CLIENT_KEY);
  assert.equal(lookup(headers, "100.127.0.1", "").ip, UNVERIFIED_CLIENT_KEY);
  assert.equal(lookup({
    "x-storefront-proxy-secret": SECRET,
  }).ip, UNVERIFIED_CLIENT_KEY);
});

test("amostra do log pega a primeira chamada e depois uma a cada 50", () => {
  assert.equal(shouldSampleClientIp(1), true);
  assert.equal(shouldSampleClientIp(2), false);
  assert.equal(shouldSampleClientIp(50), true);
  assert.equal(shouldSampleClientIp(51), false);
});
