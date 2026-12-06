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
  let paid = 0;
  let unpaid = 0;
  for (const row of reservations) {
    const open = reservationOpenQuantity(row, now);
    if (row.heldUntilDebit) paid += open;
    else unpaid += open;
  }
  const free = pageStockFree(physical, paid);
  return {
    reserved: paid + unpaid,
    available: promoAvailable(free, unpaid),
  };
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

/**
 * Quanto do disponível a linha consome para o preço da próxima.
 * A reserva pode ser menor (teto, CPF, IP). O preço não segue essa diferença.
 * Faixa progressiva não consome. Sem promoção, não consome.
 */
export function pageStockConsumedAvailable(
  product: PageStockPriceProduct,
  quantity: number,
  available: number | null,
  now = new Date(),
): number {
  if (product.showPageStock !== true || available == null) return 0;
  const qty = Math.max(0, Math.trunc(Number(quantity)) || 0);
  const left = Math.max(0, Math.trunc(Number(available)) || 0);
  if (qty <= 0 || left <= 0) return 0;
  if (product.bulkDiscountEnabled) {
    const tiers = parseTiers(product.bulkDiscountTiers);
    const tier = tiers.find((item) => qty >= item.minQty && (item.maxQty == null || qty <= item.maxQty));
    if (tier) return 0;
  }
  if (!pageStockPromoApplies({ ...product, showPageStock: false }, null, now)) return 0;
  return Math.min(qty, left);
}

/**
 * O que a linha tira do disponível da próxima, no preço e na reserva.
 * Sem promo, faixa ou bump, a próxima linha ainda vê as unidades já seguradas.
 */
export function pageStockRunningTake(
  product: PageStockPriceProduct,
  quantity: number,
  available: number | null,
  now = new Date(),
): number {
  if (available == null) return 0;
  const consumed = pageStockConsumedAvailable(product, quantity, available, now);
  const qty = Math.max(0, Math.trunc(Number(quantity)) || 0);
  const left = Math.max(0, Math.trunc(Number(available)) || 0);
  const hold = Math.min(qty, left, MAX_UNPAID_RESERVED_PER_ORDER);
  return Math.max(consumed, hold);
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
  const safeRegular = Number.isFinite(regular) ? regular : 0;
  const qty = Math.max(1, Math.trunc(Number(quantity) || 1));
  if (product.bulkDiscountEnabled) {
    const tiers = parseTiers(product.bulkDiscountTiers);
    const tier = tiers.find((item) => qty >= item.minQty && (item.maxQty == null || qty <= item.maxQty));
    if (tier) return tier.unitPrice;
  }
  const promoValid = pageStockPromoApplies(
    { ...product, showPageStock: false },
    null,
    now,
  );
  const priced = orderLinePrices({
    quantity: qty,
    available,
    showPageStock: product.showPageStock === true,
    promoUnit: promoValid ? Number(product.promoPrice) : null,
    regularUnit: safeRegular,
    reserve: false,
  });
  return priced.compareUnit;
}

/** Comprar com disponível 0 segue permitido. A falta de estoque nunca recusa o pedido. */
export function pageStockAllowsPurchase(_available: number): boolean {
  return true;
}

/**
 * Quantidade da main: Number, e linha com valor <= 0 sai fora.
 * Sem teto. A chave desligada usa exatamente isto.
 */
export function mainOrderLineQuantity(raw: unknown): number | null {
  const quantity = Number(raw) || 0;
  if (quantity <= 0) return null;
  return quantity;
}

/** Chave ligada: inteiro de 1 até 9999. 200 passa. Não se aplica com a chave desligada. */
export const PAGE_STOCK_SANITY_QTY = 9999;

export function showPageStockLineQuantity(raw: unknown): { ok: true; quantity: number } | { ok: false } {
  if (typeof raw === "boolean" || raw == null) return { ok: false };
  if (typeof raw === "string" && raw.trim() === "") return { ok: false };
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > PAGE_STOCK_SANITY_QTY) return { ok: false };
  return { ok: true, quantity: n };
}

export const MAX_UNPAID_RESERVED_PER_ORDER = 5;
export const MAX_ACTIVE_RESERVATIONS_PER_CPF = 3;
export const MAX_ACTIVE_RESERVATIONS_PER_IP = 3;

