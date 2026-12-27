/** Nome ou código do link: minúsculo, espaços viram hífen, só a-z, 0-9 e hífen. */
export function normalizeSellerLinkSlug(value: string): string {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
}

export type SellerLinkResolution =
  | { ok: true; slug: string; displayName: string; manualCode: string | null }
  | { ok: false; error: "MISSING_NAME" | "INVALID_SLUG" | "INVALID_CODE" | "RESERVED_LINK_NAME" };

/**
 * O nome fica na lista do vendedor.
 * Com código manual, o link de divulgação e o sellerCode da venda usam o código.
 * Sem código, o link continua sendo o nome, como antes.
 */
export function resolveSellerLinkSlug(name: unknown, manualCode: unknown): SellerLinkResolution {
  const displayName = String(name ?? "").trim();
  if (!displayName) return { ok: false, error: "MISSING_NAME" };

  const rawCode = String(manualCode ?? "").trim();
  const fromName = normalizeSellerLinkSlug(displayName);
  if (rawCode) {
    const code = normalizeSellerLinkSlug(rawCode);
    if (!code) return { ok: false, error: "INVALID_CODE" };
    // Página da loja (ex.: /grupos, /checkout) nunca vira link de vendedor novo.
    if (RESERVED_SELLER_LINK_NAMES.has(code)) return { ok: false, error: "RESERVED_LINK_NAME" };
    return {
      ok: true,
      slug: code,
      displayName,
      manualCode: code === fromName ? null : code,
    };
  }

  if (!fromName) return { ok: false, error: "INVALID_SLUG" };
  if (RESERVED_SELLER_LINK_NAMES.has(fromName)) return { ok: false, error: "RESERVED_LINK_NAME" };
  return { ok: true, slug: fromName, displayName, manualCode: null };
}

/** Código só existe quando o link não é o próprio nome. Vendedor antigo, sem nome salvo, não ganha código. */
export function sellerManualCode(slug: string, displayName: string | null | undefined): string | null {
  const name = String(displayName ?? "").trim();
  if (!name) return null;
  const fromName = normalizeSellerLinkSlug(name);
  const cleanSlug = String(slug || "").trim().toLowerCase();
  if (!cleanSlug || cleanSlug === fromName) return null;
  return cleanSlug;
}

/**
 * Rotas da loja na raiz do site. Um vendedor com esse nome no link nunca abriria a loja dele.
 * Mesma lista do front (`RESERVED_ROOT_SEGMENTS`), mais rotas que o front pega antes de `/:seller`.
 */
export const RESERVED_SELLER_LINK_NAMES: ReadonlySet<string> = new Set([
  "admin",
  "login",
  "produto",
  "checkout",
  "ofertas",
  "categoria",
  "pix",
  "success",
  "r",
  "pagamento",
  "payment-link",
  "kyc",
  "suporte",
  "rifas",
  "grupo2",
  "grupos",
  "geupos",
  "minha-conta",
  "motoboy",
  "frete",
  "catalogo",
  "calculadora",
  "redefinir-senha",
  "corrigir-entrega",
  "api",
  "assets",
  "public",
  "static",
  "webhook",
  "webhooks",
]);

export const SELLER_LINK_NAME_MAX = 60;

export type SellerLinkNameCheck =
  | { ok: true; name: string }
  | { ok: false; error: "INVALID_LINK_NAME" | "RESERVED_LINK_NAME" };

/**
 * Nome novo para o fim do link. Tira acento, minúsculo, espaço vira hífen, só a-z, 0-9 e hífen.
 * Hífen repetido vira um, e some das pontas. Precisa de 2 a 60 caracteres e não pode ser rota da loja.
 */
export function checkSellerLinkName(raw: unknown): SellerLinkNameCheck {
  const name = String(raw ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (name.length < 2 || name.length > SELLER_LINK_NAME_MAX) return { ok: false, error: "INVALID_LINK_NAME" };
  if (RESERVED_SELLER_LINK_NAMES.has(name)) return { ok: false, error: "RESERVED_LINK_NAME" };
  return { ok: true, name };
}
