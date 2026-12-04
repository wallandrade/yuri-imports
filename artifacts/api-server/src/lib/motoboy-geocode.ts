import { haversineKm, normalizeCep, SE_COORDINATES, stripAccents } from "./motoboy-distance";

export type GeoCoordinates = { lat: number; lng: number };

type CacheEntry = { coords: GeoCoordinates | null; at: number };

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
const nominatimCache = new Map<string, { hit: NominatimHit | null; at: number }>();

const HIT_TTL_MS = 24 * 60 * 60 * 1000;
/** Falha definitiva (4xx, CEP inexistente, sem coordenada). Timeout e HTTP 5xx não gravam. */
export const MOTOBOY_GEOCODE_MISS_TTL_MS = 5 * 60 * 1000;
export const MOTOBOY_AWESOME_TIMEOUT_MS = 8000;
export const MOTOBOY_NOMINATIM_CITY_RADIUS_KM = 30;

const BRASIL_TIMEOUT_MS = 5000;
const VIA_CEP_TIMEOUT_MS = 8000;
const NOMINATIM_TIMEOUT_MS = 8000;
const NOMINATIM_GAP_MS = 1000;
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
let nominatimTail: Promise<void> = Promise.resolve();
let nominatimNotBefore = 0;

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

export function resetMotoboyGeocodeCacheForTests(): void {
  cache.clear();
  destinationCache.clear();
  nominatimCache.clear();
  clock = () => Date.now();
  nominatimTail = Promise.resolve();
  nominatimNotBefore = 0;
}

/** Ponto de rua/bairro vale se está na UF e a até 30 km do centro da cidade. */
export function nominatimPointFitsCity(input: {
  point: GeoCoordinates;
  cityCenter: GeoCoordinates;
  uf: string;
  stateCode?: string | null;
  stateName?: string | null;
}): boolean {
  if (!stateMatchesUf(input.uf, input.stateCode, input.stateName)) return false;
  const km = haversineKm(
    input.point.lat,
    input.point.lng,
    input.cityCenter.lat,
    input.cityCenter.lng,
  );
  return km <= MOTOBOY_NOMINATIM_CITY_RADIUS_KM;
}

function stateMatchesUf(uf: string, stateCode?: string | null, stateName?: string | null): boolean {
  const code = uf.trim().toUpperCase();
  const fromIso = String(stateCode ?? "").trim().toUpperCase();
  if (fromIso) return fromIso === code;
  const name = stripAccents(String(stateName ?? "")).replace(/\s+/g, " ").trim();
  if (!name) return true;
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
  const ttl = hit.coords ? HIT_TTL_MS : MOTOBOY_GEOCODE_MISS_TTL_MS;
  if (clock() - hit.at > ttl) {
    store.delete(key);
    return undefined;
  }
  return hit.coords;
}

function remember(store: Map<string, CacheEntry>, key: string, attempt: SourceAttempt): void {
  if (attempt.coords == null && attempt.transient) return;
  store.set(key, { coords: attempt.coords, at: clock() });
}

