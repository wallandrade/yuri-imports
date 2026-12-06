import { and, eq, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import {
  db,
  inventoryMinasBalancesTable,
  inventoryMotoboyBalancesTable,
  inventorySantaCatarinaBalancesTable,
  ordersTable,
  productStockReservationsTable,
  productsTable,
} from "@workspace/db";
import crypto from "crypto";
import { customerStockQtyForProduct, customerStockTotals } from "./customer-visible-stock";
import { isValidCpf } from "./freight-data-error";
import {
  applyInventoryDebitToHold,
  applyInventoryRestoreToHold,
  debitQuantitiesForReservations,
  pageStockRunningTake,
  restoreItemForReservation,
  resizeReservationToQuantity,
  pageStockFree,
  pageStockTotals,
  reservationOpenQuantity,
  cappedUnpaidReservation,
  isPlausibleEmail,
  isPlausiblePhone,
  normalizedCpf,
  reservationExpiresAt,
  sentPriceMatchesLine,
  unitPriceForOrderLine,
  type PageStockCommitLine,
  type PageStockReservationView,
} from "./page-stock-logic";

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class PageStockPriceChangedError extends Error {
  readonly items: Array<{ id: string; name: string; sentPrice: number; currentPrice: number }>;

  constructor(items: Array<{ id: string; name: string; sentPrice: number; currentPrice: number }>) {
    super("Os preços do carrinho foram atualizados.");
    this.name = "PageStockPriceChangedError";
    this.items = items;
  }
}

const PHYSICAL_CACHE_MS = 8_000;
let physicalCache: { at: number; totals: Map<string, number> } | null = null;

/** Mesma soma da promo "até durar o estoque": Motoboy + Minas + Santa Catarina. */
async function physicalTotals(executor: Pick<typeof db, "select">) {
  const [motoboyRows, minasRows, santaCatarinaRows] = await Promise.all([
    executor.select({
      productId: inventoryMotoboyBalancesTable.productId,
      quantity: inventoryMotoboyBalancesTable.quantity,
    }).from(inventoryMotoboyBalancesTable),
    executor.select({
      productId: inventoryMinasBalancesTable.productId,
      quantity: inventoryMinasBalancesTable.quantity,
    }).from(inventoryMinasBalancesTable),
    executor.select({
      productId: inventorySantaCatarinaBalancesTable.productId,
      quantity: inventorySantaCatarinaBalancesTable.quantity,
    }).from(inventorySantaCatarinaBalancesTable),
  ]);
  return customerStockTotals([...motoboyRows, ...minasRows, ...santaCatarinaRows]);
}

export async function loadPageStockViews(
  productIds: string[],
  now = new Date(),
): Promise<Map<string, { available: number; reserved: number }>> {
  const ids = [...new Set(productIds.map((id) => String(id || "").trim()).filter(Boolean))];
  const result = new Map<string, { available: number; reserved: number }>();
  if (ids.length === 0) return result;

  const nowMs = Date.now();
  const physical = physicalCache && nowMs - physicalCache.at < PHYSICAL_CACHE_MS
    ? physicalCache.totals
    : await physicalTotals(db);
  if (!physicalCache || physicalCache.totals !== physical) {
    physicalCache = { at: nowMs, totals: physical };
  }
  const rows = await db
    .select({
      productId: productStockReservationsTable.productId,
      quantity: productStockReservationsTable.quantity,
      settledQuantity: productStockReservationsTable.settledQuantity,
      heldUntilDebit: productStockReservationsTable.heldUntilDebit,
      expiresAt: productStockReservationsTable.expiresAt,
      releasedAt: productStockReservationsTable.releasedAt,
    })
    .from(productStockReservationsTable)
    .where(and(
      inArray(productStockReservationsTable.productId, ids),
      isNull(productStockReservationsTable.releasedAt),
      or(
        eq(productStockReservationsTable.heldUntilDebit, true),
        gt(productStockReservationsTable.expiresAt, now),
      ),
    ));

  const grouped = new Map<string, PageStockReservationView[]>();
  for (const row of rows) {
    const key = String(row.productId || "").trim().toLowerCase();
    if (!key) continue;
    const list = grouped.get(key) ?? [];
    list.push({
      quantity: row.quantity,
      settledQuantity: row.settledQuantity,
      heldUntilDebit: row.heldUntilDebit,
      expiresAt: row.expiresAt,
      releasedAt: null,
    });
    grouped.set(key, list);
  }

  for (const id of ids) {
    const view = pageStockTotals(
      customerStockQtyForProduct(physical, id),
      grouped.get(id.toLowerCase()) ?? [],
      now,
    );
    result.set(id, view);
    result.set(id.toLowerCase(), view);
  }
  return result;
}

/** Reserva ainda aberta deste pedido, por produto. A edição soma de volta para não cobrar o próprio hold. */
export async function openPageStockHeldByOrder(orderId: string, now = new Date()): Promise<Map<string, number>> {
  const id = String(orderId || "").trim();
  const held = new Map<string, number>();
  if (!id) return held;
  const rows = await db
    .select({
      productId: productStockReservationsTable.productId,
      quantity: productStockReservationsTable.quantity,
      settledQuantity: productStockReservationsTable.settledQuantity,
      heldUntilDebit: productStockReservationsTable.heldUntilDebit,
      expiresAt: productStockReservationsTable.expiresAt,
      releasedAt: productStockReservationsTable.releasedAt,
    })
    .from(productStockReservationsTable)
    .where(eq(productStockReservationsTable.orderId, id));
  for (const row of rows) {
    const open = reservationOpenQuantity(row, now);
    if (open <= 0) continue;
    const key = String(row.productId || "").trim().toLowerCase();
    if (!key) continue;
    held.set(key, (held.get(key) ?? 0) + open);
  }
  return held;
}

let lastPageStockSweepAt = 0;

/** No máximo uma limpeza por minuto neste processo. A consulta já ignora vencidas. */
export function schedulePageStockSweep(): void {
  const now = Date.now();
  if (now - lastPageStockSweepAt < 60_000) return;
  lastPageStockSweepAt = now;
  void sweepExpiredPageStockReservations(new Date(now)).catch((err) => {
    console.error("[page-stock] limpeza de reservas vencidas", err);
  });
}

/** Marca vencidas. Não mexe no pedido. */
export async function sweepExpiredPageStockReservations(now = new Date()): Promise<void> {
  await db
    .update(productStockReservationsTable)
    .set({ releasedAt: now, releaseReason: "expired", clientIp: null })
    .where(and(
      isNull(productStockReservationsTable.releasedAt),
      eq(productStockReservationsTable.heldUntilDebit, false),
      lte(productStockReservationsTable.expiresAt, now),
    ));
}

/**
 * Solta a reserva do pedido. Não altera `orders` e não baixa estoque.
 * Cancelado ou estornado: a quantidade volta ao disponível se o depósito ainda não baixou.
 */
export async function releasePageStockReservations(
  orderId: string,
  reason: "cancelled",
): Promise<void> {
  const id = String(orderId || "").trim();
  if (!id) return;
  try {
    await db
      .update(productStockReservationsTable)
      .set({ releasedAt: new Date(), releaseReason: reason, heldUntilDebit: false })
      .where(and(
        eq(productStockReservationsTable.orderId, id),
        isNull(productStockReservationsTable.releasedAt),
      ));
  } catch (err) {
    console.error("[page-stock] falha ao soltar reserva", id, reason, err);
  }
}

/**
 * Pedido pago: segura as linhas que já existem, sem prazo, até a baixa.
 * Não cria reserva. Pedido antigo sem linha fica de fora.
 */
export async function holdPageStockUntilDebit(orderId: string): Promise<void> {
  const id = String(orderId || "").trim();
  if (!id) return;
  try {
    await db
      .update(productStockReservationsTable)
      .set({ heldUntilDebit: true, releasedAt: null, releaseReason: null })
      .where(and(
        eq(productStockReservationsTable.orderId, id),
        lt(productStockReservationsTable.settledQuantity, productStockReservationsTable.quantity),
        or(
          isNull(productStockReservationsTable.releasedAt),
          eq(productStockReservationsTable.releaseReason, "expired"),
          eq(productStockReservationsTable.releaseReason, "cancelled"),
        ),
      ));
  } catch (err) {
    console.error("[page-stock] falha ao segurar reserva paga", id, err);
  }
}

/** Edição: a reserva acompanha a quantidade nova e não cresce. */
export async function syncPageStockReservationsToLines(
  orderId: string,
  lines: Array<{ id?: string; quantity?: number }>,
): Promise<void> {
  const id = String(orderId || "").trim();
  if (!id) return;
  try {
    const rows = await db
      .select()
      .from(productStockReservationsTable)
      .where(eq(productStockReservationsTable.orderId, id));
    if (rows.length === 0) return;
    const qtyByProduct = new Map<string, number>();
    for (const line of lines) {
      const key = pageStockKey(String(line.id || ""));
      const qty = Math.trunc(Number(line.quantity));
      if (!key || !Number.isFinite(qty) || qty <= 0) continue;
      qtyByProduct.set(key, (qtyByProduct.get(key) ?? 0) + qty);
    }
    const now = new Date();
    for (const row of rows) {
      const nextQty = qtyByProduct.get(pageStockKey(row.productId)) ?? 0;
      const next = resizeReservationToQuantity(row, nextQty, now);
      if (
        next.quantity === row.quantity
        && next.settledQuantity === row.settledQuantity
        && next.releasedAt === row.releasedAt
        && next.releaseReason === row.releaseReason
        && next.heldUntilDebit === row.heldUntilDebit
      ) continue;
      await db.update(productStockReservationsTable).set({
        quantity: Math.max(0, Math.trunc(Number(next.quantity)) || 0),
        settledQuantity: next.settledQuantity ?? 0,
        heldUntilDebit: next.heldUntilDebit === true,
        releasedAt: next.releasedAt ?? null,
        releaseReason: next.releaseReason ?? null,
      }).where(eq(productStockReservationsTable.id, row.id));
    }
  } catch (err) {
    console.error("[page-stock] falha ao alinhar reserva com a edição", id, err);
  }
}

function pageStockKey(productId: string): string {
  return String(productId || "").trim().toLowerCase();
}

async function orderLineProductIds(
  orderId: string,
  exec: { select: typeof db.select },
): Promise<string[]> {
  const rows = await exec
    .select({ products: ordersTable.products })
    .from(ordersTable)
    .where(eq(ordersTable.id, orderId))
    .limit(1);
  const raw = rows[0]?.products;
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map((item) => String((item as { id?: string } | null)?.id || "").trim())
    .filter(Boolean);
}

/**
 * Abaixa ou devolve só a conta da vitrine, na mesma quantidade do movimento do depósito.
 * Sem linha de reserva, não faz nada.
 */
export async function settlePageStockForInventoryMove(
  orderId: string,
  items: Array<{ productId: string; quantity: number; sourceProductId?: string | null; fallbackProductId?: string | null }>,
  direction: "debit" | "restore",
  exec: { select: typeof db.select; update: typeof db.update } = db,
  strict = false,
): Promise<void> {
  const id = String(orderId || "").trim();
  if (!id || items.length === 0) return;
  try {
    const rows = await exec
      .select()
      .from(productStockReservationsTable)
      .where(eq(productStockReservationsTable.orderId, id));
    if (rows.length === 0) return;

    const orderIds = direction === "restore" ? await orderLineProductIds(id, exec) : [];
    const linked = direction === "restore"
      ? items.map((item) => restoreItemForReservation(item, rows, orderIds))
      : items;
    const qtyByProduct = debitQuantitiesForReservations(rows, linked);

    const now = new Date();
    for (const row of rows) {
      const move = qtyByProduct.get(pageStockKey(row.productId)) ?? 0;
      if (move <= 0) continue;
      const next = direction === "debit"
        ? applyInventoryDebitToHold(row, move, now)
        : applyInventoryRestoreToHold(row, move);
      if (
        next.settledQuantity === row.settledQuantity
        && next.releasedAt === row.releasedAt
        && next.releaseReason === row.releaseReason
        && next.heldUntilDebit === row.heldUntilDebit
      ) continue;
      await exec
        .update(productStockReservationsTable)
        .set({
          settledQuantity: next.settledQuantity ?? 0,
          heldUntilDebit: next.heldUntilDebit === true,
          releasedAt: next.releasedAt ?? null,
          releaseReason: next.releaseReason ?? null,
          ...(next.releaseReason === "debited" ? { clientIp: null } : {}),
        })
        .where(eq(productStockReservationsTable.id, row.id));
    }
  } catch (err) {
    if (strict) throw err;
    console.error("[page-stock] falha ao alinhar reserva com a baixa", id, direction, err);
  }
}

/**
 * Dentro da transação do pedido: trava o produto, decide o preço e grava a reserva.
 * Disponível 0 não recusa o pedido. Preço diferente do que o cliente mandou aborta sem gravar.
 */
export async function reservePageStockInTransaction(
  tx: DbTx,
  orderId: string,
  lines: PageStockCommitLine[],
  now = new Date(),
  customer?: { document?: string | null; phone?: string | null; email?: string | null; clientIp?: string | null } | null,
): Promise<void> {
  const ids = [...new Set(lines.map((line) => String(line.productId || "").trim()).filter(Boolean))].sort();
  if (ids.length === 0) return;

  const placeholders = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  await tx.execute(sql`SELECT id FROM products WHERE id IN (${placeholders}) FOR UPDATE`);

  const products = await tx.select().from(productsTable).where(inArray(productsTable.id, ids));
  const byId = new Map(products.map((product) => [product.id, product]));
  const flaggedIds = products.filter((product) => product.showPageStock === true).map((product) => product.id);
  if (flaggedIds.length === 0) return;

  const physical = await physicalTotals(tx);
  const openRows = await tx
    .select({
      orderId: productStockReservationsTable.orderId,
      productId: productStockReservationsTable.productId,
      quantity: productStockReservationsTable.quantity,
      settledQuantity: productStockReservationsTable.settledQuantity,
      heldUntilDebit: productStockReservationsTable.heldUntilDebit,
      clientIp: productStockReservationsTable.clientIp,
      expiresAt: productStockReservationsTable.expiresAt,
      releasedAt: productStockReservationsTable.releasedAt,
    })
    .from(productStockReservationsTable)
    .where(and(
      inArray(productStockReservationsTable.productId, flaggedIds),
      isNull(productStockReservationsTable.releasedAt),
      or(
        eq(productStockReservationsTable.heldUntilDebit, true),
        gt(productStockReservationsTable.expiresAt, now),
      ),
    ));

  const grouped = new Map<string, PageStockReservationView[]>();
  for (const row of openRows) {
    const key = String(row.productId || "").trim().toLowerCase();
    const list = grouped.get(key) ?? [];
    list.push({
      quantity: row.quantity,
      settledQuantity: row.settledQuantity,
      heldUntilDebit: row.heldUntilDebit,
      expiresAt: row.expiresAt,
      releasedAt: null,
    });
    grouped.set(key, list);
  }

  const stockLeft = new Map<string, number>();
  const availableOf = (productId: string) => {
    const key = productId.toLowerCase();
    if (!stockLeft.has(key)) {
      stockLeft.set(key, pageStockTotals(
        customerStockQtyForProduct(physical, productId),
        grouped.get(key) ?? [],
        now,
      ).available);
    }
    return stockLeft.get(key) ?? 0;
  };

  const buyerCpf = normalizedCpf(customer?.document);
  const buyerIp = String(customer?.clientIp || "").trim();
  const identityOk = isValidCpf(buyerCpf) && isPlausiblePhone(customer?.phone) && isPlausibleEmail(customer?.email) && buyerIp.length > 0;
  const orderIds = [...new Set(openRows.map((row) => String(row.orderId || "").trim()).filter(Boolean))];
  const customers = !identityOk || orderIds.length === 0 ? [] : await tx
    .select({
      id: ordersTable.id,
      clientDocument: ordersTable.clientDocument,
    })
    .from(ordersTable)
    .where(inArray(ordersTable.id, orderIds));
  const cpfByOrder = new Map(customers.map((row) => [row.id, normalizedCpf(row.clientDocument)]));

  const mismatches: Array<{ id: string; name: string; sentPrice: number; currentPrice: number }> = [];
  const holds: Array<{ productId: string; quantity: number }> = [];
  const reservedByProduct = new Map<string, number>();
  let reservedThisOrder = 0;
  for (const line of lines) {
    const product = byId.get(line.productId);
    if (!product || product.showPageStock !== true) continue;
    const available = availableOf(line.productId);
    const key = line.productId.toLowerCase();
    const productRows = openRows.filter((row) => String(row.productId || "").trim().toLowerCase() === key);
    const unpaidReserved = productRows.reduce((sum, row) => {
      if (row.heldUntilDebit) return sum;
      return sum + Math.max(0, Math.trunc(Number(row.quantity)) - Math.trunc(Number(row.settledQuantity) || 0));
    }, 0);
    const unpaidRows = productRows.filter((row) => row.heldUntilDebit !== true);
    const cpfOrders = new Set(unpaidRows.filter((row) => cpfByOrder.get(String(row.orderId || "")) === buyerCpf).map((row) => String(row.orderId || ""))).size;
    const ipOrders = new Set(unpaidRows.filter((row) => String(row.clientIp || "").trim() === buyerIp && buyerIp).map((row) => String(row.orderId || ""))).size;
    const paidReserved = productRows.reduce((sum, row) => {
      if (!row.heldUntilDebit) return sum;
      return sum + Math.max(0, Math.trunc(Number(row.quantity)) - Math.trunc(Number(row.settledQuantity) || 0));
    }, 0);
    const physicalQty = customerStockQtyForProduct(physical, line.productId);
    const free = pageStockFree(physicalQty, paidReserved);
    const reservedThisProduct = reservedByProduct.get(key) ?? 0;
    const reserved = cappedUnpaidReservation({
      requested: line.quantity,
      available,
      free,
      unpaidReserved,
      reservedThisOrder,
      reservedThisProduct,
      identityOk,
      cpfActiveOrders: cpfOrders,
      ipActiveOrders: ipOrders,
    });
    reservedThisOrder += reserved;
    reservedByProduct.set(key, reservedThisProduct + reserved);
    if (!line.skipPriceCheck) {
      const expected = unitPriceForOrderLine(product, line.quantity, available, now);
      const mixed = product.showPageStock === true && available > 0 && line.quantity > available
        && pageStockPromoStillMixed(product, now);
      if (!sentPriceMatchesLine(Number(line.unitPrice), expected, mixed)) {
        mismatches.push({
          id: line.productId,
          name: line.name || product.name,
          sentPrice: Number(line.unitPrice),
          currentPrice: expected,
        });
      }
    }
    const taken = pageStockRunningTake(product, line.quantity, available, now);
    stockLeft.set(line.productId.toLowerCase(), Math.max(0, available - taken));
    if (reserved > 0) {
      const existing = holds.find((hold) => hold.productId === line.productId);
      if (existing) existing.quantity += reserved;
      else holds.push({ productId: line.productId, quantity: reserved });
    }
  }
  if (mismatches.length > 0) throw new PageStockPriceChangedError(mismatches);
  if (holds.length === 0) return;

  const expiresAt = reservationExpiresAt(now);
  await tx.insert(productStockReservationsTable).values(holds.map((hold) => ({
    id: crypto.randomBytes(8).toString("hex"),
    orderId,
    productId: hold.productId,
    quantity: hold.quantity,
    expiresAt,
    clientIp: buyerIp || null,
  })));
}

function pageStockPromoStillMixed(product: {
  price: string | number;
  promoPrice?: string | number | null;
  promoEndsAt?: Date | string | null;
  promoUntilStock?: boolean | null;
  promoStockLeft?: number | null;
}, now: Date): boolean {
  const regular = Number(product.price || 0);
  const promo = product.promoPrice == null ? null : Number(product.promoPrice);
  if (!Number.isFinite(promo) || promo == null || promo <= 0 || promo === regular) return false;
  return unitPriceForOrderLine({ ...product, showPageStock: false }, 1, null, now) === promo;
}
