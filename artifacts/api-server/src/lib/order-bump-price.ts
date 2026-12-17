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

export type CheckoutPriceSegment = {
  quantity: number;
  serverUnitPrice: number;
  isBump: boolean;
  isFlashLine: boolean;
  /** Excedente no catálogo não marca divergência: o pedido segue e cobra a tabela. */
  priceChanged: boolean;
};

export type CheckoutLineResolution =
  | { ok: false; reason: "invalid_quantity" | "invalid_price" | "invalid_server_price" }
  | {
      ok: true;
      sentUnitPrice: number;
      serverUnitPrice: number;
      priceChanged: boolean;
      isBump: boolean;
      isFlashLine: boolean;
      segments: CheckoutPriceSegment[];
    };

type BumpQuote = { bumpId: string; unitPrice: number; cap: number };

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

export function readClientLineKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > 255) return null;
  return text;
}

/** O carrinho só reescreve a linha do bump se a resposta trouxer a chave. */
export function priceChangeLineMarker(
  claimedBump: boolean,
  lineKey: string | null,
): { lineKey: string; bumpLine: true } | Record<string, never> {
  if (!claimedBump || !lineKey) return {};
  return { lineKey, bumpLine: true };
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
  const matches = bump.tiers.filter((tier) => tier.qty - 1 === lineQuantity);
  if (matches.length !== 1) return null;
  return matches[0]?.qty ?? null;
}

/**
 * Unidades que saem pelo preço da oferta. O que passar paga o catálogo.
 * Percentual e fixo: 1. Não há máximo gravado na oferta.
 * Leve/pague: o cliente leva `get` e paga `buy`. As unidades de desconto são
 * `get - buy`; o preço médio vale no pacote inteiro (`buy` + essas unidades).
 * Faixa: exatamente `tier.qty - 1`, e a faixa precisa existir na oferta.
 * Faixa e leve/pague só valem quando a linha tem pelo menos essas unidades.
 */
export function bumpDiscountedQuantity(bump: OrderBumpPriceConfig, tierQty: number | null): number | null {
  if (bump.discountType === "percent" || bump.discountType === "fixed") return 1;
  if (bump.discountType === "buy_x_get_y") {
    const buy = bump.buyQuantity ?? 1;
    const get = bump.getQuantity ?? 2;
    if (!Number.isInteger(buy) || !Number.isInteger(get) || buy < 1) return null;
    const freeUnits = get - buy;
    if (freeUnits < 1) return null;
    return buy + freeUnits;
  }
  if (bump.discountType === "quantity_tiers") {
    if (tierQty == null) return null;
    const tier = bump.tiers.find((item) => item.qty === tierQty);
    if (!tier) return null;
    const extra = tier.qty - 1;
    return extra >= 1 ? extra : null;
  }
  return null;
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

function tierExtra(tier: BumpTier): number {
  return tier.qty - 1;
}

/** Maior faixa cuja quantidade exigida cabe na linha. */
function largestTierThatFits(bump: OrderBumpPriceConfig, lineQuantity: number): BumpTier | null {
  const fitting = bump.tiers.filter((tier) => tierExtra(tier) >= 1 && lineQuantity >= tierExtra(tier));
  fitting.sort((a, b) => b.qty - a.qty);
  return fitting[0] ?? null;
}

/**
 * Faixa pedida só entra se a quantidade cobre o pacote.
 * Abaixo disso, vale a maior faixa real que cabe. Faixa inexistente não desconta.
 */
function tierForLine(bump: OrderBumpPriceConfig, bumpTierQty: number | null, lineQuantity: number): BumpTier | null {
  if (bumpTierQty != null) {
    const requested = bump.tiers.find((tier) => tier.qty === bumpTierQty);
    if (!requested || tierExtra(requested) < 1) return null;
    if (lineQuantity >= tierExtra(requested)) return requested;
    return largestTierThatFits(bump, lineQuantity);
  }
  const exact = tierQtyMatchingLine(bump, lineQuantity);
  if (exact != null) {
    return bump.tiers.find((tier) => tier.qty === exact) ?? null;
  }
  return largestTierThatFits(bump, lineQuantity);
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
  usedBumpIds: ReadonlySet<string>;
}): BumpQuote | null {
  if (!input.claimedBump) return null;
  const applicable = applicableBumps(input).filter((bump) => !input.usedBumpIds.has(bump.id));
  if (applicable.length === 0) return null;

  const quotes: BumpQuote[] = [];
  for (const bump of applicable) {
    const tier = bump.discountType === "quantity_tiers"
      ? tierForLine(bump, input.bumpTierQty, input.lineQuantity)
      : null;
    if (bump.discountType === "quantity_tiers" && !tier) continue;
    const cap = bump.discountType === "quantity_tiers" && tier
      ? tierExtra(tier)
      : bumpDiscountedQuantity(bump, tier?.qty ?? null);
    const unitPrice = bumpDiscountUnitPrice(bump, input.listPrice, tier?.qty ?? null);
    if (cap == null || unitPrice == null || cap < 1) continue;
    if ((bump.discountType === "quantity_tiers" || bump.discountType === "buy_x_get_y") && input.lineQuantity < cap) {
      continue;
    }
    quotes.push({ bumpId: bump.id, unitPrice, cap });
  }
  if (quotes.length === 0) return null;
  const first = quotes[0]!;
  const sameDeal = quotes.every((quote) =>
    quote.cap === first.cap && Math.abs(quote.unitPrice - first.unitPrice) <= CHECKOUT_PRICE_EPSILON,
  );
  if (!sameDeal) return null;
  return first;
}

