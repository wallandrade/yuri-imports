import { promoPriceStillApplies } from "./promo-stock-logic";

/** Reserva da página do produto. Não cancela pedido e não baixa depósito. */
export const PAGE_STOCK_HOLD_MS = 60 * 60 * 1000;

export type PageStockReservationView = {
  quantity: number;
  settledQuantity?: number;
  heldUntilDebit?: boolean | null;
  expiresAt: Date | string;
  releasedAt?: Date | string | null;
  releaseReason?: string | null;
};

export type PageStockPriceProduct = {
  price: string | number;
  promoPrice?: string | number | null;
  promoEndsAt?: Date | string | null;
  promoUntilStock?: boolean | null;
  promoStockLeft?: number | null;
  showPageStock?: boolean | null;
  bulkDiscountEnabled?: boolean | null;
  bulkDiscountTiers?: unknown;
};

export type PageStockCommitLine = {
  productId: string;
  quantity: number;
  unitPrice: number;
  name: string;
  skipPriceCheck: boolean;
};

type BulkTier = { minQty: number; maxQty: number | null; unitPrice: number };

export function reservationExpiresAt(createdAt: Date): Date {
  return new Date(createdAt.getTime() + PAGE_STOCK_HOLD_MS);
}

/** Sem pagamento, vale até o prazo. Pago e ainda sem baixa, vale sem prazo. */
export function isPageStockReservationActive(row: PageStockReservationView, now = new Date()): boolean {
  if (row.releasedAt) return false;
  if (row.heldUntilDebit) return true;
  const expires = new Date(row.expiresAt).getTime();
  return Number.isFinite(expires) && expires > now.getTime();
}

/** O que ainda sai do disponível. A parte já baixada no depósito não conta de novo. */
export function reservationOpenQuantity(row: PageStockReservationView, now = new Date()): number {
  if (!isPageStockReservationActive(row, now)) return 0;
  const qty = Math.trunc(Number(row.quantity));
  const settled = Math.trunc(Number(row.settledQuantity ?? 0));
  const openQty = (Number.isFinite(qty) ? Math.max(0, qty) : 0) - (Number.isFinite(settled) ? Math.max(0, settled) : 0);
  return Math.max(0, openQty);
}

export function pageStockTotals(
  physicalQty: number,
  reservations: PageStockReservationView[],
  now = new Date(),
): { available: number; reserved: number } {
  const physical = Number.isFinite(physicalQty) ? Math.max(0, Math.trunc(physicalQty)) : 0;
  let reserved = 0;
  for (const row of reservations) {
    reserved += reservationOpenQuantity(row, now);
  }
  return { reserved, available: Math.max(0, physical - reserved) };
}

/**
 * Chave ligada e disponível 0: a promoção não vale.
 * Chave desligada: ignora o disponível e segue a regra que já existia.
 * `available` nulo (leitura falhou) não corta a promoção.
 */
export function pageStockPromoApplies(
  product: PageStockPriceProduct,
  available: number | null,
  now = new Date(),
): boolean {
  if (product.showPageStock === true && available != null && available <= 0) return false;
  return promoPriceStillApplies(product, now);
}

function parseTiers(raw: unknown): BulkTier[] {
  const source = typeof raw === "string"
    ? (() => {
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return null;
      }
    })()
    : raw;
  if (!Array.isArray(source)) return [];
  const tiers = source
    .map((tier) => {
      const item = tier as Record<string, unknown>;
      const minQty = Number(item.minQty);
      const maxQty = item.maxQty == null ? null : Number(item.maxQty);
      const unitPrice = Number(item.unitPrice);
      if (!Number.isFinite(minQty) || minQty < 1) return null;
      if (maxQty !== null && (!Number.isFinite(maxQty) || maxQty < minQty)) return null;
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) return null;
      return { minQty, maxQty, unitPrice };
    })
    .filter((tier): tier is BulkTier => Boolean(tier));
  return tiers.sort((a, b) => a.minQty - b.minQty);
}

/** Preço do servidor na criação do pedido. Faixa progressiva continua; a promoção é que sai. */
export function unitPriceForOrderLine(
  product: PageStockPriceProduct,
  quantity: number,
  available: number | null,
  now = new Date(),
): number {
  const regular = Number(product.price || 0);
  const base = pageStockPromoApplies(product, available, now) ? Number(product.promoPrice) : regular;
  const safeBase = Number.isFinite(base) ? base : (Number.isFinite(regular) ? regular : 0);
  if (!product.bulkDiscountEnabled) return safeBase;
  const tiers = parseTiers(product.bulkDiscountTiers);
  if (tiers.length === 0) return safeBase;
  const qty = Math.max(1, Math.trunc(Number(quantity) || 1));
  const tier = tiers.find((item) => qty >= item.minQty && (item.maxQty == null || qty <= item.maxQty));
  return tier?.unitPrice ?? safeBase;
}