/** Livre = físico − reservas pagas que ainda não tiveram baixa. */
export function pageStockFree(physical: number, paidOpen: number): number {
  const stock = Math.max(0, Math.trunc(Number(physical)) || 0);
  const paid = Math.max(0, Math.trunc(Number(paidOpen)) || 0);
  return Math.max(0, stock - paid);
}

/** Reservas não pagas somadas: no máximo metade do livre, para baixo. Livre 1 reserva 0. */
export function unpaidHoldCeiling(free: number): number {
  const stock = Math.max(0, Math.trunc(Number(free)) || 0);
  return Math.floor(stock / 2);
}

/**
 * Disponível que decide a promo. Só conta não pago até o teto.
 * Com livre ≥ 1 o resultado fica pelo menos 1, mesmo com vários pedidos falsos.
 */
export function promoAvailable(free: number, unpaidOpen: number): number {
  const left = Math.max(0, Math.trunc(Number(free)) || 0);
  if (left < 1) return 0;
  const unpaid = Math.max(0, Math.trunc(Number(unpaidOpen)) || 0);
  return left - Math.min(unpaid, unpaidHoldCeiling(left));
}

export function isPlausibleEmail(raw: string | null | undefined): boolean {
  const email = String(raw || "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 255;
}

export function isPlausiblePhone(raw: string | null | undefined): boolean {
  const digits = String(raw || "").replace(/\D/g, "");
  return digits.length === 10 || digits.length === 11;
}

export function normalizedCpf(raw: string | null | undefined): string {
  return String(raw || "").replace(/\D/g, "");
}

/**
 * Sem CPF válido, telefone e e-mail, não reserva.
 * CPF e IP têm teto de 3 pedidos ativos cada. Vazio não vira balde infinito.
 */
export function cappedUnpaidReservation(input: {
  requested: number;
  available: number;
  free: number;
  unpaidReserved: number;
  reservedThisOrder: number;
  reservedThisProduct: number;
  identityOk: boolean;
  cpfActiveOrders: number;
  ipActiveOrders: number;
}): number {
  if (!input.identityOk) return 0;
  if (input.cpfActiveOrders >= MAX_ACTIVE_RESERVATIONS_PER_CPF) return 0;
  if (input.ipActiveOrders >= MAX_ACTIVE_RESERVATIONS_PER_IP) return 0;
  const requested = Math.max(0, Math.trunc(Number(input.requested)) || 0);
  const available = Math.max(0, Math.trunc(Number(input.available)) || 0);
  const productAlready = Math.max(0, Math.trunc(Number(input.unpaidReserved)) || 0)
    + Math.max(0, Math.trunc(Number(input.reservedThisProduct)) || 0);
  const globalLeft = Math.max(0, unpaidHoldCeiling(input.free) - productAlready);
  const orderLeft = Math.max(0, MAX_UNPAID_RESERVED_PER_ORDER - Math.max(0, Math.trunc(Number(input.reservedThisOrder)) || 0));
  return Math.min(requested, available, globalLeft, orderLeft);
}

export const MAX_ACTIVE_RESERVATIONS_PER_CUSTOMER = 3;

export function customerIdentityKeys(input: {
  document?: string | null;
  phone?: string | null;
  email?: string | null;
}): string[] {
  const keys: string[] = [];
  const doc = String(input.document || "").replace(/\D/g, "");
  if (doc.length >= 11) keys.push(`doc:${doc}`);
  const phone = String(input.phone || "").replace(/\D/g, "");
  if (phone.length >= 8) keys.push(`tel:${phone}`);
  const email = String(input.email || "").trim().toLowerCase();
  if (email.includes("@")) keys.push(`mail:${email}`);
  return keys;
}

export function sharesCustomer(left: string[], right: string[]): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const known = new Set(left);
  return right.some((key) => known.has(key));
}

export function activeReservationOrderCount(
  rows: Array<{ orderId: string; keys: string[] }>,
  customerKeys: string[],
): number {
  const ids = new Set<string>();
  for (const row of rows) {
    if (!sharesCustomer(customerKeys, row.keys)) continue;
    const id = String(row.orderId || "").trim();
    if (id) ids.add(id);
  }
  return ids.size;
}

