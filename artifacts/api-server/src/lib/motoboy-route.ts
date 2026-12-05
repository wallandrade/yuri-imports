/** Distância de rua (carro/moto) para cotação Motoboy por km. Haversine só se a rota falhar. */

import { combineAbortSignals } from "./abort-signals";
import { haversineKm } from "./motoboy-distance";
import { trimOldestEntries, type GeoCoordinates } from "./motoboy-geocode";

const HIT_TTL_MS = 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 60 * 60 * 1000;
/** 403, 429 e 5xx da rota não ficam uma hora. */
export const MOTOBOY_ROUTE_TRANSIENT_TTL_MS = 60 * 1000;
export const MOTOBOY_ROUTE_CACHE_MAX = 5000;
const FETCH_TIMEOUT_MS = 8000;
const DEFAULT_OSRM_URL = "https://router.project-osrm.org";

type CacheEntry = { km: number | null; at: number; ttlMs?: number; httpError?: boolean };

const cache = new Map<string, CacheEntry>();
let routeClock: () => number = () => Date.now();

export function setMotoboyRouteClockForTests(clock: (() => number) | null): void {
  routeClock = clock ?? (() => Date.now());
}

export function resetMotoboyRouteCacheForTests(): void {
  cache.clear();
  routeClock = () => Date.now();
}

export function motoboyRouteCacheSizeForTests(): number {
  return cache.size;
}

function roundCoord(n: number): string {
  return n.toFixed(5);
}

function cacheKey(origin: GeoCoordinates, dest: GeoCoordinates): string {
  return `${roundCoord(origin.lat)},${roundCoord(origin.lng)}|${roundCoord(dest.lat)},${roundCoord(dest.lng)}`;
}

function cacheGet(key: string): { km: number | null; httpError: boolean } | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  const ttl = hit.ttlMs ?? (hit.km != null ? HIT_TTL_MS : MISS_TTL_MS);
  if (routeClock() - hit.at > ttl) {
    cache.delete(key);
    return undefined;
  }
  return { km: hit.km, httpError: hit.httpError === true };
}

export function metersToRouteKm(meters: number): number | null {
  const n = Number(meters);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n / 1000;
}

export function parseOsrmRouteKm(data: unknown): number | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as { code?: unknown; routes?: unknown };
  if (String(obj.code ?? "").toLowerCase() !== "ok") return null;
  if (!Array.isArray(obj.routes) || obj.routes.length === 0) return null;
  const first = obj.routes[0];
  if (!first || typeof first !== "object") return null;
  return metersToRouteKm(Number((first as { distance?: unknown }).distance));
}

export function parseGoogleDistanceMatrixKm(data: unknown): number | null {
  if (!data || typeof data !== "object") return null;
  const rows = (data as { rows?: unknown }).rows;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const elements = (rows[0] as { elements?: unknown } | undefined)?.elements;
  if (!Array.isArray(elements) || elements.length === 0) return null;
  const el = elements[0] as { status?: unknown; distance?: { value?: unknown } };
  if (String(el?.status ?? "").toUpperCase() !== "OK") return null;
  return metersToRouteKm(Number(el.distance?.value));
}

export function buildOsrmRouteUrl(origin: GeoCoordinates, dest: GeoCoordinates, baseUrl = DEFAULT_OSRM_URL): string {
  const base = String(baseUrl || DEFAULT_OSRM_URL).replace(/\/$/, "");
  return `${base}/route/v1/driving/${origin.lng},${origin.lat};${dest.lng},${dest.lat}?overview=false&alternatives=false`;
}

export function googleMapsApiKey(): string {
  return String(
    process.env.MOTOBOY_GOOGLE_MAPS_API_KEY
    || process.env.GOOGLE_MAPS_API_KEY
    || process.env.GOOGLE_DIRECTIONS_API_KEY
    || "",
  ).trim();
}

export function resolveMotoboyRouteProvider(): "google" | "osrm" {
  const raw = String(process.env.MOTOBOY_ROUTE_PROVIDER || "").trim().toLowerCase();
  if (raw === "osrm") return "osrm";
  if (raw === "google" && googleMapsApiKey()) return "google";
  if (raw === "google") return "osrm";
  if (googleMapsApiKey()) return "google";
  return "osrm";
}

function osrmBaseUrl(): string {
  const raw = String(process.env.MOTOBOY_OSRM_URL || "").trim();
  return raw || DEFAULT_OSRM_URL;
}

