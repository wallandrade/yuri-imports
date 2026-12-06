import { isFlashCheckoutLine } from "./flash-offer-logic";

/** Mesma folga de `PRICE_CHANGED` já usada no checkout. */
export const CHECKOUT_PRICE_EPSILON = 0.001;

export const INVALID_CHECKOUT_LINE_MESSAGE =
  "Cada item precisa de quantidade inteira maior que zero e preço unitário maior que zero.";

export type BumpTier = { qty: number; price: number };

export type OrderBumpPriceConfig = {
  id: string;
  productId: string;
  offerProductId: string | null;
  discountType: string;
  discountValue: number | null;
  buyQuantity: number | null;
  getQuantity: number | null;
  tiers: BumpTier[];
  isActive: boolean;
};

export type CheckoutLineFlash = {
  planProductId: string | null;
  unitPrice: number;
  lineMarkedFlash: boolean;
  anyLineMarkedFlash: boolean;
};

export type CheckoutLineResolution =
  | { ok: false; reason: "invalid_quantity" | "invalid_price" | "invalid_server_price" }
  | {
      ok: true;
      quantity: number;
      sentUnitPrice: number;
      serverUnitPrice: number;
      priceChanged: boolean;
      isBump: boolean;
      isFlashLine: boolean;
    };

type BumpQuote = { applies: true; unitPrice: number; bumpId: string } | { applies: false };

function readId(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const text = String(raw).trim();
  if (!text || text.length > 255) return null;
  return text;
}

/** Inteiro maior que zero. 1.5, 0, negativo e vazio não passam. */
export function checkoutLineQuantity(raw: unknown): number | null {
  if (typeof raw === "boolean" || raw == null || raw === "") return null;
  const quantity = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity <= 0) return null;
  return quantity;
}

/** Unitário finito e maior que zero. O valor do cliente não vira preço do pedido. */
export function checkoutLineSentPrice(raw: unknown): number | null {
  if (typeof raw === "boolean" || raw == null || raw === "") return null;
  const price = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(price) || price <= 0) return null;
  return price;
}

export function anchorProductIdsFromLines(lines: Array<{ id?: unknown; isBump?: boolean } | null | undefined>): string[] {
  const ids: string[] = [];
  for (const line of lines) {
    if (!line || line.isBump === true) continue;
    const id = String(line.id ?? "").trim();
    if (!id || ids.includes(id)) continue;
    ids.push(id);
  }
  return ids;
}

export function readBumpClaim(item: object): {
  claimedBump: boolean;
  bumpOfferId: string | null;
  bumpAnchorProductId: string | null;
  bumpTierQty: number | null;
} {
  const row = item as Record<string, unknown>;
  return {
    claimedBump: row.isBump === true,
    bumpOfferId: readId(row.bumpOfferId),
    bumpAnchorProductId: readId(row.bumpAnchorProductId),
    bumpTierQty: checkoutLineQuantity(row.bumpTierQty),
  };
}

export function parseBumpTiers(raw: unknown): BumpTier[] {
  let source = raw;
  if (typeof raw === "string") {
    try {
      source = JSON.parse(raw) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(source)) return [];
  const tiers: BumpTier[] = [];
  for (const row of source) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const qty = Number(item.qty);
    const price = Number(item.price);
    if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 1) continue;
    if (!Number.isFinite(price) || price <= 0) continue;
    tiers.push({ qty, price });
  }
  return tiers;
}

export function mapOrderBumpPriceConfig(row: {
  id: string;
  productId: string;
  offerProductId: string | null;
  discountType: string;
  discountValue: string | number | null;
  buyQuantity: number | null;
  getQuantity: number | null;
  tiers: string | null;
  isActive: boolean | number | null;
}): OrderBumpPriceConfig {
  const discountRaw = row.discountValue == null || row.discountValue === "" ? null : Number(row.discountValue);
  const offer = row.offerProductId ? String(row.offerProductId).trim() : "";
  return {
    id: String(row.id),
    productId: String(row.productId || "").trim(),
    offerProductId: offer || null,
    discountType: String(row.discountType || ""),
    discountValue: discountRaw != null && Number.isFinite(discountRaw) ? discountRaw : null,
    buyQuantity: row.buyQuantity,
    getQuantity: row.getQuantity,
    tiers: parseBumpTiers(row.tiers),
    isActive: row.isActive === true || row.isActive === 1,
  };
}

export function bumpOfferProductId(bump: OrderBumpPriceConfig): string {
  return bump.offerProductId || bump.productId;
}

/**
 * Mesmas contas do checkout (percentual, fixo, leve/pague e faixa).
 * Preço ≤ 0 não é oferta: a linha volta para o catálogo.
 * Faixa: unitário = preço da faixa / (qty da faixa − 1), como o botão do checkout.
 */
export function bumpDiscountUnitPrice(
  bump: OrderBumpPriceConfig,
  listPrice: number,
  tierQty: number | null,
): number | null {
  if (!bump.isActive) return null;
  if (!Number.isFinite(listPrice) || listPrice <= 0) return null;
  if (bump.discountType === "percent") {
    const price = listPrice * (1 - (bump.discountValue ?? 0) / 100);
    return price > 0 ? price : null;
  }
  if (bump.discountType === "fixed") {
    const price = listPrice - (bump.discountValue ?? 0);
    return price > 0 ? price : null;
  }
  if (bump.discountType === "buy_x_get_y") {
    const buy = bump.buyQuantity ?? 1;
    const get = bump.getQuantity ?? 2;
    if (!(buy > 0) || !(get > 0)) return null;
    const price = (listPrice * buy) / get;
    return price > 0 ? price : null;
  }
  if (bump.discountType === "quantity_tiers") {
    if (tierQty == null) return null;
    const tier = bump.tiers.find((item) => item.qty === tierQty);
    if (!tier) return null;
    const extra = Math.max(1, tier.qty - 1);
    const price = tier.price / extra;
    return price > 0 ? price : null;
  }
  return null;
}

