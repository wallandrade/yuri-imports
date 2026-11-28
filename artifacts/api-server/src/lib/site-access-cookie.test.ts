import assert from "node:assert/strict";
import test from "node:test";
import { readSiteAccessToken, signSiteAccessToken, siteAccessFingerprintMatches, SITE_ACCESS_TTL_MS } from "./site-access-cookie";

const SECRET = "x".repeat(40);
const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const FP = "abc123def4567890";

test("cookie assinado abre e o token adulterado não", () => {
  const token = signSiteAccessToken({ kind: "site", now: NOW, secret: SECRET, fingerprint: FP });
  assert.equal(readSiteAccessToken(token, SECRET, NOW + 1000).ok, true);
  const flipped = `${token.slice(0, -1)}${token.endsWith("a") ? "b" : "a"}`;
  const bad = readSiteAccessToken(flipped, SECRET, NOW + 1000);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.reason, "invalid");
  assert.equal(readSiteAccessToken(token, "y".repeat(40), NOW + 1000).ok, false);
});

test("cookie expirado não libera", () => {
  const token = signSiteAccessToken({ kind: "site", now: NOW, ttlMs: 1000, secret: SECRET, fingerprint: FP });
  const expired = readSiteAccessToken(token, SECRET, NOW + 1000);
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.reason, "expired");
  const fresh = readSiteAccessToken(token, SECRET, NOW + 999);
  assert.equal(fresh.ok, true);
});

test("trocar a senha invalida o cookie antigo", () => {
  const token = signSiteAccessToken({ kind: "site", now: NOW, secret: SECRET, fingerprint: FP });
  const parsed = readSiteAccessToken(token, SECRET, NOW + 1);
  assert.equal(siteAccessFingerprintMatches(parsed, "site", FP), true);
  assert.equal(siteAccessFingerprintMatches(parsed, "site", "outra-impressao"), false);
  assert.equal(siteAccessFingerprintMatches(parsed, "payment", FP), false);
});

test("cookie de pagamento não vale como senha do site", () => {
  const token = signSiteAccessToken({ kind: "payment", now: NOW, secret: SECRET, ttlMs: SITE_ACCESS_TTL_MS, fingerprint: FP });
  const parsed = readSiteAccessToken(token, SECRET, NOW + 1);
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.kind, "payment");
});
