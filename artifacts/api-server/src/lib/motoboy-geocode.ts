import { AsyncLocalStorage } from "node:async_hooks";

import { combineAbortSignals } from "./abort-signals";
import {
  releaseCepFetch,
  releaseFallbackFetch,
  resetGeocodeInflightForTests,
  runCepFetch,
  runFallbackFetch,
} from "./geocode-inflight";
import { DEFAULT_MOTOBOY_ORIGIN_CEP, haversineKm, normalizeCep, SE_COORDINATES, stripAccents } from "./motoboy-distance";
import { NOMINATIM_SKIP, paceNominatim, resetNominatimPaceForTests } from "./nominatim-pace";

export type GeoCoordinates = { lat: number; lng: number };

type CacheEntry = { coords: GeoCoordinates | null; at: number; ttlMs?: number };

type SourceAttempt = { coords: GeoCoordinates | null; transient: boolean };

type ViaCepAddress = {
  logradouro: string;
  bairro: string;
  localidade: string;
  uf: string;
};

type NominatimHit = {
  coords: GeoCoordinates;
  stateCode: string | null;
  stateName: string | null;
  municipality: string | null;
  neighborhood: string | null;
  names: string[];
  zone: string | null;
  kind: string | null;
};

type HttpResult = {
  ok: boolean;
  status: number;
  data: unknown;
  elapsedMs: number;
  timeout: boolean;
  error?: string;
};

const cache = new Map<string, CacheEntry>();
const destinationCache = new Map<string, CacheEntry>();
const nominatimCache = new Map<string, { hit: NominatimHit | null; hits: NominatimHit[]; at: number }>();
/** Falha da origem não entra no cache da BrasilAPI usado pelo CEP do cliente. */
const originCache = new Map<string, CacheEntry>();

const HIT_TTL_MS = 24 * 60 * 60 * 1000;
/** Falha definitiva (4xx, CEP inexistente, sem coordenada). Timeout e HTTP 5xx não gravam. */
export const MOTOBOY_GEOCODE_MISS_TTL_MS = 5 * 60 * 1000;
/** Timeout da origem não espera 5 s em toda cotação, e não fica no cache longo. */
export const MOTOBOY_ORIGIN_TRANSIENT_TTL_MS = 60 * 1000;
/** Rua sem bairro só vale se estiver perto do centro do bairro do ViaCEP. */
export const MOTOBOY_NOMINATIM_BAIRRO_RADIUS_KM = 3;
/** "Sem resultado" do Nominatim não fica o dia inteiro. */
export const MOTOBOY_NOMINATIM_EMPTY_TTL_MS = 60 * 60 * 1000;
export const MOTOBOY_GEOCODE_CACHE_MAX = 5000;
export const MOTOBOY_AWESOME_TIMEOUT_MS = 8000;
/** Prazo da geolocalização inteira. Estourou, a cotação cai na faixa de CEP. */
export const MOTOBOY_GEOCODE_BUDGET_MS = 12_000;
/** Acima disto o ponto não é o município, mesmo com o nome certo. */
export const MOTOBOY_NOMINATIM_CITY_RADIUS_KM = 60;

const BRASIL_TIMEOUT_MS = 5000;
const VIA_CEP_TIMEOUT_MS = 8000;
const NOMINATIM_TIMEOUT_MS = 8000;
const BRASIL_API_CEP_V2 = "https://brasilapi.com.br/api/cep/v2";
const AWESOME_API_CEP = "https://cep.awesomeapi.com.br/json";
const VIA_CEP = "https://viacep.com.br/ws";
const NOMINATIM_SEARCH = "https://nominatim.openstreetmap.org/search";
const NOMINATIM_UA = "YuriImport-Motoboy/1.0 (https://yury-imports.com; motoboy-geocode)";

const UF_NAME: Record<string, string> = {
  AC: "acre",
  AL: "alagoas",
  AP: "amapa",
  AM: "amazonas",
  BA: "bahia",
  CE: "ceara",
  DF: "distrito federal",
  ES: "espirito santo",
  GO: "goias",
  MA: "maranhao",
  MT: "mato grosso",
  MS: "mato grosso do sul",
  MG: "minas gerais",
  PA: "para",
  PB: "paraiba",
  PR: "parana",
  PE: "pernambuco",
  PI: "piaui",
  RJ: "rio de janeiro",
  RN: "rio grande do norte",
  RS: "rio grande do sul",
  RO: "rondonia",
  RR: "roraima",
  SC: "santa catarina",
  SP: "sao paulo",
  SE: "sergipe",
  TO: "tocantins",
};

let clock: () => number = () => Date.now();
let budgetMs = MOTOBOY_GEOCODE_BUDGET_MS;
const budgetStore = new AsyncLocalStorage<AbortSignal>();

