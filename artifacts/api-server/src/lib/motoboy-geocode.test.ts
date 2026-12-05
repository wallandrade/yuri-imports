import assert from "node:assert/strict";
import test, { describe } from "node:test";

import { CEP_FETCH_MAX, runCepFetch, runFallbackFetch } from "./geocode-inflight";
import { resolveMotoboyCoverageKm, MOTOBOY_COVERAGE_BUDGET_MS } from "./motoboy-quote-budget";
import { estimateDistanceKmToCustomerCity, GEO_DISTANCE_CACHE_MAX, geoDistanceCacheSizeForTests, rememberGeoDistanceForTests } from "./geo-distance";
import { haversineKm, quoteMotoboyDistance, SE_COORDINATES } from "./motoboy-distance";
import { motoboyCoverageLookupRateRule, MOTOBOY_LOOKUP_RATE_MESSAGE } from "./motoboy-lookup-rate";
import { NOMINATIM_SKIP, paceNominatim, resetNominatimPaceForTests } from "./nominatim-pace";
import {
  BRASIL_API_SP_STUB,
  chooseMotoboyCepCoordinates,
  geocodeCepBrasilApi,
  geocodeMotoboyCep,
  geocodeOriginCep,
  sharedFetchCountForTests,
  maskMotoboyCep,
  MOTOBOY_AWESOME_TIMEOUT_MS,
  MOTOBOY_GEOCODE_BUDGET_MS,
  MOTOBOY_GEOCODE_CACHE_MAX,
  MOTOBOY_GEOCODE_MISS_TTL_MS,
  MOTOBOY_ORIGIN_TRANSIENT_TTL_MS,
  nominatimPlaceAccepted,
  parseAwesomeApiCoordinates,
  parseBrasilApiCoordinates,
  resetMotoboyGeocodeCacheForTests,
  setMotoboyGeocodeBudgetForTests,
  setMotoboyGeocodeClockForTests,
  trimOldestEntries,
} from "./motoboy-geocode";

const SBC_CITY = { lat: -23.7080345, lng: -46.5506747 };
const SBC_STREET = { lat: -23.7011858, lng: -46.5733349 };

test("parseBrasilApiCoordinates lê location.coordinates", () => {
  const coords = parseBrasilApiCoordinates({
    location: { coordinates: { latitude: "-23.550385", longitude: "-46.633956" } },
  });
  assert.ok(coords);
  assert.ok(Math.abs(coords.lat - (-23.550385)) < 1e-6);
  assert.ok(Math.abs(coords.lng - (-46.633956)) < 1e-6);
});

test("parseBrasilApiCoordinates ignora 0,0 e vazio", () => {
  assert.equal(parseBrasilApiCoordinates({ location: { coordinates: { latitude: "0", longitude: "0" } } }), null);
  assert.equal(parseBrasilApiCoordinates({ location: { coordinates: {} } }), null);
  assert.equal(parseBrasilApiCoordinates({}), null);
});

test("parseAwesomeApiCoordinates lê lat/lng", () => {
  const coords = parseAwesomeApiCoordinates({ lat: "-23.61001", lng: "-46.42842" });
  assert.ok(coords);
  assert.ok(Math.abs(coords.lat - (-23.61001)) < 1e-6);
  assert.ok(Math.abs(coords.lng - (-46.42842)) < 1e-6);
  assert.equal(parseAwesomeApiCoordinates({}), null);
  assert.equal(parseAwesomeApiCoordinates({ lat: "0", lng: "0" }), null);
});

test("fontes que batem usam a BrasilAPI", () => {
  const brasil = { lat: -23.560262, lng: -46.561531 };
  const alternate = { lat: -23.5608, lng: -46.562 };
  const chosen = chooseMotoboyCepCoordinates({ cep: "03338000", brasilApi: brasil, alternate });
  assert.deepEqual(chosen, brasil);
});

test("08381-173 divergente usa a AwesomeAPI, não o pino da Sé", () => {
  const chosen = chooseMotoboyCepCoordinates({
    cep: "08381173",
    brasilApi: BRASIL_API_SP_STUB,
    alternate: { lat: -23.61001, lng: -46.42842 },
  });
  assert.ok(chosen);
  assert.ok(Math.abs(chosen.lat - (-23.61001)) < 1e-6);
  assert.ok(Math.abs(chosen.lng - (-46.42842)) < 1e-6);
});

test("só o pino genérico fora do CEP 010 não precifica km", () => {
  assert.equal(chooseMotoboyCepCoordinates({
    cep: "08381173",
    brasilApi: BRASIL_API_SP_STUB,
    alternate: null,
  }), null);
  assert.equal(chooseMotoboyCepCoordinates({
    cep: "03338000",
    brasilApi: BRASIL_API_SP_STUB,
    alternate: BRASIL_API_SP_STUB,
  }), null);
});

test("CEP 010 pode ficar no pino ao lado da Sé", () => {
  const chosen = chooseMotoboyCepCoordinates({
    cep: "01001000",
    brasilApi: BRASIL_API_SP_STUB,
    alternate: null,
  });
  assert.deepEqual(chosen, BRASIL_API_SP_STUB);
});

test("CEP do log esconde o sufixo", () => {
  assert.equal(maskMotoboyCep("09895040"), "09895-***");
  assert.equal(maskMotoboyCep("09895-040"), "09895-***");
});

test("AwesomeAPI espera 8 s, a falha dura 5 min e o prazo total é de 12 s", () => {
  assert.equal(MOTOBOY_AWESOME_TIMEOUT_MS, 8000);
  assert.equal(MOTOBOY_GEOCODE_MISS_TTL_MS, 5 * 60 * 1000);
  assert.equal(MOTOBOY_GEOCODE_BUDGET_MS, 12_000);
  assert.ok(MOTOBOY_GEOCODE_BUDGET_MS >= 10_000 && MOTOBOY_GEOCODE_BUDGET_MS <= 12_000);
  assert.equal(MOTOBOY_GEOCODE_CACHE_MAX, 5000);
});

