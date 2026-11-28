import assert from "node:assert/strict";
import test from "node:test";
import { catalogGrantCacheHit, normalizeGrantIds } from "./catalog-grant-cache";

test("o mesmo carrinho reusa o grant e um id de fora pede outro", () => {
  const now = 1_000_000;
  const cache = { ids: ["a", "b"], grant: "token", exp: now + 60_000 };
  assert.equal(catalogGrantCacheHit(cache, ["b", "a"], now), "token");
  assert.equal(catalogGrantCacheHit(cache, ["a"], now), "token");
  assert.equal(catalogGrantCacheHit(cache, ["a", "c"], now), null);
  assert.equal(catalogGrantCacheHit(cache, ["a"], now + 50_000), null);
});

test("ids do grant saem únicos, ordenados e no teto", () => {
  assert.deepEqual(normalizeGrantIds([" b ", "a", "b", ""]), ["a", "b"]);
  assert.equal(normalizeGrantIds(Array.from({ length: 50 }, (_, index) => `p${index}`)).length, 40);
});
