/**
 * POST /api/orders com Origin/Referer permitido continua sem o limite
 * (loja antiga, sem token de checkout). Sem os dois headers, entra no limite.
 * Webhook não passa por aqui: isServerToServerPath devolve antes.
 */
export function ordersPostSkipsRateLimit(input: {
  origin?: string | null;
  refererOrigin?: string | null;
  isAllowed: (origin: string) => boolean;
}): boolean {
  const origin = String(input.origin || "").trim();
  const referer = String(input.refererOrigin || "").trim();
  if (!origin && !referer) return false;
  if (origin && !input.isAllowed(origin)) return false;
  if (referer && !input.isAllowed(referer)) return false;
  return true;
}
