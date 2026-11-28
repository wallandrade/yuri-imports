import assert from "node:assert/strict";
import test from "node:test";
import { catalogGrantCacheHit, normalizeGrantIds, takeSharedGrant } from "./catalog-grant-cache";

test("o mesmo carrinho reusa o grant e um id de fora pede outro", () => {
  const now = 1_000_000;
  const cache = { ids: ["a", "b"], grant: "token", exp: now + 60_000 };
  assert.equal(catalogGrantCacheHit(cache, ["b", "a"], now), "token");
  assert.equal(catalogGrantCacheHit(cache, ["a"], now), "token");
  assert.equal(catalogGrantCacheHit(cache, ["a", "c"], now), null);
  assert.equal(catalogGrantCacheHit(cache, ["a"], now + 50_000), null);
});

test("quem espera o grant fica com o token, mesmo se outro conjunto gravar por cima", async () => {
  const inflight = new Map<string, Promise<string | null>>();
  let release: (value: string | null) => void = () => {};
  const first = takeSharedGrant(inflight, ["a", "b"], () => new Promise((resolve) => {
    release = resolve;
  }));
  const waiter = takeSharedGrant(inflight, ["a"], () => Promise.resolve("nao-deve"));
  release("token-ab");
  assert.equal(await waiter, "token-ab");
  assert.equal(await first, "token-ab");
});

test("ids do grant saem únicos, ordenados e no teto", () => {
  assert.deepEqual(normalizeGrantIds([" b ", "a", "b", ""]), ["a", "b"]);
  assert.equal(normalizeGrantIds(Array.from({ length: 50 }, (_, index) => `p${index}`)).length, 40);
});