/** BrasilAPI devolve este ponto para CEPs diferentes de São Paulo (ao lado da Sé, não é o endereço). */
export const BRASIL_API_SP_STUB: GeoCoordinates = { lat: -23.5475, lng: -46.63611 };

/** Fontes que batem dentro deste raio descrevem o mesmo lugar. */
export const MOTOBOY_GEOCODE_AGREE_KM = 2;

/** Raio em volta do ponto genérico. A Sé de verdade fica fora (~0,45 km). */
export const MOTOBOY_STUB_RADIUS_KM = 0.35;

export function parseBrasilApiCoordinates(data: unknown): GeoCoordinates | null {
  if (!data || typeof data !== "object") return null;
  const location = (data as { location?: { coordinates?: unknown } }).location;
  const raw = location?.coordinates;
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as { latitude?: unknown; longitude?: unknown };
  return finiteCoordinates(obj.latitude, obj.longitude);
}

export function parseAwesomeApiCoordinates(data: unknown): GeoCoordinates | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as { lat?: unknown; lng?: unknown; latitude?: unknown; longitude?: unknown };
  return finiteCoordinates(obj.lat ?? obj.latitude, obj.lng ?? obj.longitude);
}

function finiteCoordinates(latRaw: unknown, lngRaw: unknown): GeoCoordinates | null {
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat === 0 && lng === 0) return null;
  if (lat < -34 || lat > 6 || lng < -74 || lng > -32) return null;
  return { lat, lng };
}

export function isBrasilApiSpStub(coords: GeoCoordinates, radiusKm = MOTOBOY_STUB_RADIUS_KM): boolean {
  return haversineKm(coords.lat, coords.lng, BRASIL_API_SP_STUB.lat, BRASIL_API_SP_STUB.lng) <= radiusKm;
}

/**
 * Duas fontes a até 2 km: vale a BrasilAPI.
 * Divergência maior: vale a segunda fonte.
 * Só o ponto genérico da Sé, fora de CEP 010: sem coordenada (a cotação cai na faixa de CEP).
 */
export function chooseMotoboyCepCoordinates(input: {
  cep: string;
  brasilApi: GeoCoordinates | null;
  alternate: GeoCoordinates | null;
}): GeoCoordinates | null {
  const cep = normalizeCep(input.cep);
  const brasil = input.brasilApi;
  const alternate = input.alternate;
  let chosen: GeoCoordinates | null = null;
  if (brasil && alternate) {
    const apart = haversineKm(brasil.lat, brasil.lng, alternate.lat, alternate.lng);
    chosen = apart <= MOTOBOY_GEOCODE_AGREE_KM ? brasil : alternate;
  } else {
    chosen = brasil ?? alternate;
  }
  return discardGenericStub(cep, chosen);
}

/** CEP mascarado para log. `09895040` vira `09895-***`. */
export function maskMotoboyCep(cepRaw: string): string {
  const cep = normalizeCep(cepRaw);
  if (cep.length < 5) return "***";
  return `${cep.slice(0, 5)}-***`;
}

export function setMotoboyGeocodeClockForTests(fn: (() => number) | null): void {
  clock = fn ?? (() => Date.now());
}

export function setMotoboyGeocodeBudgetForTests(ms: number | null): void {
  budgetMs = ms == null ? MOTOBOY_GEOCODE_BUDGET_MS : ms;
}

export function sharedFetchCountForTests(): number {
  return sharedFetches.size;
}

export function resetMotoboyGeocodeCacheForTests(): void {
  cache.clear();
  destinationCache.clear();
  nominatimCache.clear();
  originCache.clear();
  clock = () => Date.now();
  resetNominatimPaceForTests();
  resetGeocodeInflightForTests();
  sharedFetches.clear();
  budgetMs = MOTOBOY_GEOCODE_BUDGET_MS;
}

export function trimOldestEntries<T extends { at: number }>(store: Map<string, T>, max = MOTOBOY_GEOCODE_CACHE_MAX): void {
  while (store.size > max) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [key, entry] of store) {
      if (entry.at < oldestAt) {
        oldestAt = entry.at;
        oldestKey = key;
      }
    }
    if (oldestKey == null) break;
    store.delete(oldestKey);
  }
}

/**
 * Rua ou bairro vale se está na UF e, quando o Nominatim diz o município,
 * ele é o mesmo do ViaCEP. Sem raio a partir do centro: Parelheiros fica
 * a mais de 30 km e continua sendo São Paulo. O centro da cidade não precifica.
 */
