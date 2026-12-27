/**
 * Vendedor do link `/{slug}`.
 * O rodízio da home só vale quando não há slug na URL nem vendedor salvo e válido.
 * O salvo vale 30 dias e só troca quando a pessoa abre outro link de vendedor válido.
 */

export const SELLER_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const SELLER_CODE_STORAGE_KEY = "sellerCode";
export const SELLER_CODE_SAVED_AT_KEY = "sellerCodeSavedAt";

/** Trechos da raiz que são rotas do app, não slug de vendedor. */
export const RESERVED_ROOT_SEGMENTS = new Set([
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
]);

export type SellerLinkStatus = "active" | "inactive" | "missing" | "unknown";

export type CheckoutSellerChoice = {
  sellerCode: string;
  /** Grava o slug da URL no lugar do salvo. Só quando o link foi confirmado, ou quando não havia outro salvo. */
  adoptUrl: boolean;
  /** Apaga o salvo: inativo ou inexistente. */
  clearStored: boolean;
};

export type SellerSlugStore = {
  getItem(_key: string): string | null;
  setItem(_key: string, _value: string): void;
  removeItem(_key: string): void;
};

/** Minúsculas, sem barra e sem espaço nas pontas. `Yuri/checkout` vira `yuri`. */
export function normalizeSellerSlug(value: string): string {
  const trimmed = String(value ?? "").trim().toLowerCase().replace(/^\/+|\/+$/g, "");
  const first = trimmed.split("/").filter(Boolean)[0] ?? "";
  return first.replace(/\//g, "");
}

export function persistableSellerSlug(value: string): string {
  const slug = normalizeSellerSlug(value);
  if (!slug || RESERVED_ROOT_SEGMENTS.has(slug)) return "";
  return slug;
}

export function sellerHomePath(slug: string): string {
  const normalized = persistableSellerSlug(slug);
  return normalized ? `/${encodeURIComponent(normalized)}` : "/";
}

export function checkoutPathForSlug(slug: string): string {
  const normalized = persistableSellerSlug(slug);
  return normalized ? `/${encodeURIComponent(normalized)}/checkout` : "/checkout";
}

export function sellerStatusFromHttp(status: number, body: unknown): SellerLinkStatus {
  if (status === 404) return "missing";
  if (status < 200 || status >= 300) return "unknown";
  if (!body || typeof body !== "object") return "unknown";
  const row = body as { slug?: unknown; isActive?: unknown; active?: unknown };
  if (row.isActive === false || row.active === false) return "inactive";
  if (!persistableSellerSlug(String(row.slug ?? ""))) return "missing";
  return "active";
}

/**
 * URL válida ganha e substitui o salvo.
 * URL inexistente ou inativa não substitui: usa o salvo, se ele ainda existir.
 * Salvo inexistente ou inativo cai no rodízio.
 * Falha de rede (`unknown`) não apaga e não gira.
 */
export function chooseCheckoutSeller(input: {
  urlSlug: string;
  storedSlug: string;
  urlStatus: SellerLinkStatus | null;
  storedStatus: SellerLinkStatus | null;
}): CheckoutSellerChoice {
  const url = persistableSellerSlug(input.urlSlug);
  const stored = persistableSellerSlug(input.storedSlug);
  const none: CheckoutSellerChoice = { sellerCode: "", adoptUrl: false, clearStored: false };

  if (url && input.urlStatus === "active") {
    return { sellerCode: url, adoptUrl: true, clearStored: false };
  }

  if (url && input.urlStatus === "unknown" && (!stored || stored === url)) {
    return { sellerCode: url, adoptUrl: true, clearStored: false };
  }

  if (stored && (input.storedStatus === "active" || input.storedStatus === "unknown")) {
    return { sellerCode: stored, adoptUrl: false, clearStored: false };
  }

  if (stored && (input.storedStatus === "inactive" || input.storedStatus === "missing")) {
    return { sellerCode: "", adoptUrl: false, clearStored: true };
  }

  return none;
}

function clearSellerSlug(store: SellerSlugStore): void {
  store.removeItem(SELLER_CODE_STORAGE_KEY);
  store.removeItem(SELLER_CODE_SAVED_AT_KEY);
}

/** Lê um store. Sem data gravada, começa os 30 dias agora. Vencido, apaga e devolve vazio. */
export function readSellerSlugFromStore(
  store: SellerSlugStore,
  nowMs: number,
  ttlMs: number = SELLER_LINK_TTL_MS,
): string {
  let slug: string;
  try {
    slug = persistableSellerSlug(store.getItem(SELLER_CODE_STORAGE_KEY) || "");
  } catch {
    return "";
  }
  if (!slug) return "";

  let rawAt: string;
  try {
    rawAt = String(store.getItem(SELLER_CODE_SAVED_AT_KEY) || "");
  } catch {
    rawAt = "";
  }

  const savedAt = Number(rawAt);
  if (!rawAt || !Number.isFinite(savedAt) || savedAt <= 0) {
    try {
      store.setItem(SELLER_CODE_SAVED_AT_KEY, String(nowMs));
    } catch {
      // O slug antigo continua valendo nesta leitura.
    }
    return slug;
  }

  if (nowMs - savedAt > ttlMs) {
    try {
      clearSellerSlug(store);
      store.removeItem("sellerWhatsapp");
      store.removeItem("sellerWhatsappSlug");
    } catch {
      // ignore
    }
    return "";
  }

  return slug;
}

/** sessionStorage primeiro, depois localStorage. O primeiro ainda válido ganha. */
export function readActiveSellerSlug(stores: SellerSlugStore[], nowMs: number): string {
  for (const store of stores) {
    const slug = readSellerSlugFromStore(store, nowMs);
    if (slug) return slug;
  }
  return "";
}

export function writeSellerSlug(stores: SellerSlugStore[], slug: string, nowMs: number): string {
  const normalized = persistableSellerSlug(slug);
  if (!normalized) return "";
  for (const store of stores) {
    try {
      store.setItem(SELLER_CODE_STORAGE_KEY, normalized);
      store.setItem(SELLER_CODE_SAVED_AT_KEY, String(nowMs));
    } catch {
      // ignore
    }
  }
  return normalized;
}

/**
 * A API devolve o vendedor da venda, inclusive o do rodízio.
 * Isso só renova o link se já era o slug salvo. Um sorteio não vira link de 30 dias.
 */
export function assignedSellerMatchesLink(activeSlug: string, assignedSlug: string): boolean {
  const active = persistableSellerSlug(activeSlug);
  const assigned = persistableSellerSlug(assignedSlug);
  return Boolean(active) && active === assigned;
}

export function isSellerLinkExpired(savedAtMs: number, nowMs: number, ttlMs: number = SELLER_LINK_TTL_MS): boolean {
  if (!Number.isFinite(savedAtMs) || savedAtMs <= 0) return false;
  return nowMs - savedAtMs > ttlMs;
}
