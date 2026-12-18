import crypto from "crypto";
import { acceptedCheckoutTokenSecret } from "./checkout-token-secret";

export const CATALOG_GRANT_TTL_MS = 10 * 60 * 1000;

type CatalogGrantPayload = {
  ids: string[];
  exp: number;
};

function toBase64Url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string): Buffer {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, "base64");
}

/** Token curto, assinado com CHECKOUT_TOKEN_SECRET, que só vale para os ids pedidos. */
export function signCatalogGrant(ids: string[], now: number, secret: string, ttlMs = CATALOG_GRANT_TTL_MS): string {
  const payload: CatalogGrantPayload = {
    ids: [...new Set(ids)].sort(),
    exp: now + ttlMs,
  };
  const body = toBase64Url(JSON.stringify(payload));
  const signature = toBase64Url(crypto.createHmac("sha256", secret).update(body).digest());
  return `${body}.${signature}`;
}

export function catalogGrantAllows(token: string, requestedIds: string[], secret: string, now: number): boolean {
  const raw = String(token || "");
  const dot = raw.lastIndexOf(".");
  if (dot <= 0 || requestedIds.length === 0) return false;
  const body = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  const expected = toBase64Url(crypto.createHmac("sha256", secret).update(body).digest());
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length === 0 || left.length !== right.length || !crypto.timingSafeEqual(left, right)) return false;
  let payload: CatalogGrantPayload;
  try {
    payload = JSON.parse(fromBase64Url(body).toString("utf8")) as CatalogGrantPayload;
  } catch {
    return false;
  }
  if (!Number.isFinite(payload.exp) || payload.exp <= now || !Array.isArray(payload.ids)) return false;
  const allowed = new Set(payload.ids);
  return requestedIds.every((id) => allowed.has(id));
}

export function catalogGrantSecretFromEnv(env: Record<string, string | undefined> = process.env): string | null {
  return acceptedCheckoutTokenSecret(env.CHECKOUT_TOKEN_SECRET);
}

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
  if (verb === "GET" && (clean === "/api/catalogo" || clean === "/catalogo" || clean === "/api/catalogo/pdf" || clean === "/catalogo/pdf")) {
    return true;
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

export function adminSessionStillOpen(expiresAt: Date | string | null | undefined, now = Date.now()): boolean {
  if (!expiresAt) return false;
  const time = new Date(expiresAt).getTime();
  return Number.isFinite(time) && time > now;
}

export function visitorMaySeeFullCatalog(input: {
  policyLocked: boolean;
  siteCookieValid: boolean;
  adminSession: boolean;
}): boolean {
  if (!input.policyLocked) return true;
  return input.siteCookieValid || input.adminSession;
}
