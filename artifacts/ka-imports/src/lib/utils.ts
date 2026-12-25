import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import {
  RESERVED_ROOT_SEGMENTS,
  SELLER_CODE_SAVED_AT_KEY,
  SELLER_CODE_STORAGE_KEY,
  assignedSellerMatchesLink,
  checkoutPathForSlug,
  chooseCheckoutSeller,
  normalizeSellerSlug,
  persistableSellerSlug,
  readActiveSellerSlug,
  sellerHomePath,
  sellerStatusFromHttp,
  writeSellerSlug,
  type SellerLinkStatus,
  type SellerSlugStore,
} from "./seller-link";

export {
  RESERVED_ROOT_SEGMENTS,
  assignedSellerMatchesLink,
  checkoutPathForSlug,
  normalizeSellerSlug,
  sellerHomePath,
};

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatCurrency(value: number | string | null | undefined): string {
  const amount = Number(value ?? 0);
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(Number.isFinite(amount) ? amount : 0);
}

export const DEFAULT_WHATSAPP = "5535999768759";

export type SavedSellerItem = {
  slug: string;
  displayName?: string;
  manualCode?: string | null;
  /** Nome no fim do link, quando foi trocado. Sem ele, o link é o próprio slug. */
  linkSlug?: string | null;
  whatsapp: string;
  hasCommission?: boolean;
  commissionRate?: number;
};

/** O que vai no fim do link da loja e do link de pagamento. */
export function sellerPublicLinkSlug(seller: { slug: string; linkSlug?: string | null }): string {
  return String(seller.linkSlug || "").trim() || seller.slug;
}

export function sellerListTitle(seller: { slug: string; displayName?: string | null }): string {
  const name = String(seller.displayName || "").trim();
  return name || seller.slug;
}

const _BASE = () => (import.meta.env?.BASE_URL ?? "/").replace(/\/$/, "");
const SELLER_WHATSAPP_KEY = "sellerWhatsapp";
const SELLER_WHATSAPP_SLUG_KEY = "sellerWhatsappSlug";

function normalizeWhatsApp(value: string): string {
  return String(value || "").replace(/\D/g, "");
}

function sellerStores(): SellerSlugStore[] {
  const stores: SellerSlugStore[] = [];
  try {
    if (typeof sessionStorage !== "undefined") stores.push(sessionStorage);
  } catch {
    // ignore
  }
  try {
    if (typeof localStorage !== "undefined") stores.push(localStorage);
  } catch {
    // ignore
  }
  return stores;
}

export function setSellerContext(slug: string, nowMs: number = Date.now()): void {
  const normalized = persistableSellerSlug(slug);
  if (!normalized) return;
  const sameSeller = getActiveSellerCode(nowMs) === normalized;
  writeSellerSlug(sellerStores(), normalized, nowMs);
  if (sameSeller) return;
  try {
    sessionStorage.removeItem(SELLER_WHATSAPP_KEY);
    sessionStorage.removeItem(SELLER_WHATSAPP_SLUG_KEY);
  } catch {
    // ignore storage errors
  }
}

export function clearSellerContext(): void {
  for (const store of sellerStores()) {
    try {
      store.removeItem(SELLER_CODE_STORAGE_KEY);
      store.removeItem(SELLER_CODE_SAVED_AT_KEY);
    } catch {
      // ignore storage errors
    }
  }
  try {
    sessionStorage.removeItem(SELLER_WHATSAPP_KEY);
    sessionStorage.removeItem(SELLER_WHATSAPP_SLUG_KEY);
  } catch {
    // ignore storage errors
  }
}

export function getSellerSlugFromPath(path: string): string {
  const root = String(path || "").split("?")[0].split("/").filter(Boolean)[0] || "";
  const slug = root.toLowerCase();
  if (!slug || RESERVED_ROOT_SEGMENTS.has(slug)) return "";
  return slug;
}

/** `/poly/checkout` → poly; `/checkout` → "". */
export function getSellerSlugFromCheckoutPath(path: string): string {
  const clean = String(path || "").split("?")[0].replace(/\/+$/, "") || "/";
  const match = clean.match(/^\/([^/]+)\/checkout$/);
  if (!match) return "";
  const slug = match[1].toLowerCase();
  if (RESERVED_ROOT_SEGMENTS.has(slug)) return "";
  return slug;
}

export function getActiveSellerCode(nowMs: number = Date.now()): string {
  return readActiveSellerSlug(sellerStores(), nowMs);
}

async function lookupSellerLink(slug: string): Promise<SellerLinkStatus> {
  const normalized = persistableSellerSlug(slug);
  if (!normalized) return "missing";
  try {
    const res = await fetch(`${_BASE()}/api/sellers/${encodeURIComponent(normalized)}`);
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return sellerStatusFromHttp(res.status, body);
  } catch {
    return "unknown";
  }
}

/**
 * Slug da URL, se o vendedor existir e estiver ativo.
 * Sem slug na URL, o salvo. Sem os dois, vazio: o checkout gira o rodízio.
 * Inativo ou inexistente não fica salvo. Falha de rede não gira.
 */
