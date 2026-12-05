/** Limite por IP do GET público de cobertura Motoboy. Não exige token de checkout. */

export const MOTOBOY_COVERAGE_LOOKUP_PATH = "/api/motoboy-coverage/lookup";

export const MOTOBOY_LOOKUP_RATE_MESSAGE = "Muitas consultas de entrega. Tente novamente em alguns minutos.";

export function motoboyCoverageLookupRateRule(env: NodeJS.ProcessEnv = process.env): {
  windowMs: number;
  max: number;
} {
  const windowMs = Number(env.RL_PUBLIC_MOTOBOY_LOOKUP_WINDOW_MS || 10 * 60 * 1000);
  const max = Number(env.RL_PUBLIC_MOTOBOY_LOOKUP_MAX || 40);
  return {
    windowMs: Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 10 * 60 * 1000,
    max: Number.isFinite(max) && max >= 30 && max <= 60 ? max : 40,
  };
}
