/** Rotas que a vitrine usa para listar produtos e preços. Checkout pede ids. */
export function parseCatalogIds(raw: unknown): string[] {
  const text = Array.isArray(raw) ? raw.join(",") : String(raw ?? "");
  const ids = text.split(",").map((item) => item.trim()).filter(Boolean);
  const unique: string[] = [];
  for (const id of ids) {
    if (id.length > 64) continue;
    if (!unique.includes(id)) unique.push(id);
    if (unique.length >= 40) break;
  }
  return unique;
}

export function isFullCatalogRequest(
  method: string,
  path: string,
  query: { ids?: unknown; productId?: unknown; productIds?: unknown } = {},
): boolean {
  const clean = String(path || "").split("?")[0].replace(/\/+$/, "") || "/";
  const verb = String(method || "").toUpperCase();
  if (verb === "GET" && (clean === "/api/products" || clean === "/products")) {
    return parseCatalogIds(query.ids).length === 0;
  }
  if (verb === "GET" && (clean === "/api/order-bumps" || clean === "/order-bumps")) {
    return parseCatalogIds(query.productId).length === 0 && parseCatalogIds(query.productIds).length === 0;
  }
  if (verb === "GET" && (clean === "/api/social-proof/feed" || clean === "/social-proof/feed")) return true;
  if (verb === "POST" && (clean === "/api/flash-offers/draw" || clean === "/flash-offers/draw")) return true;
  return false;
}

/** Pagamento, PIX, KYC, motoboy e admin não passam por esse filtro. */
export const PAYMENT_FLOW_API_PATHS = [
  "/api/orders",
  "/api/checkout/pix",
  "/api/checkout/draft",
  "/api/custom-charges",
  "/api/custom-charges/status/tx-1",
  "/api/kyc/pedido-1",
  "/api/webhook/pix",
  "/api/webhook/pix/order/token/pedido-1",
  "/api/admin/products",
  "/api/admin/orders",
  "/api/motoboy-slots/available",
  "/api/motoboy-portal/catalog",
  "/api/shipping-options",
  "/api/shipping/delivery-estimate",
  "/api/shipping-queue/preview",
  "/api/settings",
  "/api/coupons/validate",
] as const;

export function visitorMaySeeFullCatalog(input: {
  policyLocked: boolean;
  siteCookieValid: boolean;
  adminSession: boolean;
}): boolean {
  if (!input.policyLocked) return true;
  return input.siteCookieValid || input.adminSession;
}