function sanitizeLogText(text: string): string {
  let out = String(text ?? "");
  const key = String(process.env.AWESOMEAPI_KEY ?? "").trim();
  if (key) out = out.split(key).join("[redacted]");
  out = out.replace(/x-api-key\s*[:=]\s*\S+/gi, "x-api-key=[redacted]");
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

async function requestJson(url: string, timeoutMs: number, headers: Record<string, string>): Promise<HttpResult> {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers,
    });
    const status = httpStatus(res);
    let data: unknown = null;
    try {
      data = await res.json() as unknown;
    } catch {
      data = null;
    }
    return { ok: res.ok, status, data, elapsedMs: Date.now() - started, timeout: false };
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
  }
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
  const http = await requestJson(`${BRASIL_API_CEP_V2}/${cep}`, BRASIL_TIMEOUT_MS, { Accept: "application/json" });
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
  if (!http.ok || serviceError) {
    const transient = http.status >= 500 || serviceError != null;
    logMotoboyGeocode({
      source: "brasilapi",
      cep,
      status: http.status,
      error: serviceError || messageOf(http.data) || (transient ? "http_5xx" : "sem_coordenada"),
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
  const http = await requestJson(`${VIA_CEP}/${cep}/json/`, VIA_CEP_TIMEOUT_MS, { Accept: "application/json" });
  if (http.timeout || http.error || http.status >= 500) {
    logMotoboyGeocode({
      source: "viacep",
      cep,
      status: http.status || undefined,
      timeout: http.timeout,
      error: http.error || (http.status >= 500 ? "http_5xx" : undefined),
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
  const obj = row as { lat?: unknown; lon?: unknown; address?: Record<string, unknown> };
  const coords = finiteCoordinates(obj.lat, obj.lon);
  if (!coords) return null;
  const address = obj.address ?? {};
  const iso = String(address["ISO3166-2-lvl4"] ?? "");
  const stateCode = /^BR-[A-Z]{2}$/.test(iso) ? iso.slice(3) : null;
  const stateName = address.state != null ? String(address.state) : null;
  return { coords, stateCode, stateName };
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

function nominatimQueryUrl(query: string): string {
  const params = new URLSearchParams({
    format: "jsonv2",
    addressdetails: "1",
    limit: "1",
    countrycodes: "br",
    q: query,
  });
  return `${NOMINATIM_SEARCH}?${params.toString()}`;
}

function paceNominatim<T>(task: () => Promise<T>): Promise<T> {
  const run = nominatimTail.then(async () => {
    const waitMs = nominatimNotBefore - Date.now();
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    nominatimNotBefore = Date.now() + NOMINATIM_GAP_MS;
    return task();
  });
  nominatimTail = run.then(() => undefined, () => undefined);
  return run;
}

async function lookupNominatim(
  url: string,
  cep: string,
  consulta: string,
): Promise<{ hit: NominatimHit | null; transient: boolean; elapsedMs: number; status: number }> {
  const cached = nominatimCache.get(url);
  if (cached && clock() - cached.at <= HIT_TTL_MS) {
    return { hit: cached.hit, transient: false, elapsedMs: 0, status: 200 };
  }
  return paceNominatim(async () => {
    const again = nominatimCache.get(url);
    if (again && clock() - again.at <= HIT_TTL_MS) {
      return { hit: again.hit, transient: false, elapsedMs: 0, status: 200 };
    }
    const http = await requestJson(url, NOMINATIM_TIMEOUT_MS, {
      Accept: "application/json",
      "Accept-Language": "pt-BR",
      "User-Agent": NOMINATIM_UA,
    });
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
      return { hit: null, transient: true, elapsedMs: http.elapsedMs, status: http.status };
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
      return { hit: null, transient: false, elapsedMs: http.elapsedMs, status: http.status };
    }
    const hit = parseNominatimHit(http.data);
    nominatimCache.set(url, { hit, at: clock() });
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
    return { hit, transient: false, elapsedMs: http.elapsedMs, status: http.status };
  });
}

function refusalReason(
  uf: string,
  hit: NominatimHit,
  cityCenter: GeoCoordinates | null,
): string | null {
  if (!stateMatchesUf(uf, hit.stateCode, hit.stateName)) return "fora_da_uf";
  if (isBrasilApiSpStub(hit.coords)) return "pino_generico";
  if (!cityCenter) return "sem_centro";
  if (!nominatimPointFitsCity({
    point: hit.coords,
    cityCenter,
    uf,
    stateCode: hit.stateCode,
    stateName: hit.stateName,
  })) return "longe_do_centro";
  return null;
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
  const cityMatchesUf = Boolean(city.hit && stateMatchesUf(uf, city.hit.stateCode, city.hit.stateName));
  const cityAccepted = city.hit && cityMatchesUf && !isBrasilApiSpStub(city.hit.coords) ? city.hit : null;
  if (city.hit && !cityAccepted) {
    const reason = cityMatchesUf ? "pino_generico" : "fora_da_uf";
    logMotoboyGeocode({
      source: "nominatim",
      cep,
      detail: `consulta=cidade recusado=${reason}`,
      status: city.status || undefined,
      elapsedMs: city.elapsedMs,
    });
  }

  let transient = city.transient;
  const tryPlace = async (consulta: "rua" | "bairro", url: string): Promise<GeoCoordinates | null> => {
    const found = await lookupNominatim(url, cep, consulta);
    transient = transient || found.transient;
    if (!found.hit) return null;
    const reason = refusalReason(uf, found.hit, cityAccepted?.coords ?? null);
    if (reason) {
      logMotoboyGeocode({
        source: "nominatim",
        cep,
        detail: `consulta=${consulta} recusado=${reason}`,
        status: found.status || undefined,
        elapsedMs: found.elapsedMs,
      });
      return null;
    }
    logMotoboyGeocode({
      source: "nominatim",
      cep,
      detail: `consulta=${consulta} aceito=${consulta}`,
      status: found.status || 200,
      elapsedMs: found.elapsedMs,
    });
    return found.hit.coords;
  };

  if (logradouro) {
    const street = await tryPlace("rua", nominatimStreetUrl(logradouro, localidade, uf));
    if (street) return { coords: street, transient: false };
  }
  if (bairro) {
    const neighborhood = await tryPlace(
      "bairro",
      nominatimQueryUrl(`${bairro}, ${localidade}, ${uf}, Brasil`),
    );
    if (neighborhood) return { coords: neighborhood, transient: false };
  }
  if (cityAccepted) {
    logMotoboyGeocode({
      source: "nominatim",
      cep,
      detail: "consulta=cidade aceito=centro",
      status: city.status || 200,
      elapsedMs: city.elapsedMs,
    });
    return { coords: cityAccepted.coords, transient };
  }
  return { coords: null, transient };
}

/**
 * Ponto do CEP para cotar Motoboy.
 * AwesomeAPI primeiro (chave opcional), BrasilAPI em seguida.
 * Sem pino: ViaCEP + Nominatim (rua, bairro, centro da cidade).
 */
export async function geocodeMotoboyCep(cepRaw: string): Promise<GeoCoordinates | null> {
  const cep = normalizeCep(cepRaw);
  if (cep.length !== 8) return null;
  const cached = cacheGetFrom(destinationCache, cep);
  if (cached !== undefined) return cached;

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
  const transient = awesome.transient || brasil.transient || fallback.transient;
  remember(destinationCache, cep, {
    coords: fallback.coords,
    transient: fallback.coords ? false : transient,
  });
  return fallback.coords;
}

export async function geocodeOriginCep(cepRaw: string): Promise<GeoCoordinates> {
  const coords = await geocodeCepBrasilApi(cepRaw);
  if (coords) return coords;
  return SE_COORDINATES;
}
