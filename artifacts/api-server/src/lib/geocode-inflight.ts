/** Teto de consultas externas de geolocalização ao mesmo tempo, no processo. */

export const GEOCODE_INFLIGHT_MAX = 5;

let inflight = 0;

export async function runGeocodeExternal<T>(task: () => Promise<T>): Promise<T | "busy"> {
  if (inflight >= GEOCODE_INFLIGHT_MAX) return "busy";
  inflight += 1;
  try {
    return await task();
  } finally {
    inflight -= 1;
  }
}

export function resetGeocodeInflightForTests(): void {
  inflight = 0;
}
