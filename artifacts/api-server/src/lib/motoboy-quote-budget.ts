import { geocodeMotoboyCep, geocodeOriginCep } from "./motoboy-geocode";
import { resolveMotoboyDistanceKm } from "./motoboy-route";
import { timeoutSignal } from "./abort-signals";

/** Origem, destino e rota cabem antes dos 15 s do checkout. */
export const MOTOBOY_COVERAGE_BUDGET_MS = 12_000;

export async function resolveMotoboyCoverageKm(input: {
  cep: string;
  originCep: string;
  budgetMs?: number;
}): Promise<{ km: number | null; timedOut: boolean }> {
  const budget = timeoutSignal(input.budgetMs ?? MOTOBOY_COVERAGE_BUDGET_MS);
  const dest = await geocodeMotoboyCep(input.cep, budget);
  if (budget.aborted) return { km: null, timedOut: true };
  if (!dest) return { km: null, timedOut: false };
  const origin = await geocodeOriginCep(input.originCep, budget);
  if (budget.aborted) return { km: null, timedOut: true };
  if (!origin) return { km: null, timedOut: false };
  const km = await resolveMotoboyDistanceKm(origin, dest, budget);
  if (budget.aborted) return { km: null, timedOut: true };
  return { km, timedOut: false };
}