export function nominatimPlaceAccepted(input: {
  uf: string;
  viaCepCity: string;
  stateCode?: string | null;
  stateName?: string | null;
  municipality?: string | null;
  kind?: string | null;
  distanceFromCenterKm?: number | null;
}): boolean {
  if (!stateMatchesUf(input.uf, input.stateCode, input.stateName)) return false;
  const expected = normalizePlace(input.viaCepCity);
  const found = normalizePlace(String(input.municipality ?? ""));
  if (!found || (expected && found !== expected)) return false;
  const kind = String(input.kind ?? "").trim().toLowerCase();
  if (kind === "city" || kind === "administrative" || kind === "state" || kind === "county" || kind === "boundary") {
    return false;
  }
  const distance = input.distanceFromCenterKm;
  if (distance != null && distance > MOTOBOY_NOMINATIM_CITY_RADIUS_KM) return false;
  if (kind === "village" && (distance == null || distance > MOTOBOY_NOMINATIM_CITY_RADIUS_KM)) return false;
  return true;
}

function normalizePlace(value: string): string {
  return stripAccents(value).replace(/\s+/g, " ").trim();
}

function stateMatchesUf(uf: string, stateCode?: string | null, stateName?: string | null): boolean {
  const code = uf.trim().toUpperCase();
  const fromIso = String(stateCode ?? "").trim().toUpperCase();
  if (fromIso) return fromIso === code;
  const name = stripAccents(String(stateName ?? "")).replace(/\s+/g, " ").trim();
  if (!name) return false;
  return name === UF_NAME[code];
}

function discardGenericStub(cep: string, coords: GeoCoordinates | null): GeoCoordinates | null {
  if (!coords) return null;
  if (isBrasilApiSpStub(coords) && !cep.startsWith("010")) return null;
  return coords;
}

function cacheGetFrom(store: Map<string, CacheEntry>, key: string): GeoCoordinates | null | undefined {
  const hit = store.get(key);
  if (!hit) return undefined;
  const ttl = hit.ttlMs ?? (hit.coords ? HIT_TTL_MS : MOTOBOY_GEOCODE_MISS_TTL_MS);
  if (clock() - hit.at > ttl) {
    store.delete(key);
    return undefined;
  }
  return hit.coords;
}

function remember(store: Map<string, CacheEntry>, key: string, attempt: SourceAttempt): void {
  if (attempt.transient) return;
  store.set(key, { coords: attempt.coords, at: clock() });
  trimOldestEntries(store);
}

function maskCepsInText(text: string): string {
  return text.replace(/\d{5}-?\d{3}/g, (cep) => maskMotoboyCep(cep));
}

function sanitizeLogText(text: string): string {
  let out = String(text ?? "");
  const key = String(process.env.AWESOMEAPI_KEY ?? "").trim();
  if (key) out = out.split(key).join("[redacted]");
  out = out.replace(/x-api-key\s*[:=]\s*\S+/gi, "x-api-key=[redacted]");
  out = maskCepsInText(out);
  return out.replace(/\s+/g, " ").trim().slice(0, 140);
}

function logMotoboyGeocode(input: {
  source: string;
  cep: string;
  status?: number;
  timeout?: boolean;
  error?: string;
  elapsedMs: number;
  attempt?: number;
  detail?: string;
}): void {
  const parts = ["[MotoboyGeocode]", `fonte=${input.source}`, `cep=${maskMotoboyCep(input.cep)}`];
  if (input.attempt != null) parts.push(`tentativa=${input.attempt}`);
  if (input.detail) parts.push(sanitizeLogText(input.detail));
  if (input.status) parts.push(`status=${input.status}`);
  if (input.timeout) parts.push("timeout");
  const error = input.error ? sanitizeLogText(input.error) : "";
  if (error && error !== "timeout") parts.push(`erro=${error}`);
  parts.push(`duracaoMs=${Math.max(0, Math.round(input.elapsedMs))}`);
  console.warn(parts.join(" "));
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = String((err as { name?: unknown }).name ?? "");
  if (name === "TimeoutError" || name === "AbortError") return true;
  const message = String((err as { message?: unknown }).message ?? "");
  return /timeout|timed out|aborted/i.test(message);
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message || err.name || "erro";
  return "erro";
}

function httpStatus(res: { ok: boolean; status?: number }): number {
  return typeof res.status === "number" && res.status > 0 ? res.status : (res.ok ? 200 : 0);
}

type SharedFetch = { controller: AbortController; waiters: number; done: boolean };
const sharedFetches = new Map<string, SharedFetch>();

function joinSharedFetch(url: string): SharedFetch {
  const current = sharedFetches.get(url);
  if (current && !current.done) {
    current.waiters += 1;
    return current;
  }
  const created: SharedFetch = { controller: new AbortController(), waiters: 1, done: false };
  sharedFetches.set(url, created);
  return created;
}

