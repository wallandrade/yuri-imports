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
  // Os próprios links de vendedor (Loja e Pgto), já curtos. O servidor escolhe quais.
  { method: "POST", re: /^\/admin\/sellers\/my-links$/ },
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

/**
 * Só com a liberação "produtos": a mesma tela de Produtos do admin principal
 * (ver com custo, cadastrar, editar, ativar, excluir, marcas salvas). Backup e restaurar ficam de fora.
 */
const PRODUCT_MANAGE_GET = [
  /^\/admin\/products$/,
  /^\/admin\/products\/saved-brands$/,
  /^\/admin\/products\/[^/]+\/cost-history$/,
];
const PRODUCT_BACKUP_PATHS = /^\/admin\/products\/(export-backup|restore-backup)$/;
const PRODUCT_MANAGE_WRITES: Array<{ method: string; re: RegExp }> = [
  { method: "POST", re: /^\/admin\/products$/ },
  { method: "POST", re: /^\/admin\/products\/upload-image$/ },
  { method: "PUT", re: /^\/admin\/products\/saved-brands$/ },
  { method: "PATCH", re: /^\/admin\/products\/[^/]+$/ },
  { method: "DELETE", re: /^\/admin\/products\/[^/]+$/ },
];

export type SellerStaffGrants = { canEditOrders?: boolean; canCreateProducts?: boolean };

/** true só no que a vendedora pode chamar. O resto é 403. */
export function sellerStaffMayAccess(method: string, rawPath: string, grants: SellerStaffGrants = {}): boolean {
  const verb = String(method || "").toUpperCase();
  const path = normalizeAdminApiPath(rawPath);
  if (verb === "GET" || verb === "HEAD") {
    if (grants.canCreateProducts === true && !PRODUCT_BACKUP_PATHS.test(path) && PRODUCT_MANAGE_GET.some((re) => re.test(path))) {
      return true;
    }
    return SELLER_STAFF_GET.some((re) => re.test(path));
  }
  if (grants.canEditOrders === true && verb === ORDER_EDIT_WRITE.method && ORDER_EDIT_WRITE.re.test(path)) {
    return true;
  }
  if (
    grants.canCreateProducts === true
    && !PRODUCT_BACKUP_PATHS.test(path)
    && PRODUCT_MANAGE_WRITES.some((rule) => rule.method === verb && rule.re.test(path))
  ) {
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

/** Tela de Produtos (ver, cadastrar, editar, excluir). Sem a liberação: 403. */
export function requireProductCreateGrant(req: Request, res: Response, next: NextFunction): void {
  const session = (req as Request & { adminSession?: OrderEditSession }).adminSession;
  if (!adminMayCreateProducts(session)) {
    res.status(403).json({
      error: "FORBIDDEN",
      message: "Sem permissão para mexer em produtos. Peça ao admin principal para liberar.",
    });
    return;
  }
  next();
}