type RouteFetch = { km: number | null; status: number; timeout: boolean };

async function fetchJson(url: string, headers: Record<string, string> = {}, budget?: AbortSignal): Promise<RouteFetch & { data: unknown | null }> {
  try {
    const res = await fetch(url, {
      signal: budget
        ? combineAbortSignals([AbortSignal.timeout(FETCH_TIMEOUT_MS), budget])
        : AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: "application/json", "User-Agent": "yury-imports-motoboy/1.0", ...headers },
      redirect: "error",
    });
    if (!res.ok) return { data: null, km: null, status: res.status, timeout: false };
    const data = await res.json() as unknown;
    return { data, km: null, status: res.status, timeout: false };
  } catch (err) {
    const name = err && typeof err === "object" ? String((err as { name?: unknown }).name ?? "") : "";
    const timeout = budget?.aborted === true || name === "TimeoutError" || name === "AbortError";
    return { data: null, km: null, status: 0, timeout };
  }
}

async function fetchOsrmKm(origin: GeoCoordinates, dest: GeoCoordinates, budget?: AbortSignal): Promise<RouteFetch> {
  const fetched = await fetchJson(buildOsrmRouteUrl(origin, dest, osrmBaseUrl()), {}, budget);
  return { km: parseOsrmRouteKm(fetched.data), status: fetched.status, timeout: fetched.timeout };
}

async function fetchGoogleKm(origin: GeoCoordinates, dest: GeoCoordinates, budget?: AbortSignal): Promise<RouteFetch> {
  const key = googleMapsApiKey();
  if (!key) return { km: null, status: 0, timeout: false };
  const params = new URLSearchParams({
    origins: `${origin.lat},${origin.lng}`,
    destinations: `${dest.lat},${dest.lng}`,
    mode: "driving",
    language: "pt-BR",
    key,
  });
  const fetched = await fetchJson(`https://maps.googleapis.com/maps/api/distancematrix/json?${params.toString()}`, {}, budget);
  return { km: parseGoogleDistanceMatrixKm(fetched.data), status: fetched.status, timeout: fetched.timeout };
}

/** Km de trajeto de rua. 429 e 5xx não viram linha reta. */
export async function roadDistanceKm(
  origin: GeoCoordinates,
  dest: GeoCoordinates,
  budget?: AbortSignal,
): Promise<{ km: number | null; httpError: boolean }> {
  const key = cacheKey(origin, dest);
  const cached = cacheGet(key);
  if (cached) return cached;

  const provider = resolveMotoboyRouteProvider();
  let found: RouteFetch = { km: null, status: 0, timeout: false };
  if (budget?.aborted) return { km: null, httpError: false };
  if (provider === "google") {
    found = await fetchGoogleKm(origin, dest, budget);
    if (found.km == null && !budget?.aborted) found = await fetchOsrmKm(origin, dest, budget);
  } else {
    found = await fetchOsrmKm(origin, dest, budget);
  }

  if ((budget?.aborted || found.timeout || found.status === 0) && found.km == null) {
    return { km: null, httpError: false };
  }
  const httpError = found.km == null && (found.status === 403 || found.status === 429 || found.status >= 500);
  cache.set(key, {
    km: found.km,
    at: routeClock(),
    ttlMs: httpError ? MOTOBOY_ROUTE_TRANSIENT_TTL_MS : undefined,
    httpError,
  });
  trimOldestEntries(cache, MOTOBOY_ROUTE_CACHE_MAX);
  return { km: found.km, httpError };
}

/**
 * Rota de rua. 429 e 5xx devolvem null para a cotação cair na faixa de CEP.
 * Outra falha da rota usa a linha reta.
 */
export async function resolveMotoboyDistanceKm(
  origin: GeoCoordinates,
  dest: GeoCoordinates,
  budget?: AbortSignal,
): Promise<number | null> {
  if (budget?.aborted) return haversineKm(origin.lat, origin.lng, dest.lat, dest.lng);
  const road = await roadDistanceKm(origin, dest, budget);
  if (budget?.aborted) return haversineKm(origin.lat, origin.lng, dest.lat, dest.lng);
  if (road.httpError) return null;
  if (road.km != null && road.km > 0) return road.km;
  return haversineKm(origin.lat, origin.lng, dest.lat, dest.lng);
}