function leaveSharedFetch(url: string, entry: SharedFetch, lane: "cep" | "fallback"): void {
  entry.waiters -= 1;
  if (entry.waiters > 0 || entry.done) return;
  entry.done = true;
  sharedFetches.delete(url);
  if (lane === "fallback") releaseFallbackFetch(url);
  else releaseCepFetch(url);
  entry.controller.abort();
}

async function waitForCaller<T>(work: Promise<T>, budget?: AbortSignal): Promise<T | "aborted"> {
  if (!budget) return work;
  if (budget.aborted) return "aborted";
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      budget.removeEventListener("abort", onAbort);
      resolve("aborted");
    };
    budget.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        budget.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        budget.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function requestJson(
  url: string,
  timeoutMs: number,
  headers: Record<string, string>,
  lane: "cep" | "fallback" = "cep",
): Promise<HttpResult> {
  const started = Date.now();
  const budget = budgetStore.getStore();
  if (budget?.aborted) {
    return { ok: false, status: 0, data: null, elapsedMs: 0, timeout: true };
  }
  const shared = joinSharedFetch(url);
  const task = async (): Promise<HttpResult> => {
  try {
    const res = await fetch(url, {
      signal: combineAbortSignals([AbortSignal.timeout(timeoutMs), shared.controller.signal]),
      headers,
      redirect: "error",
    });
    const status = httpStatus(res);
    try {
      const data = await res.json() as unknown;
      return { ok: res.ok, status, data, elapsedMs: Date.now() - started, timeout: false };
    } catch (err) {
      const timeout = isTimeoutError(err);
      return {
        ok: false,
        status,
        data: null,
        elapsedMs: Date.now() - started,
        timeout,
        error: timeout ? undefined : "corpo_invalido",
      };
    }
  } catch (err) {
    const timeout = isTimeoutError(err);
    return {
      ok: false,
      status: 0,
      data: null,
      elapsedMs: Date.now() - started,
      timeout,
      error: timeout ? undefined : errorText(err),
    };
  } finally {
    shared.done = true;
  }
  };
  const work = lane === "fallback" ? runFallbackFetch(task, url) : runCepFetch(task, url);
  const finished = work.finally(() => {
    if (sharedFetches.get(url) === shared) sharedFetches.delete(url);
  });
  const ran = await waitForCaller(finished, budget);
  if (ran === "aborted") leaveSharedFetch(url, shared, lane);
  else shared.waiters = Math.max(0, shared.waiters - 1);
  if (ran === "aborted") {
    return { ok: false, status: 0, data: null, elapsedMs: Date.now() - started, timeout: true };
  }
  if (ran === "busy") {
    if (sharedFetches.get(url) === shared) sharedFetches.delete(url);
    return { ok: false, status: 0, data: null, elapsedMs: Date.now() - started, timeout: false, error: "ocupado" };
  }
  return ran;
}

function messageOf(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  return String((data as { message?: unknown }).message ?? "").trim();
}

function brasilServiceError(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as { type?: unknown; message?: unknown };
  const type = String(obj.type ?? "").trim().toLowerCase();
  const message = String(obj.message ?? "");
  if (type === "service_error" || /servi[cç]os de cep retornaram erro/i.test(message)) return "service_error";
  return null;
}

function awesomeHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "yury-imports-motoboy/1.0",
  };
  const key = String(process.env.AWESOMEAPI_KEY ?? "").trim();
  if (key) headers["x-api-key"] = key;
  return headers;
}

async function awesomeOnce(cep: string, attempt: number): Promise<SourceAttempt & { retry: boolean }> {
  const http = await requestJson(`${AWESOME_API_CEP}/${cep}`, MOTOBOY_AWESOME_TIMEOUT_MS, awesomeHeaders());
  if (http.timeout || http.error) {
    logMotoboyGeocode({
      source: "awesomeapi",
      cep,
      attempt,
      timeout: http.timeout,
      error: http.error,
      elapsedMs: http.elapsedMs,
    });
    return { coords: null, transient: true, retry: http.timeout };
  }
  if (!http.ok) {
    const retry = http.status === 429 || http.status >= 500;
    logMotoboyGeocode({
      source: "awesomeapi",
      cep,
      attempt,
      status: http.status,
      error: brasilServiceError(http.data) || messageOf(http.data) || (http.status >= 500 ? "http_5xx" : undefined),
      elapsedMs: http.elapsedMs,
    });
    return { coords: null, transient: http.status >= 500, retry };
  }
  const coords = parseAwesomeApiCoordinates(http.data);
  if (!coords) {
    logMotoboyGeocode({
      source: "awesomeapi",
      cep,
      attempt,
      status: http.status,
      error: "sem_coordenada",
      elapsedMs: http.elapsedMs,
    });
  }
  return { coords, transient: false, retry: false };
}