function pricesDiffer(sent: number, server: number): boolean {
  return Math.abs(sent - server) > CHECKOUT_PRICE_EPSILON;
}

function finishResolution(
  sentUnitPrice: number,
  segments: CheckoutPriceSegment[],
): CheckoutLineResolution {
  const first = segments[0];
  if (!first) return { ok: false, reason: "invalid_server_price" };
  return {
    ok: true,
    sentUnitPrice,
    serverUnitPrice: first.serverUnitPrice,
    priceChanged: segments.some((segment) => segment.priceChanged),
    isBump: segments.some((segment) => segment.isBump),
    isFlashLine: segments.some((segment) => segment.isFlashLine),
    segments,
  };
}

/**
 * Preço que o pedido pode gravar.
 * A oferta cobre só o teto dela. O excedente fica no catálogo.
 * Se o total da linha não for o que o cliente mandou, a resposta é `PRICE_CHANGED` e o pedido não grava.
 * Uma oferta desconta uma linha. A repetida paga o catálogo.
 * Cartão não usa o desconto: a linha fica no preço de tabela.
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
  catalogUnitPriceForQuantity?: (quantity: number) => number;
  chargeListPrice: boolean;
  flash: CheckoutLineFlash | null;
  usedBumpIds?: Set<string>;
}): CheckoutLineResolution {
  if (!Number.isFinite(input.quantity) || !Number.isInteger(input.quantity) || input.quantity <= 0) {
    return { ok: false, reason: "invalid_quantity" };
  }
  if (!Number.isFinite(input.sentUnitPrice) || input.sentUnitPrice <= 0) {
    return { ok: false, reason: "invalid_price" };
  }

  const usedBumpIds = input.usedBumpIds ?? new Set<string>();
  const catalogFor = (quantity: number) =>
    input.catalogUnitPriceForQuantity
      ? input.catalogUnitPriceForQuantity(quantity)
      : input.catalogUnitPrice;

  const quote = input.chargeListPrice
    ? null
    : resolveBumpQuote({
        claimedBump: input.claimedBump,
        lineProductId: input.lineProductId,
        bumpOfferId: input.bumpOfferId,
        bumpAnchorProductId: input.bumpAnchorProductId,
        bumpTierQty: input.bumpTierQty,
        lineQuantity: input.quantity,
        anchorProductIds: input.anchorProductIds,
        bumps: input.bumps,
        listPrice: input.listPrice,
        usedBumpIds,
      });

  if (quote && input.quantity >= quote.cap) {
    usedBumpIds.add(quote.bumpId);
    const discountedQty = quote.cap;
    const remainder = input.quantity - discountedQty;
    const segments: CheckoutPriceSegment[] = [{
      quantity: discountedQty,
      serverUnitPrice: quote.unitPrice,
      isBump: true,
      isFlashLine: false,
      priceChanged: pricesDiffer(input.sentUnitPrice, quote.unitPrice),
    }];
    if (remainder > 0) {
      const remainderPrice = catalogFor(remainder);
      if (!Number.isFinite(remainderPrice) || remainderPrice <= 0) {
        return { ok: false, reason: "invalid_server_price" };
      }
      segments.push({
        quantity: remainder,
        serverUnitPrice: remainderPrice,
        isBump: false,
        isFlashLine: false,
        priceChanged: false,
      });
    }
    const serverTotal = segments.reduce((sum, segment) => sum + segment.serverUnitPrice * segment.quantity, 0);
    const totalChanged = pricesDiffer(input.sentUnitPrice * input.quantity, serverTotal);
    for (const segment of segments) segment.priceChanged = totalChanged;
    return finishResolution(input.sentUnitPrice, segments);
  }

  if (input.chargeListPrice && input.claimedBump) {
    const cardBump = applicableBumps(input).find((bump) => !usedBumpIds.has(bump.id));
    if (cardBump && input.listPrice > 0) {
      usedBumpIds.add(cardBump.id);
      return finishResolution(input.sentUnitPrice, [{
        quantity: input.quantity,
        serverUnitPrice: input.listPrice,
        isBump: true,
        isFlashLine: false,
        priceChanged: pricesDiffer(input.sentUnitPrice, input.listPrice),
      }]);
    }
  }

  const isFlashLine = input.flash != null && isFlashCheckoutLine({
    flashPlanProductId: input.flash.planProductId,
    lineProductId: input.lineProductId,
    isBump: false,
    lineMarkedFlash: input.flash.lineMarkedFlash,
    anyLineMarkedFlash: input.flash.anyLineMarkedFlash,
  });
  const serverUnitPrice = isFlashLine ? input.flash!.unitPrice : catalogFor(input.quantity);
  if (!Number.isFinite(serverUnitPrice) || serverUnitPrice <= 0) {
    return { ok: false, reason: "invalid_server_price" };
  }
  return finishResolution(input.sentUnitPrice, [{
    quantity: input.quantity,
    serverUnitPrice,
    isBump: false,
    isFlashLine,
    priceChanged: pricesDiffer(input.sentUnitPrice, serverUnitPrice),
  }]);
}
