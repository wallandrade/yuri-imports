import assert from "node:assert/strict";
import test from "node:test";

import {
  buildOsrmRouteUrl,
  metersToRouteKm,
  parseGoogleDistanceMatrixKm,
  parseOsrmRouteKm,
  MOTOBOY_ROUTE_CACHE_MAX,
  MOTOBOY_ROUTE_TRANSIENT_TTL_MS,
  motoboyRouteCacheSizeForTests,
  resetMotoboyRouteCacheForTests,
  resolveMotoboyDistanceKm,
  setMotoboyRouteClockForTests,
  resolveMotoboyRouteProvider,
} from "./motoboy-route";

test("metersToRouteKm converte e rejeita inválido", () => {
  assert.equal(metersToRouteKm(65200), 65.2);
  assert.equal(metersToRouteKm(0), null);
  assert.equal(metersToRouteKm(-1), null);
});

test("parseOsrmRouteKm lê distance em metros (Sé → Atibaia)", () => {
  const km = parseOsrmRouteKm({
    code: "Ok",
    routes: [{ distance: 67742.1 }],
  });
  assert.ok(km);
  assert.ok(Math.abs(km! - 67.7421) < 1e-6);
});

test("parseOsrmRouteKm ignora code diferente de Ok", () => {
  assert.equal(parseOsrmRouteKm({ code: "NoRoute", routes: [{ distance: 1000 }] }), null);
  assert.equal(parseOsrmRouteKm({}), null);
});

test("parseGoogleDistanceMatrixKm lê element.distance.value", () => {
  const km = parseGoogleDistanceMatrixKm({
    rows: [{ elements: [{ status: "OK", distance: { value: 65200, text: "65,2 km" } }] }],
  });
  assert.equal(km, 65.2);
});

test("parseGoogleDistanceMatrixKm ignora ZERO_RESULTS", () => {
  assert.equal(parseGoogleDistanceMatrixKm({
    rows: [{ elements: [{ status: "ZERO_RESULTS" }] }],
  }), null);
});

test("buildOsrmRouteUrl usa lng,lat", () => {
  const url = buildOsrmRouteUrl(
    { lat: -23.5503898, lng: -46.633081 },
    { lat: -23.11694, lng: -46.55028 },
  );
  assert.ok(url.includes("-46.633081,-23.5503898;-46.55028,-23.11694"));
  assert.ok(url.includes("/route/v1/driving/"));
});

test("resolveMotoboyRouteProvider default é osrm sem chave Google", () => {
  const prev = process.env.MOTOBOY_ROUTE_PROVIDER;
  const prevKey = process.env.MOTOBOY_GOOGLE_MAPS_API_KEY;
  const prevGmaps = process.env.GOOGLE_MAPS_API_KEY;
  const prevDir = process.env.GOOGLE_DIRECTIONS_API_KEY;
  delete process.env.MOTOBOY_ROUTE_PROVIDER;
  delete process.env.MOTOBOY_GOOGLE_MAPS_API_KEY;
  delete process.env.GOOGLE_MAPS_API_KEY;
  delete process.env.GOOGLE_DIRECTIONS_API_KEY;
  assert.equal(resolveMotoboyRouteProvider(), "osrm");
  if (prev != null) process.env.MOTOBOY_ROUTE_PROVIDER = prev;
  if (prevKey != null) process.env.MOTOBOY_GOOGLE_MAPS_API_KEY = prevKey;
  if (prevGmaps != null) process.env.GOOGLE_MAPS_API_KEY = prevGmaps;
  if (prevDir != null) process.env.GOOGLE_DIRECTIONS_API_KEY = prevDir;
});