async function lookupAwesome(cep: string): Promise<SourceAttempt> {
  let transient = false;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const once = await awesomeOnce(cep, attempt);
    if (once.coords) return { coords: once.coords, transient: false };
    transient = once.transient;
    if (!once.retry || attempt === 2) break;
  }
  return { coords: null, transient };
}

async function fetchBrasilApi(cep: string): Promise<SourceAttempt> {
  const http = await requestJson(`${BRASIL_API_CEP_V2}/${cep}`, BRASIL_TIMEOUT_MS, { Accept: "application/json" }, "cep");
  if (http.timeout || http.error) {
    logMotoboyGeocode({
      source: "brasilapi",
      cep,
      timeout: http.timeout,
      error: http.error,
      elapsedMs: http.elapsedMs,
    });
    return { coords: null, transient: true };
  }
  const serviceError = brasilServiceError(http.data);
  if (serviceError) {
    logMotoboyGeocode({
      source: "brasilapi",
      cep,
      status: http.status,
      error: `${serviceError} ${messageOf(http.data)}`.trim(),
      elapsedMs: http.elapsedMs,
    });
    return { coords: null, transient: false };
  }
  if (!http.ok) {
    const transient = http.status >= 500 || http.status === 429;
    logMotoboyGeocode({
      source: "brasilapi",
      cep,
      status: http.status,
      error: messageOf(http.data) || (http.status === 429 ? "http_429" : transient ? "http_5xx" : "sem_coordenada"),
      elapsedMs: http.elapsedMs,
    });
    return { coords: null, transient };
  }
  const coords = parseBrasilApiCoordinates(http.data);
  if (!coords) {
    logMotoboyGeocode({
      source: "brasilapi",
      cep,
      status: http.status,
      error: "sem_coordenada",
      elapsedMs: http.elapsedMs,
    });
  }
  return { coords, transient: false };
}

async function lookupBrasilApi(cep: string): Promise<SourceAttempt> {
  const cached = cacheGetFrom(cache, cep);
  if (cached !== undefined) return { coords: cached, transient: false };
  const result = await fetchBrasilApi(cep);
  remember(cache, cep, result);
  return result;
}

export async function geocodeCepBrasilApi(cepRaw: string): Promise<GeoCoordinates | null> {
  const cep = normalizeCep(cepRaw);
  if (cep.length !== 8) return null;
  return (await lookupBrasilApi(cep)).coords;
}

function parseViaCepAddress(data: unknown): ViaCepAddress | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as {
    erro?: unknown;
    logradouro?: unknown;
    bairro?: unknown;
    localidade?: unknown;
    uf?: unknown;
  };
  if (obj.erro === true || obj.erro === "true") return null;
  const localidade = String(obj.localidade ?? "").trim();
  const uf = String(obj.uf ?? "").trim().toUpperCase();
  if (!localidade || !/^[A-Z]{2}$/.test(uf)) return null;
  return {
    logradouro: String(obj.logradouro ?? "").trim(),
    bairro: String(obj.bairro ?? "").trim(),
    localidade,
    uf,
  };
}

async function lookupViaCep(cep: string): Promise<{ address: ViaCepAddress | null; transient: boolean }> {
  const http = await requestJson(`${VIA_CEP}/${cep}/json/`, VIA_CEP_TIMEOUT_MS, { Accept: "application/json" }, "fallback");
  if (http.timeout || http.error || http.status >= 500 || http.status === 429) {
    logMotoboyGeocode({
      source: "viacep",
      cep,
      status: http.status || undefined,
      timeout: http.timeout,
      error: http.error || (http.status === 429 ? "http_429" : http.status >= 500 ? "http_5xx" : undefined),
      elapsedMs: http.elapsedMs,
    });
    return { address: null, transient: true };
  }
  const address = http.ok ? parseViaCepAddress(http.data) : null;
  if (!address) {
    logMotoboyGeocode({
      source: "viacep",
      cep,
      status: http.status,
      error: "cep_inexistente",
      elapsedMs: http.elapsedMs,
    });
    return { address: null, transient: false };
  }
  return { address, transient: false };
}

