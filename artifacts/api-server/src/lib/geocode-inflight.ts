/**
 * AwesomeAPI e BrasilAPI aguentam um pico de cotações.
 * 200 CEPs novos pedem Awesome e Brasil ao mesmo tempo: o teto cabe os 400 fetches.
 * A mesma URL em andamento é uma consulta só.
 * O teto apertado fica só no ViaCEP e no Nominatim.
 * O rastreio (geo-distance) não entra aqui.
 * "Ocupado" só pula aquela fonte: não é falha gravada.
 */

export const CEP_FETCH_MAX = 500;
export const FALLBACK_FETCH_MAX = 5;

let cepInflight = 0;
let fallbackInflight = 0;
const cepInflightByKey = new Map<string, Promise<unknown>>();
const fallbackInflightByKey = new Map<string, Promise<unknown>>();

function runLimited<T>(
  current: () => number,
  set: (value: number) => void,
  max: number,
  inflightByKey: Map<string, Promise<unknown>>,
  task: () => Promise<T>,
  key?: string,
): Promise<T | "busy"> {
  if (key) {
    const existing = inflightByKey.get(key);
    if (existing) return existing as Promise<T | "busy">;
  }
  if (current() >= max) return Promise.resolve("busy");
  set(current() + 1);
  const run = task().finally(() => {
    set(current() - 1);
    if (key && inflightByKey.get(key) === run) inflightByKey.delete(key);
  });
  if (key) inflightByKey.set(key, run);
  return run;
}

export function runCepFetch<T>(task: () => Promise<T>, key?: string): Promise<T | "busy"> {
  return runLimited(() => cepInflight, (value) => { cepInflight = value; }, CEP_FETCH_MAX, cepInflightByKey, task, key);
}

export function runFallbackFetch<T>(task: () => Promise<T>, key?: string): Promise<T | "busy"> {
  return runLimited(
    () => fallbackInflight,
    (value) => { fallbackInflight = value; },
    FALLBACK_FETCH_MAX,
    fallbackInflightByKey,
    task,
    key,
  );
}

export function releaseCepFetch(key: string): void {
  cepInflightByKey.delete(key);
}

export function releaseFallbackFetch(key: string): void {
  fallbackInflightByKey.delete(key);
}

export function resetGeocodeInflightForTests(): void {
  cepInflight = 0;
  fallbackInflight = 0;
  cepInflightByKey.clear();
  fallbackInflightByKey.clear();
}
