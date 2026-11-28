import assert from "node:assert/strict";
import test from "node:test";
import { createPasswordAttemptLimiter, VERIFY_PASSWORD_PATH } from "./site-password-attempts";

test("a rota de senha entra no limite público", () => {
  assert.equal(VERIFY_PASSWORD_PATH, "/api/verify-password");
});

test("muitas tentativas bloqueiam por um tempo e o acerto zera", () => {
  const limiter = createPasswordAttemptLimiter({
    windowMs: 1_000,
    maxRequests: 3,
    maxFailures: 2,
    blockMs: 5_000,
  });
  const now = 1_000_000;
  assert.equal(limiter.take("1.1.1.1", now).ok, true);
  assert.equal(limiter.take("1.1.1.1", now).ok, true);
  assert.equal(limiter.take("1.1.1.1", now).ok, true);
  const blocked = limiter.take("1.1.1.1", now);
  assert.equal(blocked.ok, false);
  assert.equal(limiter.fail("2.2.2.2", now).blocked, false);
  const lock = limiter.fail("2.2.2.2", now);
  assert.equal(lock.blocked, true);
  assert.equal(limiter.take("2.2.2.2", now + 1).ok, false);
  assert.equal(limiter.take("2.2.2.2", now + 5_000).ok, true);
  limiter.succeed("1.1.1.1");
  assert.equal(limiter.take("1.1.1.1", now).ok, true);
});
