import assert from "node:assert/strict";
import test from "node:test";

import {
  HOME_SELLER_ROTATION_SLUGS,
  nextRotationCounter,
  normalizeCheckoutSellerCode,
  pickRotationSlug,
} from "./home-seller-rotation";

test("slug vazio vira null", () => {
  assert.equal(normalizeCheckoutSellerCode(""), null);
  assert.equal(normalizeCheckoutSellerCode("  "), null);
  assert.equal(normalizeCheckoutSellerCode(undefined), null);
});

test("slug é normalizado em minúsculas", () => {
  assert.equal(normalizeCheckoutSellerCode("Poly"), "poly");
  assert.equal(normalizeCheckoutSellerCode(" YURI "), "yuri");
});

test("rodízio da home é poly, yuri e 123, um por compra", () => {
  const slugs = [...HOME_SELLER_ROTATION_SLUGS];
  assert.deepEqual(slugs, ["poly", "yuri", "123"]);
  assert.equal(pickRotationSlug(slugs, 1), "poly");
  assert.equal(pickRotationSlug(slugs, 2), "yuri");
  assert.equal(pickRotationSlug(slugs, 3), "123");
  assert.equal(pickRotationSlug(slugs, 4), "poly");
  assert.equal(pickRotationSlug(slugs, 5), "yuri");
  assert.equal(pickRotationSlug(slugs, 6), "123");
});

test("contador já gravado continua no ciclo de 3 sem zerar", () => {
  const slugs = [...HOME_SELLER_ROTATION_SLUGS];
  for (const current of [1, 2, 8, 47, 100]) {
    const next = nextRotationCounter(current);
    assert.equal(next, current + 1);
    assert.equal(pickRotationSlug(slugs, next), slugs[(next - 1) % slugs.length]);
  }
});

test("contador inválido cai no primeiro vendedor", () => {
  assert.equal(pickRotationSlug(["poly", "yuri"], 0), "poly");
  assert.equal(pickRotationSlug(["poly", "yuri"], Number.NaN), "poly");
  assert.equal(pickRotationSlug([...HOME_SELLER_ROTATION_SLUGS], 0), "poly");
  assert.equal(pickRotationSlug([...HOME_SELLER_ROTATION_SLUGS], Number.NaN), "poly");
});

test("lista vazia não escolhe ninguém", () => {
  assert.equal(pickRotationSlug([], 1), null);
});

test("próximo contador incrementa a partir de 0", () => {
  assert.equal(nextRotationCounter(0), 1);
  assert.equal(nextRotationCounter(1), 2);
  assert.equal(nextRotationCounter(-3), 1);
});