test("resolveMotoboyDistanceKm usa rota e não Haversine quando OSRM responde", async () => {
  resetMotoboyRouteCacheForTests();
  const prev = process.env.MOTOBOY_ROUTE_PROVIDER;
  process.env.MOTOBOY_ROUTE_PROVIDER = "osrm";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ code: "Ok", routes: [{ distance: 65200 }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  try {
    const km = await resolveMotoboyDistanceKm(
      { lat: -23.5503898, lng: -46.633081 },
      { lat: -23.11694, lng: -46.55028 },
    );
    assert.equal(km, 65.2);
  } finally {
    globalThis.fetch = originalFetch;
    if (prev != null) process.env.MOTOBOY_ROUTE_PROVIDER = prev;
    else delete process.env.MOTOBOY_ROUTE_PROVIDER;
    resetMotoboyRouteCacheForTests();
  }
});

test("prazo abortado não grava a falha da rota", async () => {
  resetMotoboyRouteCacheForTests();
  const prev = process.env.MOTOBOY_ROUTE_PROVIDER;
  process.env.MOTOBOY_ROUTE_PROVIDER = "osrm";
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const controller = new AbortController();
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      controller.abort();
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }
    return new Response(JSON.stringify({ code: "Ok", routes: [{ distance: 65200 }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const origin = { lat: -23.5503898, lng: -46.633081 };
  const dest = { lat: -23.11694, lng: -46.55028 };
  try {
    const first = await resolveMotoboyDistanceKm(origin, dest, controller.signal);
    assert.ok(first);
    assert.ok(first > 45 && first < 55, `esperava Haversine nesta consulta, veio ${first}`);
    const second = await resolveMotoboyDistanceKm(origin, dest);
    assert.equal(second, 65.2);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (prev != null) process.env.MOTOBOY_ROUTE_PROVIDER = prev;
    else delete process.env.MOTOBOY_ROUTE_PROVIDER;
    resetMotoboyRouteCacheForTests();
  }
});

test("403 da rota cai sem linha reta e fica um minuto", async () => {
  resetMotoboyRouteCacheForTests();
  const prev = process.env.MOTOBOY_ROUTE_PROVIDER;
  process.env.MOTOBOY_ROUTE_PROVIDER = "osrm";
  const originalFetch = globalThis.fetch;
  let now = 1_700_000_000_000;
  let calls = 0;
  setMotoboyRouteClockForTests(() => now);
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response("{}", { status: 403, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ code: "Ok", routes: [{ distance: 65200 }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const origin = { lat: -23.55, lng: -46.63 };
  const dest = { lat: -23.7, lng: -46.55 };
  try {
    assert.equal(await resolveMotoboyDistanceKm(origin, dest), null);
    assert.equal(await resolveMotoboyDistanceKm(origin, dest), null);
    assert.equal(calls, 1);
    now += MOTOBOY_ROUTE_TRANSIENT_TTL_MS + 1;
    assert.equal(await resolveMotoboyDistanceKm(origin, dest), 65.2);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (prev != null) process.env.MOTOBOY_ROUTE_PROVIDER = prev;
    else delete process.env.MOTOBOY_ROUTE_PROVIDER;
    resetMotoboyRouteCacheForTests();
  }
});

test("cache da rota para em 5000", async () => {
  resetMotoboyRouteCacheForTests();
  const prev = process.env.MOTOBOY_ROUTE_PROVIDER;
  process.env.MOTOBOY_ROUTE_PROVIDER = "osrm";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ code: "Ok", routes: [{ distance: 1000 }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  try {
    for (let index = 0; index < MOTOBOY_ROUTE_CACHE_MAX + 10; index += 1) {
      await resolveMotoboyDistanceKm({ lat: -23, lng: -46 }, { lat: -23, lng: -46 + index / 100_000 });
    }
    assert.equal(motoboyRouteCacheSizeForTests(), MOTOBOY_ROUTE_CACHE_MAX);
  } finally {
    globalThis.fetch = originalFetch;
    if (prev != null) process.env.MOTOBOY_ROUTE_PROVIDER = prev;
    else delete process.env.MOTOBOY_ROUTE_PROVIDER;
    resetMotoboyRouteCacheForTests();
  }
});

test("429 e 5xx da rota ficam só um minuto", async () => {
  resetMotoboyRouteCacheForTests();
  const prev = process.env.MOTOBOY_ROUTE_PROVIDER;
  process.env.MOTOBOY_ROUTE_PROVIDER = "osrm";
  const originalFetch = globalThis.fetch;
  let now = 1_700_000_000_000;
  let calls = 0;
  setMotoboyRouteClockForTests(() => now);
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response("{}", { status: 502, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ code: "Ok", routes: [{ distance: 65200 }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const origin = { lat: -23.5503898, lng: -46.633081 };
  const dest = { lat: -23.11694, lng: -46.55028 };
  try {
    assert.equal(await resolveMotoboyDistanceKm(origin, dest), null);
    assert.equal(await resolveMotoboyDistanceKm(origin, dest), null);
    assert.equal(calls, 1);
    now += MOTOBOY_ROUTE_TRANSIENT_TTL_MS + 1;
    assert.equal(await resolveMotoboyDistanceKm(origin, dest), 65.2);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (prev != null) process.env.MOTOBOY_ROUTE_PROVIDER = prev;
    else delete process.env.MOTOBOY_ROUTE_PROVIDER;
    resetMotoboyRouteCacheForTests();
  }
});

test("falha de rede da rota não fica em cache", async () => {
  resetMotoboyRouteCacheForTests();
  const prev = process.env.MOTOBOY_ROUTE_PROVIDER;
  process.env.MOTOBOY_ROUTE_PROVIDER = "osrm";
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) throw new Error("econnreset");
    return new Response(JSON.stringify({ code: "Ok", routes: [{ distance: 65200 }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const origin = { lat: -23.5503898, lng: -46.633081 };
  const dest = { lat: -23.2, lng: -46.55 };
  try {
    const first = await resolveMotoboyDistanceKm(origin, dest);
    assert.ok(first);
    assert.notEqual(first, 65.2);
    assert.equal(await resolveMotoboyDistanceKm(origin, dest), 65.2);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (prev != null) process.env.MOTOBOY_ROUTE_PROVIDER = prev;
    else delete process.env.MOTOBOY_ROUTE_PROVIDER;
    resetMotoboyRouteCacheForTests();
  }
});

test("resolveMotoboyDistanceKm cai no Haversine se a rota falhar", async () => {
  resetMotoboyRouteCacheForTests();
  const prev = process.env.MOTOBOY_ROUTE_PROVIDER;
  process.env.MOTOBOY_ROUTE_PROVIDER = "osrm";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ code: "NoRoute", routes: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  try {
    const km = await resolveMotoboyDistanceKm(
      { lat: -23.5503898, lng: -46.633081 },
      { lat: -23.11694, lng: -46.55028 },
    );
    assert.ok(km);
    assert.ok(km > 45 && km < 55, `esperava ~49 km em linha reta, veio ${km}`);
  } finally {
    globalThis.fetch = originalFetch;
    if (prev != null) process.env.MOTOBOY_ROUTE_PROVIDER = prev;
    else delete process.env.MOTOBOY_ROUTE_PROVIDER;
    resetMotoboyRouteCacheForTests();
  }
});