export async function resolveCheckoutSellerCode(urlSlug: string): Promise<string> {
  const url = persistableSellerSlug(urlSlug);
  const stored = getActiveSellerCode();

  let urlStatus: SellerLinkStatus | null = null;
  if (url) urlStatus = await lookupSellerLink(url);

  const urlKeeps =
    Boolean(url) && (urlStatus === "active" || (urlStatus === "unknown" && (!stored || stored === url)));

  let storedStatus: SellerLinkStatus | null = null;
  if (!urlKeeps && stored) {
    storedStatus = stored === url && urlStatus ? urlStatus : await lookupSellerLink(stored);
  }

  const choice = chooseCheckoutSeller({
    urlSlug: url,
    storedSlug: stored,
    urlStatus,
    storedStatus,
  });

  if (choice.clearStored) clearSellerContext();
  else if (choice.adoptUrl && choice.sellerCode) setSellerContext(choice.sellerCode);
  return choice.sellerCode;
}

/**
 * Fetches the seller's WhatsApp from the API and stores it in sessionStorage.
 * Call this on any page that needs seller-aware WhatsApp (even if sessionStorage
 * already has a stale entry from a different seller).
 */
export async function fetchAndCacheSellerWhatsApp(slug: string): Promise<void> {
  const normalizedSlug = normalizeSellerSlug(slug);
  if (!normalizedSlug) return;
  try {
    const res = await fetch(`${_BASE()}/api/sellers/${encodeURIComponent(normalizedSlug)}`);
    if (!res.ok) return;
    const data = (await res.json()) as { whatsapp?: string };
    const whatsapp = normalizeWhatsApp(data?.whatsapp ?? "");
    if (!whatsapp) return;

    const activeSeller = getActiveSellerCode();
    // Ignore late responses from an old seller route.
    if (activeSeller && activeSeller !== normalizedSlug) return;

    if (whatsapp) {
      sessionStorage.setItem(SELLER_WHATSAPP_KEY, whatsapp);
      sessionStorage.setItem(SELLER_WHATSAPP_SLUG_KEY, normalizedSlug);
    }
  } catch {
    // ignore — fall back to default
  }
}

/**
 * Link com texto. `wa.me` troca emoji de 4 bytes por '?' no redirecionamento.
 * `api.whatsapp.com/send` entrega o texto inteiro.
 */
export function whatsAppSendUrl(phone: string, text: string): string {
  return `https://api.whatsapp.com/send?phone=${phone}&text=${encodeURIComponent(text)}`;
}

/**
 * Returns a WhatsApp link for the given message.
 * Always computed at call time (never cached in JSX) so the correct seller
 * number is used even if session data was populated after first render.
 */
export function makeWhatsAppLink(text: string): string {
  const number = getActiveWhatsApp();
  return whatsAppSendUrl(number, text);
}

/**
 * Returns the WhatsApp number to use for support/contact.
 * If a seller is active in session/localStorage, returns their number.
 * Falls back to the store's default number.
 */
export function getActiveWhatsApp(): string {
  try {
    const sellerCode = getActiveSellerCode();
    const apiWhatsApp = normalizeWhatsApp(sessionStorage.getItem(SELLER_WHATSAPP_KEY) || "");
    const apiSellerSlug = normalizeSellerSlug(sessionStorage.getItem(SELLER_WHATSAPP_SLUG_KEY) || "");

    // Strict binding: only use cached WhatsApp if it belongs to active seller context.
    if (sellerCode && apiWhatsApp && apiSellerSlug === sellerCode) {
      return apiWhatsApp;
    }

    // No strict seller-bound number available.
    if (sellerCode) return DEFAULT_WHATSAPP;

    // Sem link: o WhatsApp da venda desta aba (rodízio) não grava sellerCode.
    if (apiWhatsApp && apiSellerSlug) return apiWhatsApp;
  } catch {
    // ignore
  }
  return DEFAULT_WHATSAPP;
}

/** @deprecated use makeWhatsAppLink instead */
export function createWhatsAppLink(text: string): string {
  return makeWhatsAppLink(text);
}

/** @deprecated use DEFAULT_WHATSAPP */
export const WHATSAPP_NUMBER = DEFAULT_WHATSAPP;

const TZ = "America/Sao_Paulo";

/** Formats a date string as dd/mm/yyyy, HH:MM in Brazil/São Paulo timezone */
export function formatDateBR(date: string | Date): string {
  return new Date(date).toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit",
    timeZone: TZ,
  });
}

/** Formats a date string as dd/mm/yyyy in Brazil/São Paulo timezone */
export function formatDateOnlyBR(date: string | Date | null | undefined): string {
  if (!date) return "";
  return new Date(date).toLocaleDateString("pt-BR", { timeZone: TZ });
}

/** Formats a time string as HH:MM:SS in Brazil/São Paulo timezone */
export function formatTimeBR(date: string | Date): string {
  return new Date(date).toLocaleTimeString("pt-BR", { timeZone: TZ });
}