function parseNominatimHit(data: unknown): NominatimHit | null {
  if (!Array.isArray(data) || data.length === 0) return null;
  const row = data[0];
  if (!row || typeof row !== "object") return null;
  const obj = row as {
    lat?: unknown;
    lon?: unknown;
    type?: unknown;
    addresstype?: unknown;
    address?: Record<string, unknown>;
  };
  const coords = finiteCoordinates(obj.lat, obj.lon);
  if (!coords) return null;
  const address = obj.address ?? {};
  const iso = String(address["ISO3166-2-lvl4"] ?? "");
  const stateCode = /^BR-[A-Z]{2}$/.test(iso) ? iso.slice(3) : null;
  const stateName = address.state != null ? String(address.state) : null;
  const municipality = ["city", "town", "municipality", "village"]
    .map((key) => address[key])
    .find((value) => value != null && String(value).trim());
  const names = ["suburb", "neighbourhood", "quarter", "city_district"]
    .map((key) => address[key])
    .filter((value) => value != null && String(value).trim())
    .map((value) => String(value).trim());
  const zoneValue = address.district ?? address.city_district;
  const zone = zoneValue != null && String(zoneValue).trim() ? String(zoneValue).trim() : null;
  const kind = String(obj.addresstype || obj.type || "").trim() || null;
  return {
    coords,
    stateCode,
    stateName,
    municipality: municipality == null ? null : String(municipality).trim(),
    neighborhood: names[0] ?? null,
    names,
    zone,
    kind,
  };
}

function parseNominatimHits(data: unknown): NominatimHit[] {
  if (!Array.isArray(data)) return [];
  return data.flatMap((row) => {
    const hit = parseNominatimHit([row]);
    return hit ? [hit] : [];
  });
}

function nominatimStreetUrl(street: string, city: string, uf: string): string {
  const params = new URLSearchParams({
    format: "jsonv2",
    addressdetails: "1",
    limit: "1",
    countrycodes: "br",
    street,
    city,
    state: uf,
    country: "Brasil",
  });
  return `${NOMINATIM_SEARCH}?${params.toString()}`;
}

function nominatimQueryUrl(query: string, limit = 1): string {
  const params = new URLSearchParams({
    format: "jsonv2",
    addressdetails: "1",
    limit: String(limit),
    countrycodes: "br",
    q: query,
  });
  return `${NOMINATIM_SEARCH}?${params.toString()}`;
}

function nominatimTtl(hit: NominatimHit | null): number {
  return hit ? HIT_TTL_MS : MOTOBOY_NOMINATIM_EMPTY_TTL_MS;
}

function readNominatimCache(url: string): { hit: NominatimHit | null; hits: NominatimHit[]; transient: false; elapsedMs: number; status: number } | undefined {
  const cached = nominatimCache.get(url);
  if (!cached || clock() - cached.at > nominatimTtl(cached.hit)) {
    if (cached) nominatimCache.delete(url);
    return undefined;
  }
  return { hit: cached.hit, hits: cached.hits, transient: false, elapsedMs: 0, status: 200 };
}

async function lookupNominatim(
  url: string,
  cep: string,
  consulta: string,
): Promise<{ hit: NominatimHit | null; hits: NominatimHit[]; transient: boolean; elapsedMs: number; status: number }> {
  const ready = readNominatimCache(url);
  if (ready) return ready;
  const paced = await paceNominatim(async (): Promise<{
    hit: NominatimHit | null;
    hits: NominatimHit[];
    transient: boolean;
    elapsedMs: number;
    status: number;
  }> => {
    const http = await requestJson(url, NOMINATIM_TIMEOUT_MS, {
      Accept: "application/json",
      "Accept-Language": "pt-BR",
      "User-Agent": NOMINATIM_UA,
    }, "fallback");
    if (http.timeout || http.error || http.status >= 500 || http.status === 429) {
      logMotoboyGeocode({
        source: "nominatim",
        cep,
        detail: `consulta=${consulta}`,
        status: http.status || undefined,
        timeout: http.timeout,
        error: http.error || (http.status === 429 ? "http_429" : http.status >= 500 ? "http_5xx" : undefined),
        elapsedMs: http.elapsedMs,
      });
      return { hit: null, hits: [], transient: true, elapsedMs: http.elapsedMs, status: http.status };
    }
    if (!http.ok) {
      logMotoboyGeocode({
        source: "nominatim",
        cep,
        detail: `consulta=${consulta}`,
        status: http.status,
        error: messageOf(http.data) || "http_erro",
        elapsedMs: http.elapsedMs,
      });
      return { hit: null, hits: [], transient: false, elapsedMs: http.elapsedMs, status: http.status };
    }
    const hits = parseNominatimHits(http.data);
    const hit = hits[0] ?? null;
    nominatimCache.set(url, { hit, hits, at: clock() });
    trimOldestEntries(nominatimCache);
    if (!hit) {
      logMotoboyGeocode({
        source: "nominatim",
        cep,
        detail: `consulta=${consulta}`,
        status: http.status,
        error: "sem_resultado",
        elapsedMs: http.elapsedMs,
      });
    }
    return { hit, hits, transient: false, elapsedMs: http.elapsedMs, status: http.status };
  }, readNominatimCache.bind(null, url));
  if (paced === NOMINATIM_SKIP) {
    logMotoboyGeocode({
      source: "nominatim",
      cep,
      detail: `consulta=${consulta}`,
      error: "fila",
      elapsedMs: 0,
    });
    return { hit: null, hits: [], transient: true, elapsedMs: 0, status: 0 };
  }
  return paced;
}