test("Nominatim exige a UF e o município do ViaCEP, sem preço pelo centro", () => {
  assert.equal(nominatimPlaceAccepted({
    uf: "SP",
    viaCepCity: "São Paulo",
    stateCode: "SP",
    stateName: "São Paulo",
    municipality: "São Paulo",
    kind: "residential",
  }), true);
  assert.equal(nominatimPlaceAccepted({
    uf: "SP",
    viaCepCity: "São Paulo",
    stateCode: "RJ",
    stateName: "Rio de Janeiro",
    municipality: "São Paulo",
    kind: "residential",
  }), false);
  assert.equal(nominatimPlaceAccepted({
    uf: "SP",
    viaCepCity: "São Paulo",
    stateCode: "SP",
    municipality: "Taubaté",
    kind: "suburb",
  }), false);
  assert.equal(nominatimPlaceAccepted({
    uf: "SP",
    viaCepCity: "São Paulo",
    stateCode: "SP",
    municipality: "São Paulo",
    kind: "city",
  }), false);
  assert.equal(nominatimPlaceAccepted({
    uf: "SP",
    viaCepCity: "São Paulo",
    stateCode: "SP",
    municipality: null,
    kind: "residential",
  }), false);
  assert.equal(nominatimPlaceAccepted({
    uf: "SP",
    viaCepCity: "São Paulo",
    stateCode: "SP",
    municipality: null,
    kind: "residential",
    distanceFromCenterKm: 10,
  }), false);
  assert.equal(nominatimPlaceAccepted({
    uf: "SP",
    viaCepCity: "São Paulo",
    stateCode: "SP",
    municipality: "São Paulo",
    kind: "village",
    distanceFromCenterKm: 70,
  }), false);
  assert.equal(nominatimPlaceAccepted({
    uf: "SP",
    viaCepCity: "São Paulo",
    stateCode: "SP",
    municipality: "São Paulo",
    kind: "residential",
    distanceFromCenterKm: 70,
  }), false);
  assert.equal(nominatimPlaceAccepted({
    uf: "SP",
    viaCepCity: "São Paulo",
    stateCode: "SP",
    municipality: "São Paulo",
    kind: "residential",
    distanceFromCenterKm: 33,
  }), true);
  assert.equal(nominatimPlaceAccepted({
    uf: "SP",
    viaCepCity: "São Paulo",
    stateName: null,
    stateCode: null,
    municipality: "São Paulo",
    kind: "residential",
  }), false);
});

test("cache descarta a entrada mais antiga acima de 5000", () => {
  const store = new Map<string, { at: number }>();
  for (let i = 0; i < 5001; i += 1) store.set(String(i), { at: i });
  trimOldestEntries(store);
  assert.equal(store.size, 5000);
  assert.equal(store.has("0"), false);
  assert.equal(store.has("5000"), true);
});

test("prazo da cobertura cabe antes dos 15 s do checkout", () => {
  assert.ok(MOTOBOY_COVERAGE_BUDGET_MS < 13_000);
  assert.ok(MOTOBOY_COVERAGE_BUDGET_MS < 15_000);
});

test("espera de 3 s da fila do Nominatim conta desde a entrada", async () => {
  resetNominatimPaceForTests();
  const slow = paceNominatim(() => new Promise((resolve) => setTimeout(() => resolve("slow"), 5000)));
  const started = Date.now();
  const second = await paceNominatim(async () => "fast");
  const elapsed = Date.now() - started;
  assert.equal(second, NOMINATIM_SKIP);
  assert.ok(elapsed < 4500);
  assert.ok(elapsed >= 2500);
  await slow;
  resetNominatimPaceForTests();
});

test("lookup do motoboy limita 40 por 10 min e avisa em português", () => {
  const rule = motoboyCoverageLookupRateRule({});
  assert.equal(rule.windowMs, 10 * 60 * 1000);
  assert.ok(rule.max >= 30 && rule.max <= 60);
  assert.equal(rule.max, 40);
  assert.match(MOTOBOY_LOOKUP_RATE_MESSAGE, /consulta/i);
});

type MockResult = { status: number; body: unknown; throw?: Error };
type FetchCall = { url: string; init?: RequestInit; at: number };

function timeoutError(): Error {
  const err = new Error("The operation was aborted due to timeout");
  err.name = "TimeoutError";
  return err;
}

function headerValue(init: RequestInit | undefined, name: string): string | null {
  if (!init?.headers) return null;
  return new Headers(init.headers).get(name);
}

async function withFetch(
  handler: (url: string, init: RequestInit | undefined) => MockResult | Promise<MockResult>,
  run: (ctx: { calls: FetchCall[]; lines: string[] }) => Promise<void>,
): Promise<void> {
  resetMotoboyGeocodeCacheForTests();
  const calls: FetchCall[] = [];
  const lines: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map((part) => String(part)).join(" "));
  };
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init, at: Date.now() });
    const result = await handler(url, init);
    if (result.throw) throw result.throw;
    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      json: async () => result.body,
    };
  }) as typeof fetch;
  try {
    await run({ calls, lines });
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    delete process.env.AWESOMEAPI_KEY;
    resetMotoboyGeocodeCacheForTests();
  }
}

function countHost(calls: FetchCall[], host: string): number {
  return calls.filter((call) => call.url.includes(host)).length;
}

