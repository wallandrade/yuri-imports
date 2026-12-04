/** Fila única do Nominatim: no máximo 1 req/s, 5 esperando e 3 s desde a entrada. */

const GAP_MS = 1000;
export const NOMINATIM_MAX_WAITING = 5;
export const NOMINATIM_MAX_WAIT_MS = 3000;

export const NOMINATIM_SKIP = Symbol("nominatim-skip");
export type NominatimSkip = typeof NOMINATIM_SKIP;

let tail: Promise<void> = Promise.resolve();
let notBefore = 0;
let waiting = 0;

export function paceNominatim<T>(
  task: () => Promise<T>,
  cached?: () => T | undefined,
): Promise<T | NominatimSkip> {
  const hit = cached?.();
  if (hit !== undefined) return Promise.resolve(hit);
  if (waiting >= NOMINATIM_MAX_WAITING) return Promise.resolve(NOMINATIM_SKIP);
  waiting += 1;

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gate = new Promise<NominatimSkip>((resolve) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      waiting -= 1;
      resolve(NOMINATIM_SKIP);
    }, NOMINATIM_MAX_WAIT_MS);
  });

  const previous = tail;
  let releaseNext: () => void = () => {};
  tail = new Promise<void>((resolve) => {
    releaseNext = resolve;
  });

  const work = previous.then(async () => {
    if (settled) return NOMINATIM_SKIP;
    if (timer) clearTimeout(timer);
    waiting -= 1;
    const again = cached?.();
    if (again !== undefined) return again;
    const gap = Math.max(0, notBefore - Date.now());
    if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
    if (settled) return NOMINATIM_SKIP;
    const afterWait = cached?.();
    if (afterWait !== undefined) return afterWait;
    notBefore = Date.now() + GAP_MS;
    return task();
  }).finally(() => {
    releaseNext();
  });

  return Promise.race([work, gate]);
}

export function resetNominatimPaceForTests(): void {
  tail = Promise.resolve();
  notBefore = 0;
  waiting = 0;
}