function distanceFromCenter(point: GeoCoordinates, center: GeoCoordinates | null): number | null {
  if (!center) return null;
  return haversineKm(point.lat, point.lng, center.lat, center.lng);
}

function refusalReason(
  uf: string,
  viaCepCity: string,
  hit: NominatimHit,
  center: GeoCoordinates | null,
): string | null {
  if (!stateMatchesUf(uf, hit.stateCode, hit.stateName)) return "fora_da_uf";
  if (isBrasilApiSpStub(hit.coords)) return "pino_generico";
  const expected = normalizePlace(viaCepCity);
  const found = normalizePlace(hit.municipality ?? "");
  if (found && expected && found !== expected) return "outro_municipio";
  const kind = String(hit.kind ?? "").trim().toLowerCase();
  if (kind === "city" || kind === "administrative" || kind === "state" || kind === "county" || kind === "boundary") {
    return "tipo_cidade";
  }
  const distance = distanceFromCenter(hit.coords, center);
  if (distance != null && distance > MOTOBOY_NOMINATIM_CITY_RADIUS_KM) return "longe_do_centro";
  const needsRadius = !found || kind === "village";
  if (needsRadius && distance == null) return "sem_centro";
  if (!nominatimPlaceAccepted({
    uf,
    viaCepCity,
    stateCode: hit.stateCode,
    stateName: hit.stateName,
    municipality: hit.municipality,
    kind: hit.kind,
    distanceFromCenterKm: distance,
  })) return "recusado";
  return null;
}

function neighborhoodMatches(viaBairro: string, hit: NominatimHit): boolean {
  const expected = normalizePlace(viaBairro);
  if (!expected) return false;
  const names = hit.names.length > 0 ? hit.names : (hit.neighborhood ? [hit.neighborhood] : []);
  return names.some((name) => normalizePlace(name) === expected);
}

function placesSpreadKm(points: GeoCoordinates[]): number {
  let max = 0;
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      max = Math.max(max, haversineKm(points[i].lat, points[i].lng, points[j].lat, points[j].lng));
    }
  }
  return max;
}

async function lookupViaCepNominatim(cep: string): Promise<SourceAttempt> {
  const via = await lookupViaCep(cep);
  if (!via.address) return { coords: null, transient: via.transient };

  const { logradouro, bairro, localidade, uf } = via.address;
  const city = await lookupNominatim(
    nominatimQueryUrl(`${localidade}, ${uf}, Brasil`),
    cep,
    "cidade",
  );
  const center = city.hit && stateMatchesUf(uf, city.hit.stateCode, city.hit.stateName)
    && (!city.hit.municipality || normalizePlace(city.hit.municipality) === normalizePlace(localidade))
    ? city.hit.coords
    : null;
  let transient = city.transient;

  const loggedReasons = new Set<string>();
  const logRefusal = (consulta: string, reason: string, status: number | undefined, elapsedMs: number) => {
    if (loggedReasons.has(reason)) return;
    loggedReasons.add(reason);
    logMotoboyGeocode({
      source: "nominatim",
      cep,
      detail: `consulta=${consulta} recusado=${reason}`,
      status,
      elapsedMs,
    });
  };
  const tryPlace = async (consulta: "rua" | "bairro", url: string): Promise<NominatimHit | null> => {
    const found = await lookupNominatim(url, cep, consulta);
    transient = transient || found.transient;
    if (!found.hit) return null;
    const reason = refusalReason(uf, localidade, found.hit, center);
    if (reason) {
      logRefusal(consulta, reason, found.status || undefined, found.elapsedMs);
      return null;
    }
    return found.hit;
  };

  const street = logradouro ? await tryPlace("rua", nominatimStreetUrl(logradouro, localidade, uf)) : null;
  const area = bairro
    ? await lookupNominatim(nominatimQueryUrl(`${bairro}, ${localidade}, ${uf}, Brasil`, 5), cep, "bairro")
    : null;
  if (area) transient = transient || area.transient;
  const neighborhoods = (area?.hits ?? []).filter((hit) => {
    const reason = refusalReason(uf, localidade, hit, center);
    if (!reason) return true;
    logRefusal("bairro", reason, area?.status || undefined, area?.elapsedMs ?? 0);
    return false;
  });
  const chosen = pickNominatimHit(bairro, localidade, street, neighborhoods);
  if (!chosen) return { coords: null, transient };
  logMotoboyGeocode({
    source: "nominatim",
    cep,
    detail: `consulta=${chosen === street ? "rua" : "bairro"} aceito=${chosen === street ? "rua" : "bairro"}`,
    status: 200,
    elapsedMs: 0,
  });
  return { coords: chosen.coords, transient: false };
}