export function customerMayReserve(
  activeOrders: number,
  max = MAX_ACTIVE_RESERVATIONS_PER_CUSTOMER,
): boolean {
  return activeOrders < max;
}

export type PricedSlice = { quantity: number; unitPrice: number };

/**
 * Promoção só até o disponível. O que passa paga o preço regular, na mesma linha.
 * Chave desligada: a linha inteira segue a regra antiga.
 */
export function orderLinePrices(input: {
  quantity: number;
  available: number | null;
  showPageStock: boolean;
  promoUnit: number | null;
  regularUnit: number;
  reserve: boolean;
}): { slices: PricedSlice[]; reservedQuantity: number; compareUnit: number } {
  const qty = Math.max(0, Math.trunc(Number(input.quantity)) || 0);
  const regular = Number(input.regularUnit);
  const safeRegular = Number.isFinite(regular) ? regular : 0;
  const promo = input.promoUnit == null ? null : Number(input.promoUnit);
  const promoOk = promo != null && Number.isFinite(promo) && promo > 0;
  const promoUnits = !promoOk
    ? 0
    : (!input.showPageStock || input.available == null)
      ? qty
      : Math.min(qty, Math.max(0, Math.trunc(input.available)));
  const regularUnits = Math.max(0, qty - promoUnits);
  const slices: PricedSlice[] = [];
  if (promoUnits > 0 && promoOk) slices.push({ quantity: promoUnits, unitPrice: promo as number });
  if (regularUnits > 0) slices.push({ quantity: regularUnits, unitPrice: safeRegular });
  if (slices.length === 0) slices.push({ quantity: qty, unitPrice: safeRegular });
  const total = slices.reduce((sum, slice) => sum + slice.quantity * slice.unitPrice, 0);
  const compareUnit = slices.length === 1 ? slices[0]!.unitPrice : (qty > 0 ? total / qty : safeRegular);
  const reservedQuantity = input.reserve && input.showPageStock && input.available != null
    ? Math.min(qty, Math.max(0, Math.trunc(input.available)), MAX_UNPAID_RESERVED_PER_ORDER)
    : 0;
  return { slices, reservedQuantity, compareUnit };
}

export function sentPriceMatchesLine(sentUnit: number, compareUnit: number, mixed: boolean): boolean {
  if (!Number.isFinite(sentUnit) || !Number.isFinite(compareUnit)) return false;
  return Math.abs(sentUnit - compareUnit) <= (mixed ? 0.01 : 0.001);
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
  if (move <= 0) return row;
  const settledNow = Math.max(0, Math.trunc(Number(row.settledQuantity ?? 0)) || 0);
  const qty = Math.max(0, Math.trunc(Number(row.quantity)) || 0);
  const settled = Math.max(0, settledNow - move);
  if (row.releaseReason === "cancelled") {
    return { ...row, settledQuantity: settled, heldUntilDebit: false };
  }
  const paidHold = row.heldUntilDebit === true;
  const wasSettled = paidHold || row.releaseReason === "debited" || settledNow > 0;
  if (!wasSettled) return row;
  const stillOpen = settled < qty;
  if (!paidHold) {
    const reopenClock = row.releaseReason === "debited" && stillOpen;
    return {
      ...row,
      settledQuantity: settled,
      heldUntilDebit: false,
      releasedAt: reopenClock ? null : row.releasedAt ?? null,
      releaseReason: reopenClock ? null : row.releaseReason ?? null,
    };
  }
  return {
    ...row,
    settledQuantity: settled,
    heldUntilDebit: stillOpen,
    releasedAt: stillOpen ? null : row.releasedAt ?? null,
    releaseReason: stillOpen ? null : row.releaseReason ?? null,
  };
}

export type ReservationIdItem = {
  productId?: string | null;
  sourceProductId?: string | null;
  fallbackProductId?: string | null;
};

/**
 * Desfazer a baixa reabre as mesmas reservas que ela fechou:
 * o id do catálogo, o id antigo do recadastro e o id que saiu do depósito.
 */
