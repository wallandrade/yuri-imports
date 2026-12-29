import type { NextFunction, Request, Response } from "express";

/** Papel da vendedora. Não é filial e não é o admin principal. */
export const SELLER_STAFF_ROLE = "vendedora";

export type AdminRoleName = "admin" | "vendedora";

type SessionLike = { role?: string };

/**
 * Leituras de venda e a pré-confirmação. Qualquer outra rota de admin fica de fora.
 * A confirmação real (status pago) não entra aqui.
 */
const SELLER_STAFF_GET = [
  /^\/admin\/verify$/,
  /^\/admin\/orders$/,
  /^\/admin\/orders\/[^/]+\/activity$/,
  /^\/admin\/orders\/[^/]+\/payment-preconfirm\/proof$/,
  /^\/admin\/financial-summary$/,
];

const SELLER_STAFF_WRITES: Array<{ method: string; re: RegExp }> = [
  { method: "POST", re: /^\/admin\/orders\/[^/]+\/payment-preconfirm$/ },
];

export function normalizeAdminApiPath(raw: string): string {
  const withoutQuery = String(raw || "").split("?")[0].split("#")[0];
  const stripped = withoutQuery.startsWith("/api/") ? withoutQuery.slice(4) : withoutQuery;
  if (stripped.length > 1 && stripped.endsWith("/")) return stripped.slice(0, -1);
  return stripped || "/";
}

export function isSellerStaffRole(role: unknown): boolean {
  return String(role || "").trim().toLowerCase() === SELLER_STAFF_ROLE;
}

/** Só com a liberação "editar pedido" dada pelo admin principal. */
const ORDER_EDIT_WRITE = { method: "PATCH", re: /^\/admin\/orders\/[^/]+\/edit$/ };

/** Só com a liberação "cadastrar produto": criar produto novo e subir a foto dele. Editar ou excluir, não. */
const PRODUCT_CREATE_WRITES: Array<{ method: string; re: RegExp }> = [
  { method: "POST", re: /^\/admin\/products$/ },
  { method: "POST", re: /^\/admin\/products\/upload-image$/ },
];

export type SellerStaffGrants = { canEditOrders?: boolean; canCreateProducts?: boolean };

/** true só no que a vendedora pode chamar. O resto é 403. */
export function sellerStaffMayAccess(method: string, rawPath: string, grants: SellerStaffGrants = {}): boolean {
  const verb = String(method || "").toUpperCase();
  const path = normalizeAdminApiPath(rawPath);
  if (verb === "GET" || verb === "HEAD") {
    return SELLER_STAFF_GET.some((re) => re.test(path));
  }
  if (grants.canEditOrders === true && verb === ORDER_EDIT_WRITE.method && ORDER_EDIT_WRITE.re.test(path)) {
    return true;
  }
  if (grants.canCreateProducts === true && PRODUCT_CREATE_WRITES.some((rule) => rule.method === verb && rule.re.test(path))) {
    return true;
  }
  return SELLER_STAFF_WRITES.some((rule) => rule.method === verb && rule.re.test(path));
}

function grantFlag(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

/** Linha de admin_user_permissions. Só 1/true liga; linha ausente, null ou 0 fica bloqueado. */
export function adminGrantsFromRow(
  row: { can_edit_orders?: unknown; can_create_products?: unknown } | undefined | null,
): { canEditOrders: boolean; canCreateProducts: boolean } {
  if (!row) return { canEditOrders: false, canCreateProducts: false };
  return { canEditOrders: grantFlag(row.can_edit_orders), canCreateProducts: grantFlag(row.can_create_products) };
}

type OrderEditSession = { isPrimary?: unknown; canEditOrders?: unknown; canCreateProducts?: unknown };

/** Admin principal sempre edita. Os outros (limitado e vendedora) só com a liberação. */
export function adminMayEditOrders(session: OrderEditSession | null | undefined): boolean {
  if (!session) return false;
  if (session.isPrimary === true || session.isPrimary === 1) return true;
  return session.canEditOrders === true;
}

/** Rota de editar pedido. Sem a liberação: 403, com a vendedora e com o admin limitado. */
export function requireOrderEditGrant(req: Request, res: Response, next: NextFunction): void {
  const session = (req as Request & { adminSession?: OrderEditSession }).adminSession;
  if (!adminMayEditOrders(session)) {
    res.status(403).json({
      error: "FORBIDDEN",
      message: "Sem permissão para editar pedido. Peça ao admin principal para liberar.",
    });
    return;
  }
  next();
}

export function requestAdminRole(req: Request): string {
  const session = (req as Request & { adminSession?: SessionLike }).adminSession;
  return String(session?.role || "");
}

/**
 * Bloqueio explícito nas rotas de preço, desconto, estoque, produto, cupom,
 * configuração, usuário e envio. Não consulta a allowlist: a vendedora sempre toma 403.
 */
export function forbidSellerStaff(req: Request, res: Response, next: NextFunction): void {
  if (isSellerStaffRole(requestAdminRole(req))) {
    res.status(403).json({
      error: "FORBIDDEN",
      message: "Sem permissão para esta ação.",
    });
    return;
  }
  next();
}

/** Admin principal sempre cadastra. Os outros só com a liberação. */
export function adminMayCreateProducts(session: OrderEditSession | null | undefined): boolean {
  if (!session) return false;
  if (session.isPrimary === true || session.isPrimary === 1) return true;
  return session.canCreateProducts === true;
}

/** Cadastrar produto (e subir a foto). Sem a liberação: 403. */
export function requireProductCreateGrant(req: Request, res: Response, next: NextFunction): void {
  const session = (req as Request & { adminSession?: OrderEditSession }).adminSession;
  if (!adminMayCreateProducts(session)) {
    res.status(403).json({
      error: "FORBIDDEN",
      message: "Sem permissão para cadastrar produto. Peça ao admin principal para liberar.",
    });
    return;
  }
  next();
}

export type LimitedProductCreateInput = {
  name?: unknown; description?: unknown; category?: unknown; brand?: unknown; unit?: unknown;
  price?: unknown; image?: unknown; variantGroups?: unknown;
};

/**
 * Produto cadastrado por quem não é o admin principal: só os dados de cadastro passam.
 * Entra oculto da loja, sem custo, sem promoção, sem desconto por quantidade e sem destaque.
 * O admin principal confere, completa e ativa em Produtos.
 */
export function limitedProductCreateFields(body: LimitedProductCreateInput | null | undefined) {
  const input = body || {};
  const text = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : undefined);
  const price = typeof input.price === "number" || typeof input.price === "string" ? Number(input.price) : Number.NaN;
  return {
    name: text(input.name, 255),
    description: text(input.description, 5000),
    category: text(input.category, 255),
    brand: text(input.brand, 255) ?? null,
    unit: text(input.unit, 50) || "unidade",
    price: Number.isFinite(price) ? Math.round(price * 100) / 100 : Number.NaN,
    image: typeof input.image === "string" ? input.image : null,
    variantGroups: Array.isArray(input.variantGroups) ? input.variantGroups : null,
    costPrice: 0,
    promoPrice: null,
    promoEndsAt: null,
    promoUntilStock: false,
    bulkDiscountEnabled: false,
    bulkDiscountTiers: null,
    isActive: false,
    isSoldOut: false,
    isLaunch: false,
    showStockQuantity: false,
    showPageStock: false,
    sortOrder: 0,
  };
}