/** Comprar com disponível 0 segue permitido. */
export function pageStockAllowsPurchase(_available: number): boolean {
  return true;
}

/**
 * A reserva vencer não muda a decisão do pagamento.
 * PIX confirmado com pedido ainda aberto continua confirmando, vencida ou não.
 */
export function paymentAfterReservationExpiry(input: {
  reservationExpired: boolean;
  webhookConfirmed: boolean;
  orderStatus: string;
}): { confirm: boolean; cancelOrder: false; blockPayment: false } {
  void input.reservationExpired;
  const status = String(input.orderStatus || "").trim().toLowerCase();
  const alreadyPaid = status === "paid" || status === "completed";
  return {
    confirm: input.webhookConfirmed === true && !alreadyPaid,
    cancelOrder: false,
    blockPayment: false,
  };
}

/** Soltar ou segurar a reserva da página não mexe no saldo do depósito. */
export function releaseDoesNotDebitInventory(reason: "cancelled" | "expired" | "debited" | "paid_hold"): {
  debitInventory: false;
  reason: "cancelled" | "expired" | "debited" | "paid_hold";
} {
  return { debitInventory: false, reason };
}

/**
 * Pedido pago: a linha que já existe fica sem prazo.
 * Não cria linha. Pedido antigo, sem reserva, não entra.
 * Baixa já coberta (settled >= quantity) não reabre.
 */
export function markHoldUntilDebit<T extends PageStockReservationView>(row: T): T {
  const qty = Math.max(0, Math.trunc(Number(row.quantity)) || 0);
  const settled = Math.max(0, Math.trunc(Number(row.settledQuantity ?? 0)) || 0);
  if (qty > 0 && settled >= qty) return row;
  if (row.releasedAt && row.releaseReason === "debited") return row;
  return {
    ...row,
    heldUntilDebit: true,
    releasedAt: null,
    releaseReason: null,
  };
}

/** A baixa do depósito cobre a reserva. Não é outra saída de estoque. */
export function applyInventoryDebitToHold<T extends PageStockReservationView>(row: T, quantity: number, now = new Date()): T {
  const move = Math.max(0, Math.trunc(Number(quantity)) || 0);
  if (move <= 0) return row;
  const qty = Math.max(0, Math.trunc(Number(row.quantity)) || 0);
  const settled = Math.min(qty, Math.max(0, Math.trunc(Number(row.settledQuantity ?? 0)) || 0) + move);
  const done = qty > 0 && settled >= qty;
  return {
    ...row,
    settledQuantity: settled,
    releasedAt: done ? now : row.releasedAt ?? null,
    releaseReason: done ? "debited" : row.releaseReason ?? null,
  };
}

/**
 * Desfazer a baixa devolve a reserva da página, se essa linha existia.
 * O saldo físico volta por outro caminho. Aqui só a conta da vitrine.
 */
export function applyInventoryRestoreToHold<T extends PageStockReservationView>(row: T, quantity: number): T {
  const move = Math.max(0, Math.trunc(Number(quantity)) || 0);
  const settledNow = Math.max(0, Math.trunc(Number(row.settledQuantity ?? 0)) || 0);
  const wasDebited = row.heldUntilDebit === true || row.releaseReason === "debited" || settledNow > 0;
  if (!wasDebited || move <= 0) return row;
  const qty = Math.max(0, Math.trunc(Number(row.quantity)) || 0);
  const settled = Math.max(0, settledNow - move);
  const stillOpen = settled < qty;
  return {
    ...row,
    settledQuantity: settled,
    heldUntilDebit: stillOpen ? true : row.heldUntilDebit,
    releasedAt: stillOpen ? null : row.releasedAt ?? null,
    releaseReason: stillOpen ? null : row.releaseReason ?? null,
  };
}

export function quantitiesToReserve(
  lines: Array<{ productId: string; quantity: number; showPageStock: boolean }>,
): Array<{ productId: string; quantity: number }> {
  const totals = new Map<string, number>();
  for (const line of lines) {
    if (!line.showPageStock) continue;
    const id = String(line.productId || "").trim();
    const qty = Math.trunc(Number(line.quantity));
    if (!id || !Number.isFinite(qty) || qty <= 0) continue;
    totals.set(id, (totals.get(id) ?? 0) + qty);
  }
  return [...totals.entries()].map(([productId, quantity]) => ({ productId, quantity }));
}

/** Resposta pública: só os dois números. Sem pedido, nome ou documento. */
export function publicPageStockPayload(view: { available: number; reserved: number } | null):
  | { showPageStock: false }
  | { showPageStock: true; available: number; reserved: number } {
  if (!view) return { showPageStock: false };
  return {
    showPageStock: true,
    available: Math.max(0, Math.trunc(view.available) || 0),
    reserved: Math.max(0, Math.trunc(view.reserved) || 0),
  };
}
