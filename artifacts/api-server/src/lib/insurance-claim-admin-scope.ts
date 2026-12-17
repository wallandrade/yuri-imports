/**
 * Quem do admin pode mexer no seguro (sinistro) de um pedido.
 *
 * - Admin principal (acesso global): qualquer pedido.
 * - Admin secundário com seller (ADMIN_SELLER_SCOPE_MAP): só pedidos do próprio seller.
 *   Pedido de outro seller responde 404, igual às outras rotas de pedido do admin.
 * - Vendedora (papel "vendedora"): nunca. Ela não tem seller na sessão e o sinistro
 *   credita carteira e cria reenvio, que ficam fora do que ela pode fazer.
 */

export type InsuranceClaimAdminScope = {
  role: "admin" | "vendedora";
  hasGlobalAccess: boolean;
  sellerCode: string | null;
};

export type InsuranceClaimAdminDecision =
  | { ok: true }
  | { ok: false; status: 401 | 403 | 404; error: string; message: string };

function normalizeSeller(value: unknown): string | null {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized || null;
}

/**
 * `order` é o pedido já carregado (só precisa do seller), ou null/undefined se não existe.
 */
export function decideInsuranceClaimAdminAccess(
  scope: InsuranceClaimAdminScope | null,
  order: { sellerCode?: string | null } | null | undefined,
): InsuranceClaimAdminDecision {
  if (!scope) {
    return { ok: false, status: 401, error: "UNAUTHORIZED", message: "Sessão inválida." };
  }
  if (scope.role === "vendedora") {
    return { ok: false, status: 403, error: "FORBIDDEN", message: "Sem permissão para esta ação." };
  }
  const scopeSeller = normalizeSeller(scope.sellerCode);
  if (!scope.hasGlobalAccess && !scopeSeller) {
    return { ok: false, status: 403, error: "FORBIDDEN", message: "Usuário sem seller vinculado." };
  }
  if (!order) {
    return { ok: false, status: 404, error: "NOT_FOUND", message: "Pedido nao encontrado." };
  }
  if (!scope.hasGlobalAccess && normalizeSeller(order.sellerCode) !== scopeSeller) {
    return { ok: false, status: 404, error: "NOT_FOUND", message: "Pedido nao encontrado." };
  }
  return { ok: true };
}