function tierQtyMatchingLine(bump: OrderBumpPriceConfig, lineQuantity: number): number | null {
  const matches = bump.tiers.filter((tier) => Math.max(1, tier.qty - 1) === lineQuantity);
  if (matches.length !== 1) return null;
  return matches[0]?.qty ?? null;
}

function applicableBumps(input: {
  lineProductId: string;
  bumpOfferId: string | null;
  bumpAnchorProductId: string | null;
  anchorProductIds: ReadonlySet<string>;
  bumps: readonly OrderBumpPriceConfig[];
}): OrderBumpPriceConfig[] {
  const lineId = input.lineProductId.trim();
  return input.bumps.filter((bump) => {
    if (!bump.isActive) return false;
    if (!input.anchorProductIds.has(bump.productId)) return false;
    if (bumpOfferProductId(bump) !== lineId) return false;
    if (input.bumpOfferId && bump.id !== input.bumpOfferId) return false;
    if (input.bumpAnchorProductId && bump.productId !== input.bumpAnchorProductId) return false;
    return true;
  });
}

function resolveBumpQuote(input: {
  claimedBump: boolean;
  lineProductId: string;
  bumpOfferId: string | null;
  bumpAnchorProductId: string | null;
  bumpTierQty: number | null;
  lineQuantity: number;
  anchorProductIds: ReadonlySet<string>;
  bumps: readonly OrderBumpPriceConfig[];
  listPrice: number;
  chargeListPrice: boolean;
}): BumpQuote {
  if (!input.claimedBump) return { applies: false };
  const applicable = applicableBumps(input);
  if (applicable.length === 0) return { applies: false };

  if (input.chargeListPrice) {
    if (!(input.listPrice > 0)) return { applies: false };
    return { applies: true, unitPrice: input.listPrice, bumpId: applicable[0]!.id };
  }

  const quotes: Array<{ bumpId: string; unitPrice: number }> = [];
  for (const bump of applicable) {
    const tierQty = bump.discountType === "quantity_tiers"
      ? (input.bumpTierQty ?? tierQtyMatchingLine(bump, input.lineQuantity))
      : null;
    const unitPrice = bumpDiscountUnitPrice(bump, input.listPrice, tierQty);
    if (unitPrice != null) quotes.push({ bumpId: bump.id, unitPrice });
  }
  if (quotes.length === 0) return { applies: false };
  const first = quotes[0]!;
  const samePrice = quotes.every((quote) => Math.abs(quote.unitPrice - first.unitPrice) <= CHECKOUT_PRICE_EPSILON);
  if (!samePrice) return { applies: false };
  return { applies: true, unitPrice: first.unitPrice, bumpId: first.bumpId };
}

/**
 * Preço que o pedido pode gravar.
 * Bump válido: configuração de `order_bumps` (no cartão, o preço de tabela).
 * Bump marcado sem oferta aplicável: catálogo, como item normal.
 * O número enviado pelo cliente só serve para `PRICE_CHANGED`.
 */
export function resolveCheckoutLineUnitPrice(input: {
  quantity: number;
  sentUnitPrice: number;
  claimedBump: boolean;
  lineProductId: string;
  bumpOfferId: string | null;
  bumpAnchorProductId: string | null;
  bumpTierQty: number | null;
  anchorProductIds: ReadonlySet<string>;
  bumps: readonly OrderBumpPriceConfig[];
  listPrice: number;
  catalogUnitPrice: number;
  chargeListPrice: boolean;
  flash: CheckoutLineFlash | null;
}): CheckoutLineResolution {
  if (!Number.isFinite(input.quantity) || !Number.isInteger(input.quantity) || input.quantity <= 0) {
    return { ok: false, reason: "invalid_quantity" };
  }
  if (!Number.isFinite(input.sentUnitPrice) || input.sentUnitPrice <= 0) {
    return { ok: false, reason: "invalid_price" };
  }

  const bump = resolveBumpQuote({
    claimedBump: input.claimedBump,
    lineProductId: input.lineProductId,
    bumpOfferId: input.bumpOfferId,
    bumpAnchorProductId: input.bumpAnchorProductId,
    bumpTierQty: input.bumpTierQty,
    lineQuantity: input.quantity,
    anchorProductIds: input.anchorProductIds,
    bumps: input.bumps,
    listPrice: input.listPrice,
    chargeListPrice: input.chargeListPrice,
  });
  const isBump = bump.applies;
  const isFlashLine = input.flash != null && isFlashCheckoutLine({
    flashPlanProductId: input.flash.planProductId,
    lineProductId: input.lineProductId,
    isBump,
    lineMarkedFlash: input.flash.lineMarkedFlash,
    anyLineMarkedFlash: input.flash.anyLineMarkedFlash,
  });
  const serverUnitPrice = isBump
    ? bump.unitPrice
    : isFlashLine
      ? input.flash!.unitPrice
      : input.catalogUnitPrice;

  if (!Number.isFinite(serverUnitPrice) || serverUnitPrice <= 0) {
    return { ok: false, reason: "invalid_server_price" };
  }

  return {
    ok: true,
    quantity: input.quantity,
    sentUnitPrice: input.sentUnitPrice,
    serverUnitPrice,
    priceChanged: Math.abs(input.sentUnitPrice - serverUnitPrice) > CHECKOUT_PRICE_EPSILON,
    isBump,
    isFlashLine,
  };
}