function confirmedNeighborhood(
  viaBairro: string,
  viaCity: string,
  street: NominatimHit | null,
  hits: NominatimHit[],
): NominatimHit | null {
  const named = hits.filter((hit) => {
    const city = normalizePlace(hit.municipality ?? "");
    return city && city === normalizePlace(viaCity) && neighborhoodMatches(viaBairro, hit);
  });
  if (named.length === 0 || !street) return null;
  if (placesSpreadKm(named.map((hit) => hit.coords)) > MOTOBOY_NOMINATIM_BAIRRO_RADIUS_KM) return null;
  const center = named[0];
  const distance = haversineKm(street.coords.lat, street.coords.lng, center.coords.lat, center.coords.lng);
  if (distance <= MOTOBOY_NOMINATIM_BAIRRO_RADIUS_KM) return center;
  return null;
}

function pickNominatimHit(
  viaBairro: string,
  viaCity: string,
  street: NominatimHit | null,
  neighborhoods: NominatimHit[],
): NominatimHit | null {
  const confirmed = confirmedNeighborhood(viaBairro, viaCity, street, neighborhoods);
  if (!confirmed || !street) return null;
  const distance = haversineKm(street.coords.lat, street.coords.lng, confirmed.coords.lat, confirmed.coords.lng);
  if (distance > MOTOBOY_NOMINATIM_BAIRRO_RADIUS_KM) return null;
  return street;
}

/**
 * Ponto do CEP para cotar Motoboy.
 * AwesomeAPI primeiro (chave opcional), BrasilAPI em seguida.
 * Sem pino confiável de rua ou bairro, devolve null e a cotação cai na faixa de CEP.
 */
export async function geocodeMotoboyCep(cepRaw: string, budget?: AbortSignal): Promise<GeoCoordinates | null> {
  const cep = normalizeCep(cepRaw);
  if (cep.length !== 8) return null;
  const cached = cacheGetFrom(destinationCache, cep);
  if (cached !== undefined) return cached;

  const signal = budget ?? AbortSignal.timeout(budgetMs);
  return budgetStore.run(signal, () => resolveMotoboyCep(cep));
}

async function resolveMotoboyCep(cep: string): Promise<GeoCoordinates | null> {
  const [awesome, brasil] = await Promise.all([
    lookupAwesome(cep),
    lookupBrasilApi(cep),
  ]);
  const chosen = chooseMotoboyCepCoordinates({
    cep,
    brasilApi: brasil.coords,
    alternate: awesome.coords,
  });
  if (chosen) {
    remember(destinationCache, cep, { coords: chosen, transient: false });
    return chosen;
  }

  const fallback = await lookupViaCepNominatim(cep);
  const budgetAborted = budgetStore.getStore()?.aborted === true;
  remember(destinationCache, cep, {
    coords: fallback.coords,
    transient: budgetAborted || (fallback.coords ? fallback.transient : (awesome.transient || brasil.transient || fallback.transient)),
  });
  return fallback.coords;
}

function originConstant(cep: string): GeoCoordinates | null {
  return cep === DEFAULT_MOTOBOY_ORIGIN_CEP ? SE_COORDINATES : null;
}

export async function geocodeOriginCep(cepRaw: string, budget?: AbortSignal): Promise<GeoCoordinates | null> {
  if (budget) return budgetStore.run(budget, () => resolveOriginCep(cepRaw));
  return resolveOriginCep(cepRaw);
}

async function resolveOriginCep(cepRaw: string): Promise<GeoCoordinates | null> {
  const cep = normalizeCep(cepRaw);
  if (cep.length !== 8) return originConstant(cep);
  const cached = cacheGetFrom(originCache, cep);
  if (cached) return cached;
  if (cached === null) return originConstant(cep);
  const result = await lookupBrasilApi(cep);
  if (result.coords) {
    originCache.set(cep, { coords: result.coords, at: clock() });
    trimOldestEntries(originCache);
    return result.coords;
  }
  if (!result.transient) {
    originCache.set(cep, { coords: null, at: clock() });
    trimOldestEntries(originCache);
    return originConstant(cep);
  }
  const fresh = cacheGetFrom(originCache, cep);
  if (fresh) return fresh;
  originCache.set(cep, { coords: null, at: clock(), ttlMs: MOTOBOY_ORIGIN_TRANSIENT_TTL_MS });
  trimOldestEntries(originCache);
  return originConstant(cep);
}
