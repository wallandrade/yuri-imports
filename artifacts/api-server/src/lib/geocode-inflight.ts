/**
 * AwesomeAPI e BrasilAPI aguentam muitas cotações juntas.
 * O teto apertado fica só no ViaCEP e no Nominatim.
 * O rastreio (geo-distance) não entra aqui.
 * "Ocupado" só pula aquela fonte: não é falha gravada.
 */

export const CEP_FETCH_MAX = 60;
export const FALLBACK_FETCH_MAX = 5;

let cepInflight = 0;
let fallbackInflight = 0;

async function runLimited<T>(
  current: () => number,
  set: (value: number) => void,
  max: number,
  task: () => Promise<T>,
): Promise<T | "busy"> {
  if (current() >= max) return "busy";
  set(current() + 1);
  try {
    return await task();
  } finally {
    set(current() - 1);
  }
}

export function runCepFetch<T>(task: () => Promise<T>): Promise<T | "busy"> {
  return runLimited(() => cepInflight, (value) => { cepInflight = value; }, CEP_FETCH_MAX, task);
}

export function runFallbackFetch<T>(task: () => Promise<T>): Promise<T | "busy"> {
  return runLimited(() => fallbackInflight, (value) => { fallbackInflight = value; }, FALLBACK_FETCH_MAX, task);
}

export function resetGeocodeInflightForTests(): void {
  cepInflight = 0;
  fallbackInflight = 0;
}
