/** Fila única do Nominatim: no máximo 1 req/s, 5 esperando e 3 s de espera. */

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
  const enqueuedAt = Date.now();
  const run = tail.then(async () => {
    waiting -= 1;
    const again = cached?.();
    if (again !== undefined) return again;
    const gap = Math.max(0, notBefore - Date.now());
    if (Date.now() - enqueuedAt + gap > NOMINATIM_MAX_WAIT_MS) return NOMINATIM_SKIP;
    if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
    const afterWait = cached?.();
    if (afterWait !== undefined) return afterWait;
    notBefore = Date.now() + GAP_MS;
    return task();
  });
  tail = run.then(() => undefined, () => undefined);
  return run;
}

export function resetNominatimPaceForTests(): void {
  tail = Promise.resolve();
  notBefore = 0;
  waiting = 0;
}
