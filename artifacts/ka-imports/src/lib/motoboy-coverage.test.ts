import assert from "node:assert/strict";
import test from "node:test";

import { fetchMotoboyCoverage, MOTOBOY_COVERAGE_TIMEOUT_MS } from "./motoboy-coverage";

test("timeout da consulta de motoboy é 15 s", () => {
  assert.equal(MOTOBOY_COVERAGE_TIMEOUT_MS, 15_000);
});

test("429 e timeout da cobertura não mostram motoboy", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => ({
      ok: false,
      status: 429,
      json: async () => ({
        error: "RATE_LIMITED",
        message: "Muitas consultas de entrega. Tente novamente em alguns minutos.",
      }),
    })) as typeof fetch;
    assert.deepEqual(
      await fetchMotoboyCoverage("https://api.example", { cep: "09895040" }),
      { match: null, consult: false },
    );

    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => new Promise((_resolve, reject) => {
      const fail = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      const timer = setTimeout(fail, 80);
      if (init?.signal?.aborted) {
        clearTimeout(timer);
        fail();
        return;
      }
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        fail();
      }, { once: true });
    })) as typeof fetch;
    const started = Date.now();
    assert.deepEqual(
      await fetchMotoboyCoverage("https://api.example", { cep: "09895040", signal: AbortSignal.timeout(50) }),
      { match: null, consult: false },
    );
    assert.ok(Date.now() - started < 1000);
  } finally {
    globalThis.fetch = original;
  }
});
