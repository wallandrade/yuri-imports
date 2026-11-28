import assert from "node:assert/strict";
import test from "node:test";
import { hashSitePassword, matchSitePassword, sitePasswordIsHashed, sitePasswordSaveError } from "./site-password-secret";

test("senha legada em texto puro confere e pede regravação, sem devolver o valor", () => {
  const legacy = matchSitePassword("segredo", "segredo");
  assert.equal(legacy.ok, true);
  assert.equal(legacy.legacy, true);
  const wrong = matchSitePassword("outra", "segredo");
  assert.equal(wrong.ok, false);
  assert.equal(wrong.legacy, true);
});

test("senha nova fica em scrypt e a comparação não usa o texto puro", () => {
  const stored = hashSitePassword("segredo-novo");
  assert.equal(sitePasswordIsHashed(stored), true);
  assert.equal(stored.includes("segredo-novo"), false);
  const ok = matchSitePassword("segredo-novo", stored);
  assert.equal(ok.ok, true);
  assert.equal(ok.legacy, false);
  assert.equal(matchSitePassword("errada", stored).ok, false);
});

test("senha nova curta é recusada", () => {
  assert.equal(sitePasswordSaveError("12345") !== null, true);
  assert.equal(sitePasswordSaveError("123456"), null);
});