describe("geocode http", { concurrency: 1 }, () => {
  test("sharedFetches volta a zero depois de CEPs distintos", async () => {
    const n = 12;
    const assertEmpty = () => assert.equal(sharedFetchCountForTests(), 0);

    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 200, body: { lat: "-23.55", lng: "-46.63" } };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      const results = await Promise.all(Array.from({ length: n }, (_item, index) => geocodeMotoboyCep(`01000${String(index).padStart(3, "0")}`)));
      assert.equal(results.filter(Boolean).length, n);
      assertEmpty();
    });

    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br") || url.includes("brasilapi.com.br")) return { status: 500, body: {} };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      await Promise.all(Array.from({ length: n }, (_item, index) => geocodeMotoboyCep(`02000${String(index).padStart(3, "0")}`)));
      assertEmpty();
    });

    await withFetch((url, init) => {
      if (url.includes("awesomeapi.com.br") || url.includes("brasilapi.com.br")) {
        return new Promise((resolve) => {
          const finish = () => resolve({ status: 0, body: {}, throw: timeoutError() });
          const timer = setTimeout(finish, 5000);
          const signal = init?.signal;
          if (signal?.aborted) {
            clearTimeout(timer);
            finish();
            return;
          }
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            finish();
          }, { once: true });
        });
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      setMotoboyGeocodeBudgetForTests(40);
      await Promise.all(Array.from({ length: n }, (_item, index) => geocodeMotoboyCep(`03000${String(index).padStart(3, "0")}`)));
      assertEmpty();
    });

    await withFetch((url, init) => {
      if (url.includes("awesomeapi.com.br") || url.includes("brasilapi.com.br")) {
        return new Promise((resolve) => {
          const signal = init?.signal;
          const finish = () => resolve({ status: 0, body: {}, throw: Object.assign(new Error("aborted"), { name: "AbortError" }) });
          if (signal?.aborted) {
            finish();
            return;
          }
          signal?.addEventListener("abort", finish, { once: true });
        });
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      const controllers = Array.from({ length: n }, () => new AbortController());
      const pending = controllers.map((controller, index) => geocodeMotoboyCep(`04000${String(index).padStart(3, "0")}`, controller.signal));
      await Promise.resolve();
      for (const controller of controllers) controller.abort();
      await Promise.all(pending);
      assertEmpty();
    });

    await withFetch(() => ({ status: 200, body: { lat: "-23.55", lng: "-46.63" } }), async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const held = Promise.all(Array.from({ length: CEP_FETCH_MAX }, (_item, index) => runCepFetch(() => gate.then(() => 1), `hold-${index}`)));
      await Promise.resolve();
      await Promise.all(Array.from({ length: n }, (_item, index) => geocodeMotoboyCep(`05000${String(index).padStart(3, "0")}`)));
      assertEmpty();
      release();
      await held;
      assertEmpty();
    });
  });

  test("cache de geo-distance para em 5000", () => {
    for (let index = 0; index < GEO_DISTANCE_CACHE_MAX + 25; index += 1) {
      rememberGeoDistanceForTests(`cep:${index}`, { lat: -23.5, lng: -46.6 });
    }
    assert.equal(geoDistanceCacheSizeForTests(), GEO_DISTANCE_CACHE_MAX);
  });

  test("geocodeMotoboyCep troca o pino genérico pela AwesomeAPI", async () => {
    await withFetch((url) => {
      if (url.includes("brasilapi.com.br")) {
        return {
          status: 200,
          body: { location: { coordinates: { latitude: "-23.5475", longitude: "-46.63611" } } },
        };
      }
      if (url.includes("awesomeapi.com.br")) {
        return { status: 200, body: { lat: "-23.61001", lng: "-46.42842" } };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      const coords = await geocodeMotoboyCep("08381-173");
      assert.ok(coords);
      assert.ok(Math.abs(coords.lat - (-23.61001)) < 1e-6);
      assert.ok(Math.abs(coords.lng - (-46.42842)) < 1e-6);
    });
  });

  test("AwesomeAPI 403 não tenta de novo e o log traz status e CEP mascarado", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: { message: "forbidden" } };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) return { status: 200, body: { erro: true } };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls, lines }) => {
      const coords = await geocodeMotoboyCep("09895-040");
      assert.equal(coords, null);
      assert.equal(countHost(calls, "awesomeapi.com.br"), 1);
      const log = lines.join("\n");
      assert.match(log, /\[MotoboyGeocode\] fonte=awesomeapi cep=09895-\*\*\* tentativa=1 status=403 .*duracaoMs=\d+/);
      assert.doesNotMatch(log, /x-api-key/i);
    });
  });

  test("AwesomeAPI 429 tenta uma vez e usa a coordenada da segunda resposta", async () => {
    let attempts = 0;
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) {
        attempts += 1;
        if (attempts === 1) return { status: 429, body: { message: "Quota exceeded" } };
        return { status: 200, body: { lat: "-23.61001", lng: "-46.42842" } };
      }
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls, lines }) => {
      const coords = await geocodeMotoboyCep("08381173");
      assert.equal(attempts, 2);
      assert.equal(countHost(calls, "awesomeapi.com.br"), 2);
      assert.equal(countHost(calls, "nominatim.openstreetmap.org"), 0);
      assert.ok(coords);
      assert.ok(Math.abs(coords.lat - (-23.61001)) < 1e-6);
      const log = lines.join("\n");
      assert.match(log, /\[MotoboyGeocode\] fonte=awesomeapi cep=08381-\*\*\* tentativa=1 status=429 .*duracaoMs=\d+/);
      assert.equal(lines.filter((line) => line.includes("tentativa=2")).length, 0);
    });
  });

  test("AwesomeAPI em timeout tenta uma vez", async () => {
    let attempts = 0;
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) {
        attempts += 1;
        if (attempts === 1) return { status: 0, body: {}, throw: timeoutError() };
        return { status: 200, body: { lat: "-23.61", lng: "-46.43" } };
      }
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls, lines }) => {
      const coords = await geocodeMotoboyCep("08381173");
      assert.equal(attempts, 2);
      assert.equal(countHost(calls, "awesomeapi.com.br"), 2);
      assert.ok(coords);
      assert.match(lines.join("\n"), /\[MotoboyGeocode\] fonte=awesomeapi cep=08381-\*\*\* tentativa=1 timeout duracaoMs=\d+/);
    });
  });

  test("AwesomeAPI 500 tenta uma vez", async () => {
    let attempts = 0;
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) {
        attempts += 1;
        if (attempts === 1) return { status: 500, body: { message: "unavailable" } };
        return { status: 200, body: { lat: "-23.62", lng: "-46.44" } };
      }
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls }) => {
      const coords = await geocodeMotoboyCep("08381173");
      assert.equal(attempts, 2);
      assert.equal(countHost(calls, "awesomeapi.com.br"), 2);
      assert.ok(coords);
      assert.ok(Math.abs(coords.lat - (-23.62)) < 1e-6);
    });
  });

  test("timeout e HTTP 5xx não gravam a falha", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 0, body: {}, throw: timeoutError() };
      if (url.includes("brasilapi.com.br")) return { status: 500, body: { message: "unavailable" } };
      if (url.includes("viacep.com.br")) return { status: 503, body: {} };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls, lines }) => {
      assert.equal(await geocodeMotoboyCep("04001000"), null);
      const afterFirst = calls.length;
      assert.equal(await geocodeMotoboyCep("04001000"), null);
      assert.ok(calls.length > afterFirst);
      assert.match(lines.join("\n"), /fonte=awesomeapi .* timeout /);
      assert.match(lines.join("\n"), /fonte=brasilapi .* status=500 erro=unavailable /);
    });
  });

  test("falha definitiva fica em cache por 5 min", async () => {
    let now = 1_700_000_000_000;
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) return { status: 200, body: { erro: true } };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls }) => {
      setMotoboyGeocodeClockForTests(() => now);
      assert.equal(await geocodeMotoboyCep("01310900"), null);
      const afterFirst = calls.length;
      assert.ok(afterFirst >= 3);
      assert.equal(await geocodeMotoboyCep("01310900"), null);
      assert.equal(calls.length, afterFirst);
      now += MOTOBOY_GEOCODE_MISS_TTL_MS;
      assert.equal(await geocodeMotoboyCep("01310900"), null);
      assert.equal(calls.length, afterFirst);
      now += 1;
      assert.equal(await geocodeMotoboyCep("01310900"), null);
      assert.ok(calls.length > afterFirst);
    });
  });

  test("09895040 sem AwesomeAPI nem BrasilAPI cai na faixa 16–30 km", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: { message: "forbidden" } };
      if (url.includes("brasilapi.com.br")) {
        return {
          status: 500,
          body: { type: "service_error", message: "Todos os serviços de CEP retornaram erro" },
        };
      }
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            cep: "09895-040",
            logradouro: "Rua Carmo Carlos Préstia",
            bairro: "Planalto",
            localidade: "São Bernardo do Campo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_STREET.lat),
            lon: String(SBC_STREET.lng),
            type: "residential",
            address: {
              state: "São Paulo",
              city: "São Bernardo do Campo",
              suburb: "Planalto",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Planalto")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_STREET.lat + 0.01),
            lon: String(SBC_STREET.lng),
            type: "suburb",
            address: {
              suburb: "Planalto",
              city: "São Bernardo do Campo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_CITY.lat),
            lon: String(SBC_CITY.lng),
            type: "city",
            address: {
              state: "São Paulo",
              city: "São Bernardo do Campo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls, lines }) => {
      const coords = await geocodeMotoboyCep("09895-040");
      assert.ok(coords);
      assert.ok(Math.abs(coords.lat - SBC_STREET.lat) < 1e-6);
      assert.ok(Math.abs(coords.lng - SBC_STREET.lng) < 1e-6);

      const km = haversineKm(SE_COORDINATES.lat, SE_COORDINATES.lng, coords.lat, coords.lng);
      const quote = quoteMotoboyDistance({
        cep: "09895040",
        bairro: "Planalto",
        cidade: "São Bernardo do Campo",
        km,
      });
      assert.equal(quote.outcome, "priced");
      if (quote.outcome === "priced") {
        assert.equal(quote.price, 100);
        assert.equal(quote.label, "16–30 km");
        assert.ok(quote.billedKm >= 16 && quote.billedKm <= 30);
      }

      const nominatim = calls.filter((call) => call.url.includes("nominatim.openstreetmap.org"));
      assert.equal(nominatim.length, 3);
      for (const call of nominatim) {
        assert.equal(call.init?.redirect, "error");
        const ua = headerValue(call.init, "user-agent") ?? "";
        assert.match(ua, /YuriImport-Motoboy\/1\.0/);
        assert.equal(headerValue(call.init, "x-api-key"), null);
      }
      const beforeSecondCep = calls.length;
      const again = await geocodeMotoboyCep("09895050");
      assert.ok(again);
      assert.equal(countHost(calls, "nominatim.openstreetmap.org"), nominatim.length);
      assert.ok(calls.length > beforeSecondCep);

      const log = lines.join("\n");
      assert.match(log, /\[MotoboyGeocode\] fonte=awesomeapi cep=09895-\*\*\*.*status=403.*duracaoMs=\d+/);
      assert.match(log, /\[MotoboyGeocode\] fonte=brasilapi cep=09895-\*\*\*.*status=500 erro=service_error .*duracaoMs=\d+/);
      assert.match(log, /\[MotoboyGeocode\] fonte=nominatim cep=09895-\*\*\*.*consulta=rua aceito=rua.*duracaoMs=\d+/);
    });
  });

  test("Parelheiros sem segunda pista cai na faixa de CEP", async () => {
    const center = { lat: -23.827312, lng: -46.7277941 };
    const wrongStreet = { lat: -23.7741947, lng: -46.7212858 };
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            cep: "04890-380",
            logradouro: "Estrada Ecoturística de Parelheiros",
            bairro: "Parelheiros",
            localidade: "São Paulo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        return {
          status: 200,
          body: [{
            lat: String(wrongStreet.lat),
            lon: String(wrongStreet.lng),
            addresstype: "primary",
            address: {
              suburb: "Jardim Iporã",
              city: "São Paulo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Parelheiros")) {
        return {
          status: 200,
          body: [{
            lat: String(center.lat),
            lon: String(center.lng),
            addresstype: "suburb",
            address: {
              suburb: "Parelheiros",
              city: "São Paulo",
              village: "Vila Roschel",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: "-23.550385",
            lon: "-46.633956",
            addresstype: "city",
            address: { city: "São Paulo", state: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      assert.equal(await geocodeMotoboyCep("04890060"), null);
    });
  });

  test("Riacho Grande fica no bairro Rio Grande, 31,3 km e R$ 120", async () => {
    const center = { lat: -23.7892455, lng: -46.523369 };
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            cep: "09830-000",
            logradouro: "Estrada das Colônias",
            bairro: "Rio Grande",
            localidade: "São Bernardo do Campo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        return {
          status: 200,
          body: [{
            lat: String(center.lat),
            lon: String(center.lng),
            addresstype: "residential",
            address: {
              suburb: "Rio Grande",
              city: "São Bernardo do Campo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Grande")) {
        return {
          status: 200,
          body: [{
            lat: String(center.lat),
            lon: String(center.lng),
            addresstype: "suburb",
            address: {
              suburb: "Rio Grande",
              district: "Riacho Grande",
              city: "São Bernardo do Campo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
            display_name: "Rio Grande, Riacho Grande, São Bernardo do Campo, São Paulo, Brasil",
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: "-23.7080345",
            lon: "-46.5506747",
            addresstype: "city",
            address: { city: "São Bernardo do Campo", state: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      const coords = await geocodeMotoboyCep("09830000");
      assert.ok(coords);
      assert.ok(Math.abs(coords.lat - center.lat) < 1e-6);
      assert.ok(Math.abs(coords.lng - center.lng) < 1e-6);
      const quote = quoteMotoboyDistance({
        cep: "09830000",
        bairro: "Rio Grande",
        cidade: "São Bernardo do Campo",
        km: 31.3,
      });
      assert.equal(quote.outcome, "priced");
      if (quote.outcome === "priced") {
        assert.equal(quote.price, 120);
        assert.equal(quote.label, "31–50 km");
      }
    });
  });

  test("04849-327 não usa a Rua São Jorge de outro bairro", async () => {
    const wrong = { lat: -23.5297621, lng: -46.5655997 };
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 404, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            cep: "04849-327",
            logradouro: "Rua São Jorge",
            bairro: "Chácara Gaivotas",
            localidade: "São Paulo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        return {
          status: 200,
          body: [{
            lat: String(wrong.lat),
            lon: String(wrong.lng),
            addresstype: "residential",
            address: {
              suburb: "Parque São Jorge",
              city: "São Paulo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
            display_name: "Rua São Jorge, Parque São Jorge, Tatuapé, São Paulo, 03087-000, Brasil",
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Gaivotas")) {
        return {
          status: 200,
          body: [{
            lat: "-23.7344668",
            lon: "-46.6650657",
            addresstype: "road",
            address: {
              suburb: "Grajaú",
              city: "São Paulo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: "-23.550385",
            lon: "-46.633956",
            addresstype: "city",
            address: { city: "São Paulo", state: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      const coords = await geocodeMotoboyCep("04849327");
      assert.equal(coords, null);
      const quote = quoteMotoboyDistance({
        cep: "04849327",
        bairro: "Chácara Gaivotas",
        cidade: "São Paulo",
        km: null,
      });
      assert.equal(quote.outcome, "unavailable");
    });
  });

  test("05283-090 não cai no pino do Parque São Jorge", async () => {
    const wrong = { lat: -23.5297621, lng: -46.5655997 };
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 404, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            cep: "05283-090",
            logradouro: "Rua São Jorge",
            bairro: "Residencial Sol Nascente",
            localidade: "São Paulo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        return {
          status: 200,
          body: [{
            lat: String(wrong.lat),
            lon: String(wrong.lng),
            addresstype: "residential",
            address: {
              suburb: "Parque São Jorge",
              city: "São Paulo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Nascente")) {
        return {
          status: 200,
          body: [{
            lat: "-21.5027531",
            lon: "-51.5493321",
            addresstype: "suburb",
            address: {
              suburb: "Residencial Sol Nascente",
              town: "Dracena",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: "-23.550385",
            lon: "-46.633956",
            addresstype: "city",
            address: { city: "São Paulo", state: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      assert.equal(await geocodeMotoboyCep("05283090"), null);
      const cheap = quoteMotoboyDistance({
        cep: "05283090",
        bairro: "Residencial Sol Nascente",
        cidade: "São Paulo",
        km: 11.4,
      });
      assert.equal(cheap.outcome, "priced");
      if (cheap.outcome === "priced") assert.equal(cheap.price, 80);
    });
  });

  test("Itaim em Taubaté não vale para São Paulo", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: { logradouro: "", bairro: "Itaim", localidade: "São Paulo", uf: "SP" },
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: Array.from({ length: 4 }, () => ({
            lat: "-23.02",
            lon: "-45.55",
            type: "suburb",
            address: { state: "São Paulo", city: "Taubaté", "ISO3166-2-lvl4": "BR-SP" },
          })),
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ lines }) => {
      assert.equal(await geocodeMotoboyCep("08120000"), null);
      const reasons = lines.join("\n").match(/recusado=outro_municipio/g) ?? [];
      assert.equal(reasons.length, 1);
    });
  });

  test("centro da cidade depois de timeout não fica em cache", async () => {
    let streetCalls = 0;
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            logradouro: "Rua Carmo Carlos Préstia",
            bairro: "Planalto",
            localidade: "São Bernardo do Campo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        streetCalls += 1;
        if (streetCalls === 1) return { status: 0, body: {}, throw: timeoutError() };
        return {
          status: 200,
          body: [{
            lat: String(SBC_STREET.lat),
            lon: String(SBC_STREET.lng),
            type: "residential",
            address: {
              state: "São Paulo",
              city: "São Bernardo do Campo",
              suburb: "Planalto",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Planalto")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_STREET.lat + 0.01),
            lon: String(SBC_STREET.lng),
            type: "suburb",
            address: {
              suburb: "Planalto",
              city: "São Bernardo do Campo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_CITY.lat),
            lon: String(SBC_CITY.lng),
            type: "city",
            address: {
              state: "São Paulo",
              city: "São Bernardo do Campo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      assert.equal(await geocodeMotoboyCep("09895040"), null);
      const second = await geocodeMotoboyCep("09895040");
      assert.ok(second);
      assert.ok(Math.abs(second.lat - SBC_STREET.lat) < 1e-6);
      assert.equal(streetCalls, 2);
    });
  });

  test("ViaCEP 429 não vira CEP inexistente nem fica em cache", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) return { status: 429, body: {} };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls, lines }) => {
      assert.equal(await geocodeMotoboyCep("09895040"), null);
      assert.equal(await geocodeMotoboyCep("09895040"), null);
      assert.equal(countHost(calls, "viacep.com.br"), 2);
      assert.equal(countHost(calls, "nominatim.openstreetmap.org"), 0);
      const log = lines.join("\n");
      assert.match(log, /\[MotoboyGeocode\] fonte=viacep cep=09895-\*\*\* status=429 erro=http_429 duracaoMs=\d+/);
      assert.equal(log.includes("cep_inexistente"), false);
    });
  });

  test("fila do Nominatim também segura o rastreio", async () => {
    let nominatimAt = 0;
    await withFetch((url, init) => {
      if (url.includes("nominatim.openstreetmap.org")) {
        nominatimAt = Date.now();
        assert.equal(init?.redirect, "error");
        return { status: 200, body: [{ lat: "-23.26", lon: "-47.29" }] };
      }
      if (url.includes("brasilapi.com.br")) {
        return {
          status: 200,
          body: { location: { coordinates: { latitude: "-23.550385", longitude: "-46.633956" } } },
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      const started = Date.now();
      await paceNominatim(async () => undefined);
      const estimate = await estimateDistanceKmToCustomerCity({
        packageLocation: "Itu - SP",
        customerCity: "São Paulo",
        customerState: "SP",
        customerCep: "01001000",
      });
      assert.ok(estimate);
      assert.ok(estimate.km > 0);
      assert.ok(nominatimAt - started >= 900);
    });
  });

  test("service_error da BrasilAPI e a falha da origem ficam no cache curto", async () => {
    let now = 1_700_000_000_000;
    await withFetch((url) => {
      if (url.includes("brasilapi.com.br")) {
        return {
          status: 500,
          body: { type: "service_error", message: "Todos os serviços de CEP retornaram erro para 01001000" },
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls, lines }) => {
      setMotoboyGeocodeClockForTests(() => now);
      assert.equal(await geocodeCepBrasilApi("01001000"), null);
      const after = countHost(calls, "brasilapi.com.br");
      assert.equal(await geocodeCepBrasilApi("01001000"), null);
      assert.deepEqual(await geocodeOriginCep("01001000"), SE_COORDINATES);
      assert.equal(countHost(calls, "brasilapi.com.br"), after);
      assert.match(lines.join("\n"), /erro=service_error/);
      assert.equal(lines.join("\n").includes("01001000"), false);
      assert.match(lines.join("\n"), /01001-\*\*\*/);
      now += MOTOBOY_GEOCODE_MISS_TTL_MS + 1;
      await geocodeCepBrasilApi("01001000");
      assert.ok(countHost(calls, "brasilapi.com.br") > after);
    });
  });

  test("timeout da origem não trava o CEP do cliente na BrasilAPI", async () => {
    let now = 1_700_000_000_000;
    let brasil = 0;
    await withFetch((url) => {
      if (url.includes("brasilapi.com.br")) {
        brasil += 1;
        if (url.includes("13010000") || brasil === 1) return { status: 0, body: {}, throw: timeoutError() };
        return {
          status: 200,
          body: { location: { coordinates: { latitude: "-23.55", longitude: "-46.63" } } },
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      setMotoboyGeocodeClockForTests(() => now);
      assert.deepEqual(await geocodeOriginCep("01001000"), SE_COORDINATES);
      assert.equal(brasil, 1);
      assert.deepEqual(await geocodeOriginCep("01001000"), SE_COORDINATES);
      assert.equal(brasil, 1);
      now += MOTOBOY_ORIGIN_TRANSIENT_TTL_MS + 1;
      const retried = await geocodeOriginCep("01001000");
      assert.ok(retried);
      assert.ok(Math.abs(retried.lat - (-23.55)) < 1e-6);
      assert.equal(brasil, 2);
      assert.deepEqual(await geocodeOriginCep("01001000"), retried);
      assert.equal(brasil, 2);
      assert.equal(await geocodeOriginCep("13010000"), null);
      const customCalls = brasil;
      assert.equal(await geocodeOriginCep("13010000"), null);
      assert.equal(brasil, customCalls);
      now += MOTOBOY_ORIGIN_TRANSIENT_TTL_MS + 1;
      assert.equal(await geocodeOriginCep("13010000"), null);
      assert.ok(brasil > customCalls);
      const beforeCustomer = brasil;
      const customer = await geocodeCepBrasilApi("01001000");
      assert.ok(customer);
      assert.ok(Math.abs(customer.lat - (-23.55)) < 1e-6);
      assert.equal(brasil, beforeCustomer);
    });
  });

  test("prazo total da geolocalização não grava falha", async () => {
    let aborted = 0;
    await withFetch((url, init) => {
      if (url.includes("awesomeapi.com.br") || url.includes("brasilapi.com.br")) {
        return new Promise<MockResult>((resolve) => {
          const finish = (didAbort: boolean) => {
            if (didAbort) aborted += 1;
            resolve({
              status: 0,
              body: {},
              throw: Object.assign(new Error("aborted"), { name: "AbortError" }),
            });
          };
          const timer = setTimeout(() => finish(false), 5000);
          const signal = init?.signal;
          if (signal?.aborted) {
            clearTimeout(timer);
            finish(true);
            return;
          }
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            finish(true);
          }, { once: true });
        });
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls }) => {
      setMotoboyGeocodeBudgetForTests(200);
      const started = Date.now();
      assert.equal(await geocodeMotoboyCep("09895040"), null);
      assert.ok(Date.now() - started < 1500);
      assert.ok(aborted >= 1);
      const after = calls.length;
      assert.equal(await geocodeMotoboyCep("09895040"), null);
      assert.ok(calls.length > after);
    });
  });

  test("200 CEPs novos simultâneos com AwesomeAPI dão 200/200", async () => {
    assert.ok(CEP_FETCH_MAX >= 400);
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 200, body: { lat: "-23.61", lng: "-46.42" } };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      const results = await Promise.all(
        Array.from({ length: 200 }, (_item, index) => geocodeMotoboyCep(String(20000000 + index))),
      );
      assert.equal(results.filter(Boolean).length, 200);
    });
  });

  test("o mesmo CEP em paralelo consulta cada fonte uma vez", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 200, body: { lat: "-23.61", lng: "-46.42" } };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls }) => {
      const results = await Promise.all(Array.from({ length: 30 }, () => geocodeMotoboyCep("01310930")));
      assert.equal(results.filter(Boolean).length, 30);
      assert.equal(countHost(calls, "awesomeapi.com.br"), 1);
      assert.equal(countHost(calls, "brasilapi.com.br"), 1);
    });
  });

  test("12 CEPs novos simultâneos com AwesomeAPI dão 12/12", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 200, body: { lat: "-23.61", lng: "-46.42" } };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      const results = await Promise.all(
        Array.from({ length: 12 }, (_item, index) => geocodeMotoboyCep(`01310${String(index).padStart(3, "0")}`)),
      );
      assert.equal(results.filter(Boolean).length, 12);
    });
  });

  test("fallback ocupado não derruba a AwesomeAPI nem grava falha", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) return { status: 200, body: { erro: true } };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls }) => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const held = Promise.all(Array.from({ length: 5 }, () => runFallbackFetch(() => gate.then(() => 1))));
      await Promise.resolve();
      assert.equal(await geocodeMotoboyCep("04001000"), null);
      release();
      await held;
      const before = calls.length;
      assert.equal(await geocodeMotoboyCep("04001000"), null);
      assert.ok(calls.length > before);
    });
  });

  test("rua sem bairro longe do centro do bairro não cota", async () => {
    const area = { lat: -23.8, lng: -46.55 };
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            logradouro: "Rua Carmo Carlos Préstia",
            bairro: "Planalto",
            localidade: "São Bernardo do Campo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_STREET.lat),
            lon: String(SBC_STREET.lng),
            type: "residential",
            address: {
              state: "São Paulo",
              city: "São Bernardo do Campo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Planalto")) {
        return {
          status: 200,
          body: [{
            lat: String(area.lat),
            lon: String(area.lng),
            type: "suburb",
            address: {
              state: "São Paulo",
              city: "São Bernardo do Campo",
              suburb: "Planalto",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_CITY.lat),
            lon: String(SBC_CITY.lng),
            type: "city",
            address: { state: "São Paulo", city: "São Bernardo do Campo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      assert.equal(await geocodeMotoboyCep("09895040"), null);
    });
  });

  test("rua sem bairro perto do centro do bairro vale", async () => {
    const area = { lat: SBC_STREET.lat + 0.01, lng: SBC_STREET.lng };
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            logradouro: "Rua Carmo Carlos Préstia",
            bairro: "Planalto",
            localidade: "São Bernardo do Campo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_STREET.lat),
            lon: String(SBC_STREET.lng),
            type: "residential",
            address: { state: "São Paulo", city: "São Bernardo do Campo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Planalto")) {
        return {
          status: 200,
          body: [{
            lat: String(area.lat),
            lon: String(area.lng),
            type: "suburb",
            address: {
              state: "São Paulo",
              city: "São Bernardo do Campo",
              suburb: "Planalto",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      return { status: 200, body: [] };
    }, async () => {
      const coords = await geocodeMotoboyCep("09895040");
      assert.ok(coords);
      assert.ok(Math.abs(coords.lat - SBC_STREET.lat) < 1e-6);
    });
  });

  test("rua com outro bairro longe do centro não cota", async () => {
    const area = { lat: -23.8, lng: -46.55 };
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            logradouro: "Rua do Outro Lado",
            bairro: "Planalto",
            localidade: "São Bernardo do Campo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_STREET.lat),
            lon: String(SBC_STREET.lng),
            type: "residential",
            address: {
              state: "São Paulo",
              city: "São Bernardo do Campo",
              suburb: "Centro",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Planalto")) {
        return {
          status: 200,
          body: [{
            lat: String(area.lat),
            lon: String(area.lng),
            type: "suburb",
            address: {
              state: "São Paulo",
              city: "São Bernardo do Campo",
              suburb: "Planalto",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_CITY.lat),
            lon: String(SBC_CITY.lng),
            type: "city",
            address: {
              state: "São Paulo",
              city: "São Bernardo do Campo",
              suburb: "Planalto",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      assert.equal(await geocodeMotoboyCep("09895040"), null);
    });
  });

  test("bairro com distrito e sem rua perto não cota", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 404, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            logradouro: "Rua Sem Mapa",
            bairro: "Jardim B",
            localidade: "São Paulo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) return { status: 200, body: [] };
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Jardim")) {
        return {
          status: 200,
          body: [{
            lat: "-23.681",
            lon: "-46.640",
            addresstype: "suburb",
            address: {
              suburb: "Jardim B",
              city_district: "Cidade Ademar",
              city: "São Paulo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: "-23.550385",
            lon: "-46.633956",
            addresstype: "city",
            address: { city: "São Paulo", state: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      assert.equal(await geocodeMotoboyCep("09999000"), null);
    });
  });

  test("rua com o mesmo bairro longe do centro não cota", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 404, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            logradouro: "Rua Bela Vista",
            bairro: "Jardim B",
            localidade: "São Paulo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        return {
          status: 200,
          body: [{
            lat: "-23.524",
            lon: "-46.387",
            addresstype: "residential",
            address: {
              suburb: "Jardim B",
              city: "São Paulo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Jardim")) {
        return {
          status: 200,
          body: [{
            lat: "-23.681",
            lon: "-46.640",
            addresstype: "suburb",
            address: {
              suburb: "Jardim B",
              city_district: "Cidade Ademar",
              city: "São Paulo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
          }],
        };
      }
      return { status: 200, body: [] };
    }, async () => {
      assert.equal(await geocodeMotoboyCep("09999010"), null);
    });
  });

  test("08143-310 não usa o Jardim Miriam da zona sul", async () => {
    const south = { lat: -23.6810039, lng: -46.6396596 };
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 404, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            cep: "08143-310",
            logradouro: "Rua Bela Vista",
            bairro: "Jardim Miriam",
            localidade: "São Paulo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        return {
          status: 200,
          body: [{
            lat: "-23.8789010",
            lon: "-46.7729970",
            addresstype: "residential",
            address: {
              suburb: "Marsilac",
              city: "São Paulo",
              state: "São Paulo",
              "ISO3166-2-lvl4": "BR-SP",
            },
            display_name: "Rua Bela Vista, Marsilac, São Paulo, 06900-971, Brasil",
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Miriam")) {
        return {
          status: 200,
          body: [{
            lat: String(south.lat),
            lon: String(south.lng),
            addresstype: "suburb",
            address: {
              suburb: "Jardim Miriam",
              city: "São Paulo",
              state: "São Paulo",
              postcode: "04365-001",
              "ISO3166-2-lvl4": "BR-SP",
            },
            display_name: "Jardim Miriam, Cidade Ademar, São Paulo, 04365-001, Brasil",
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: "-23.550385",
            lon: "-46.633956",
            addresstype: "city",
            address: { city: "São Paulo", state: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      assert.equal(await geocodeMotoboyCep("08143310"), null);
      const cheap = quoteMotoboyDistance({
        cep: "08143310",
        bairro: "Jardim Miriam",
        cidade: "São Paulo",
        km: 18.3,
      });
      const real = quoteMotoboyDistance({
        cep: "08143310",
        bairro: "Jardim Miriam",
        cidade: "São Paulo",
        km: 37.7,
      });
      assert.equal(cheap.outcome, "priced");
      assert.equal(real.outcome, "priced");
      if (cheap.outcome === "priced" && real.outcome === "priced") {
        assert.equal(cheap.price, 100);
        assert.equal(real.price, 120);
      }
    });
  });

  test("dois bairros de mesmo nome no município não cotam", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 404, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            logradouro: "",
            bairro: "Jardim Miriam",
            localidade: "São Paulo",
            uf: "SP",
          },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Miriam")) {
        return {
          status: 200,
          body: [
            {
              lat: "-23.6810039",
              lon: "-46.6396596",
              addresstype: "suburb",
              address: {
                suburb: "Jardim Miriam",
                district: "Cidade Ademar",
                city: "São Paulo",
                state: "São Paulo",
                "ISO3166-2-lvl4": "BR-SP",
              },
            },
            {
              lat: "-23.524",
              lon: "-46.387",
              addresstype: "suburb",
              address: {
                suburb: "Jardim Miriam",
                district: "Lajeado",
                city: "São Paulo",
                state: "São Paulo",
                "ISO3166-2-lvl4": "BR-SP",
              },
            },
          ],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: "-23.550385",
            lon: "-46.633956",
            addresstype: "city",
            address: { city: "São Paulo", state: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      assert.equal(await geocodeMotoboyCep("08143310"), null);
    });
  });

  test("vilarejo a 300 km de São Paulo é recusado", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: { logradouro: "Rua do Vilarejo", bairro: "", localidade: "São Paulo", uf: "SP" },
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("street=")) {
        return {
          status: 200,
          body: [{
            lat: "-20.80",
            lon: "-46.60",
            type: "village",
            address: { state: "São Paulo", village: "Cidade Distante", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: "-23.55",
            lon: "-46.63",
            type: "city",
            address: { state: "São Paulo", city: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ lines }) => {
      assert.equal(await geocodeMotoboyCep("04800000"), null);
      assert.match(lines.join("\n"), /recusado=/);
    });
  });

  test("prazo da cobertura estoura antes do front e não devolve km", async () => {
    await withFetch((url, init) => {
      if (url.includes("awesomeapi.com.br")) return { status: 200, body: { lat: "-23.70", lng: "-46.57" } };
      if (url.includes("brasilapi.com.br")) {
        return { status: 200, body: { location: { coordinates: { latitude: "-23.550385", longitude: "-46.633956" } } } };
      }
      if (url.includes("router.project-osrm.org")) {
        return new Promise<MockResult>((resolve) => {
          const timer = setTimeout(() => resolve({
            status: 200,
            body: { code: "Ok", routes: [{ distance: 25000 }] },
          }), 5000);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve({ status: 0, body: {}, throw: timeoutError() });
          }, { once: true });
        });
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async () => {
      const started = Date.now();
      const result = await resolveMotoboyCoverageKm({
        cep: "09895040",
        originCep: "01001000",
        budgetMs: 250,
      });
      assert.equal(result.timedOut, true);
      assert.equal(result.km, null);
      assert.ok(Date.now() - started < 2000);
    });
  });

  test("chave com dígitos sai do log antes de mascarar o CEP", async () => {
    const secret = "998877665544";
    process.env.AWESOMEAPI_KEY = secret;
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: { message: `token ${secret} no cep 01310100` } };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) return { status: 200, body: { erro: true } };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ lines }) => {
      assert.equal(await geocodeMotoboyCep("01310100"), null);
      const log = lines.join("\n");
      assert.equal(log.includes(secret), false);
      assert.equal(log.includes("99887766"), false);
      assert.match(log, /\[redacted\]/);
      assert.match(log, /01310-\*\*\*/);
    });
  });

  test("AWESOMEAPI_KEY vai no header e não no log", async () => {
    const secret = "tok_super_secreto";
    process.env.AWESOMEAPI_KEY = `  ${secret}  `;
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 200, body: { lat: "-23.61", lng: "-46.42" } };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: { message: `vazou ${secret} no texto` } };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls, lines }) => {
      const coords = await geocodeMotoboyCep("08381173");
      assert.ok(coords);
      const awesome = calls.find((call) => call.url.includes("awesomeapi.com.br"));
      assert.ok(awesome);
      assert.equal(headerValue(awesome.init, "x-api-key"), secret);
      assert.equal((awesome.init as RequestInit).redirect, "error");
      const log = lines.join("\n");
      assert.equal(log.includes(secret), false);
      assert.match(log, /\[redacted\]/);

      delete process.env.AWESOMEAPI_KEY;
      resetMotoboyGeocodeCacheForTests();
      const before = calls.length;
      await geocodeMotoboyCep("08381174");
      const second = calls.slice(before).find((call) => call.url.includes("awesomeapi.com.br"));
      assert.ok(second);
      assert.equal(headerValue(second.init, "x-api-key"), null);
      assert.equal(second.init?.redirect, "error");
    });
  });
});