export function pageStockUndoMoveItem(params: {
  movementProductId: string;
  quantity: number;
  lines: Array<{ productId: string; fallbackProductId?: string | null }>;
}): { productId: string; quantity: number; sourceProductId: string | null; fallbackProductId: string | null } {
  const movementId = String(params.movementProductId || "").trim();
  const key = movementId.toLowerCase();
  const matched = params.lines.find((row) => {
    const primary = String(row.productId || "").trim().toLowerCase();
    const fallback = String(row.fallbackProductId || "").trim().toLowerCase();
    return key.length > 0 && (primary === key || fallback === key);
  });
  const line = matched ?? (params.lines.length === 1 ? params.lines[0] : undefined);
  return {
    productId: movementId,
    quantity: Math.max(0, Math.trunc(Number(params.quantity)) || 0),
    sourceProductId: line ? String(line.productId || "").trim() || null : null,
    fallbackProductId: line ? String(line.fallbackProductId || "").trim() || null : null,
  };
}

/** Catálogo, id antigo do recadastro e o id que o depósito movimentou. Sem repetir. */
export function reservationProductKeys(item: ReservationIdItem): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const raw of [item.sourceProductId, item.fallbackProductId, item.productId]) {
    const key = String(raw || "").trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/**
 * Desfazer a baixa no id órfão devolve a única reserva liquidada daquele pedido.
 * Se a linha está no id antigo ou no id do catálogo, ela mesma volta.
 * Duas reservas liquidadas de outro produto não escolhem sozinhas.
 */
export function restoreItemForReservation<T extends ReservationIdItem & { productId: string; quantity: number }>(
  item: T,
  rows: Array<{ productId: string; settledQuantity?: number | null; releaseReason?: string | null }>,
  orderProductIds: string[] = [],
): T {
  const keys = reservationProductKeys(item);
  if (rows.some((row) => keys.includes(String(row.productId || "").trim().toLowerCase()))) return item;
  const knownLine = orderProductIds.some((id) => keys.includes(String(id || "").trim().toLowerCase()));
  if (knownLine || orderProductIds.length === 0) return item;
  const settled = rows.filter((row) => {
    const qty = Math.trunc(Number(row.settledQuantity) || 0);
    return qty > 0 || row.releaseReason === "debited";
  });
  if (settled.length !== 1) return item;
  return { ...item, sourceProductId: settled[0]!.productId };
}

/**
 * A quantidade fecha toda reserva deste pedido cujo id é o do catálogo,
 * o id antigo do recadastro ou o id baixado no depósito.
 * Id órfão de outro produto, sem um desses ids, não entra.
 */
export function debitQuantitiesForReservations(
  rows: Array<{ productId: string }>,
  items: Array<ReservationIdItem & { productId: string; quantity: number }>,
): Map<string, number> {
  const rowKeys = new Set(
    rows.map((row) => String(row.productId || "").trim().toLowerCase()).filter(Boolean),
  );
  const assigned = new Map<string, number>();
  for (const item of items) {
    const qty = Math.trunc(Number(item.quantity));
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const hits = reservationProductKeys(item).filter((key) => rowKeys.has(key));
    for (const key of hits) {
      assigned.set(key, (assigned.get(key) ?? 0) + qty);
    }
  }
  return assigned;
}

/** Edição do pedido não aumenta a reserva. Quantidade menor encolhe. Zero solta. */
export function resizeReservationToQuantity<T extends PageStockReservationView>(
  row: T,
  nextQuantity: number,
  now = new Date(),
): T {
  const next = Math.max(0, Math.trunc(Number(nextQuantity)) || 0);
  const qty = Math.max(0, Math.trunc(Number(row.quantity)) || 0);
  if (row.releaseReason === "cancelled") return row;
  if (next <= 0) {
    return {
      ...row,
      heldUntilDebit: false,
      releasedAt: row.releasedAt ?? now,
      releaseReason: row.releasedAt ? row.releaseReason ?? "edited" : "edited",
    };
  }
  if (next >= qty) return row;
  const settled = Math.min(Math.max(0, Math.trunc(Number(row.settledQuantity ?? 0)) || 0), next);
  const done = settled >= next;
  return {
    ...row,
    quantity: next,
    settledQuantity: settled,
    heldUntilDebit: done ? false : row.heldUntilDebit,
    releasedAt: done ? (row.releasedAt ?? now) : row.releasedAt ?? null,
    releaseReason: done ? (row.releaseReason === "debited" ? "debited" : row.releaseReason ?? "edited") : row.releaseReason ?? null,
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
