/**
 * Nenhum header do cliente dispensa o limite de POST /api/orders.
 * Origin permitida, ausente ou forjada entra no mesmo balde.
 * Webhook não passa por aqui: isServerToServerPath devolve antes.
 */
export function ordersPostSkipsRateLimit(_input?: {
  origin?: string | null;
  refererOrigin?: string | null;
  isAllowed?: (origin: string) => boolean;
}): boolean {
  return false;
}
