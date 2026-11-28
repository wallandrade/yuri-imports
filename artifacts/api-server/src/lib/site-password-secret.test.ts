import assert from "node:assert/strict";
import test from "node:test";
import { hashSitePassword, markPlaintextPasswordsRejected, matchSitePassword, planLegacyPasswordUpgrade, plaintextRejectionDecision, resetPlaintextPasswordsRejectedForTests, sitePasswordIsHashed, sitePasswordSaveError } from "./site-password-secret";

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

test("senha nova curta é recusada e a atual mais curta ainda confere até a migração", () => {
  assert.equal(sitePasswordSaveError("123456789") !== null, true);
  assert.equal(sitePasswordSaveError("1234567890"), null);
  const legacy = matchSitePassword("abc", "abc");
  assert.equal(legacy.ok, true);
  assert.equal(legacy.legacy, true);
  const plan = planLegacyPasswordUpgrade("abc");
  assert.equal(plan.changed, true);
  if (plan.changed) {
    assert.equal(plan.next.includes("abc"), false);
    assert.equal(matchSitePassword("abc", plan.next).ok, true);
  }
  assert.equal(planLegacyPasswordUpgrade(hashSitePassword("ja-hash")).changed, false);
  assert.equal(matchSitePassword("abc", "abc").ok, true);
  assert.equal(matchSitePassword("abc", "abc", { rejectPlaintext: true }).ok, false);
});

test("texto puro só é recusado se a passagem gravou", () => {
  assert.equal(plaintextRejectionDecision(false, true), "unchanged");
  assert.equal(plaintextRejectionDecision(true, true), "reject");
  assert.equal(plaintextRejectionDecision(true, false), "allow");
  resetPlaintextPasswordsRejectedForTests();
  assert.equal(matchSitePassword("ainda-pura", "ainda-pura").ok, true);
});

test("depois da conversão o texto puro deixa de entrar e o hash continua valendo", () => {
  resetPlaintextPasswordsRejectedForTests();
  try {
    assert.equal(matchSitePassword("senha-atual", "senha-atual").ok, true);
    markPlaintextPasswordsRejected();
    assert.equal(matchSitePassword("senha-atual", "senha-atual").ok, false);
    const plan = planLegacyPasswordUpgrade("senha-atual");
    assert.equal(plan.changed, true);
    if (plan.changed) assert.equal(matchSitePassword("senha-atual", plan.next).ok, true);
  } finally {
    resetPlaintextPasswordsRejectedForTests();
  }
});
