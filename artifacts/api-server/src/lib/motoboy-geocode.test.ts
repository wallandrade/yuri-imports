import assert from "node:assert/strict";
import test, { describe } from "node:test";

import { haversineKm, quoteMotoboyDistance, SE_COORDINATES } from "./motoboy-distance";
import {
  BRASIL_API_SP_STUB,
  chooseMotoboyCepCoordinates,
  geocodeMotoboyCep,
  maskMotoboyCep,
  MOTOBOY_AWESOME_TIMEOUT_MS,
  MOTOBOY_GEOCODE_MISS_TTL_MS,
  MOTOBOY_NOMINATIM_CITY_RADIUS_KM,
  nominatimPointFitsCity,
  parseAwesomeApiCoordinates,
  parseBrasilApiCoordinates,
  resetMotoboyGeocodeCacheForTests,
  setMotoboyGeocodeClockForTests,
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

test("AwesomeAPI espera 8 s e a falha definitiva dura 5 min", () => {
  assert.equal(MOTOBOY_AWESOME_TIMEOUT_MS, 8000);
  assert.equal(MOTOBOY_GEOCODE_MISS_TTL_MS, 5 * 60 * 1000);
  assert.equal(MOTOBOY_NOMINATIM_CITY_RADIUS_KM, 30);
});

test("Nominatim recusa ponto fora da UF ou a mais de 30 km do centro", () => {
  assert.equal(nominatimPointFitsCity({
    point: SBC_STREET,
    cityCenter: SBC_CITY,
    uf: "SP",
    stateCode: "SP",
    stateName: "São Paulo",
  }), true);
  assert.equal(nominatimPointFitsCity({
    point: { lat: -23.3, lng: -46.55 },
    cityCenter: SBC_CITY,
    uf: "SP",
    stateCode: "SP",
    stateName: "São Paulo",
  }), false);
  assert.equal(nominatimPointFitsCity({
    point: SBC_STREET,
    cityCenter: SBC_CITY,
    uf: "SP",
    stateCode: "RJ",
    stateName: "Rio de Janeiro",
  }), false);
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
  handler: (url: string, init: RequestInit | undefined) => MockResult,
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
    const result = handler(url, init);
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
      if (url.includes("brasilapi.com.br")) return { status: 500, body: { type: "service_error", message: "Todos os serviços de CEP retornaram erro" } };
      if (url.includes("viacep.com.br")) return { status: 503, body: {} };
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls, lines }) => {
      assert.equal(await geocodeMotoboyCep("04001000"), null);
      const afterFirst = calls.length;
      assert.equal(await geocodeMotoboyCep("04001000"), null);
      assert.ok(calls.length > afterFirst);
      assert.match(lines.join("\n"), /fonte=awesomeapi .* timeout /);
      assert.match(lines.join("\n"), /fonte=brasilapi .* status=500 erro=service_error /);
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
            address: { state: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_CITY.lat),
            lon: String(SBC_CITY.lng),
            address: { state: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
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
      assert.equal(nominatim.length, 2);
      assert.ok(nominatim[1].at - nominatim[0].at >= 900);
      for (const call of nominatim) {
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
      assert.match(log, /\[MotoboyGeocode\] fonte=brasilapi cep=09895-\*\*\*.*status=500 erro=service_error duracaoMs=\d+/);
      assert.match(log, /\[MotoboyGeocode\] fonte=nominatim cep=09895-\*\*\*.*consulta=rua aceito=rua.*duracaoMs=\d+/);
    });
  });

  test("ponto longe do centro usa o centro da cidade para a faixa", async () => {
    await withFetch((url) => {
      if (url.includes("awesomeapi.com.br")) return { status: 403, body: {} };
      if (url.includes("brasilapi.com.br")) return { status: 404, body: {} };
      if (url.includes("viacep.com.br")) {
        return {
          status: 200,
          body: {
            logradouro: "Rua Longe",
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
            lat: "-23.30",
            lon: "-46.55",
            address: { state: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      if (url.includes("nominatim.openstreetmap.org") && url.includes("Planalto")) {
        return { status: 200, body: [] };
      }
      if (url.includes("nominatim.openstreetmap.org")) {
        return {
          status: 200,
          body: [{
            lat: String(SBC_CITY.lat),
            lon: String(SBC_CITY.lng),
            address: { state: "São Paulo", "ISO3166-2-lvl4": "BR-SP" },
          }],
        };
      }
      return { status: 500, body: {}, throw: new Error(url) };
    }, async ({ calls, lines }) => {
      const coords = await geocodeMotoboyCep("09895040");
      assert.ok(coords);
      assert.ok(Math.abs(coords.lat - SBC_CITY.lat) < 1e-6);
      assert.ok(Math.abs(coords.lng - SBC_CITY.lng) < 1e-6);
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
      }
      const nominatim = calls.filter((call) => call.url.includes("nominatim.openstreetmap.org"));
      assert.equal(nominatim.length, 3);
      assert.ok(nominatim[1].at - nominatim[0].at >= 900);
      assert.ok(nominatim[2].at - nominatim[1].at >= 900);
      assert.match(lines.join("\n"), /consulta=rua recusado=longe_do_centro/);
      assert.match(lines.join("\n"), /consulta=cidade aceito=centro/);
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
    });
  });
});
