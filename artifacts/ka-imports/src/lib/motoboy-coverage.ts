export type MotoboyCoverageMatch = {
  source: "neighborhood" | "distance" | "cep_range";
  id: string;
  price: number;
  label: string;
  notes: string | null;
  km: number | null;
};

export type MotoboyCoverageResult = {
  match: MotoboyCoverageMatch | null;
  consult: boolean;
};

export type MotoboyShippingOption = {
  id: string;
  name: string;
  description: string | null;
  price: number;
  sortOrder: number;
  isActive: boolean;
};

export function coverageToShippingOption(
  match: MotoboyCoverageMatch,
  neighborhoodFallback: string,
): MotoboyShippingOption {
  return {
    id: `motoboy_${match.id}`,
    name: "Motoboy",
    description: match.notes ?? `Entrega em ${neighborhoodFallback || match.label}`,
    price: match.price,
    sortOrder: 999,
    isActive: true,
  };
}

export const MOTOBOY_COVERAGE_TIMEOUT_MS = 15_000;

const NO_MOTOBOY: MotoboyCoverageResult = { match: null, consult: false };

function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  if (signals.length === 1) return signals[0];
  const anyFn = (AbortSignal as { any?: (items: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === "function") return anyFn.call(AbortSignal, signals);
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  for (const signal of signals) {
    if (signal.aborted) {
      abort();
      break;
    }
    signal.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

export async function fetchMotoboyCoverage(
  base: string,
  input: { cep: string; bairro?: string; cidade?: string; signal?: AbortSignal },
): Promise<MotoboyCoverageResult> {
  const timeout = AbortSignal.timeout(MOTOBOY_COVERAGE_TIMEOUT_MS);
  const signal = input.signal ? combineAbortSignals([input.signal, timeout]) : timeout;
  const params = new URLSearchParams();
  params.set("cep", input.cep);
  if (input.bairro) params.set("bairro", input.bairro);
  if (input.cidade) params.set("cidade", input.cidade);
  try {
    const res = await fetch(`${base}/api/motoboy-coverage/lookup?${params.toString()}`, { signal });
    if (!res.ok) return NO_MOTOBOY;
    const data = await res.json() as MotoboyCoverageResult;
    return {
      match: data.match ?? null,
      consult: Boolean(data.consult),
    };
  } catch {
    return NO_MOTOBOY;
  }
}
