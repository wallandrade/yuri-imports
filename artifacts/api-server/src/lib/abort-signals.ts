/** Junta sinais de abort sem AbortSignal.any, que o Safari só tem a partir da 17.4. */

export function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  const list = signals.filter(Boolean);
  if (list.length === 0) return new AbortController().signal;
  if (list.length === 1) return list[0];
  const anyFn = (AbortSignal as { any?: (items: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === "function") return anyFn.call(AbortSignal, list);
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  for (const signal of list) {
    if (signal.aborted) {
      abort();
      break;
    }
    signal.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

export function timeoutSignal(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
}
