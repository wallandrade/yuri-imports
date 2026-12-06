import { and, eq, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import {
  db,
  inventoryMinasBalancesTable,
  inventoryMotoboyBalancesTable,
  inventorySantaCatarinaBalancesTable,
  productStockReservationsTable,
  productsTable,
} from "@workspace/db";
import crypto from "crypto";
import { customerStockQtyForProduct, customerStockTotals } from "./customer-visible-stock";
import {
  applyInventoryDebitToHold,
  applyInventoryRestoreToHold,
  pageStockTotals,
  quantitiesToReserve,
  reservationExpiresAt,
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

  const physical = await physicalTotals(db);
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
    .set({ releasedAt: now, releaseReason: "expired" })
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

function pageStockKey(productId: string): string {
  return String(productId || "").trim().toLowerCase();
}

/**
 * Abaixa ou devolve só a conta da vitrine, na mesma quantidade do movimento do depósito.
 * Sem linha de reserva, não faz nada.
 */
export async function settlePageStockForInventoryMove(
  orderId: string,
  items: Array<{ productId: string; quantity: number }>,
  direction: "debit" | "restore",
): Promise<void> {
  const id = String(orderId || "").trim();
  if (!id || items.length === 0) return;
  try {
    const rows = await db
      .select()
      .from(productStockReservationsTable)
      .where(eq(productStockReservationsTable.orderId, id));
    if (rows.length === 0) return;

    const qtyByProduct = new Map<string, number>();
    for (const item of items) {
      const key = pageStockKey(item.productId);
      const qty = Math.trunc(Number(item.quantity));
      if (!key || !Number.isFinite(qty) || qty <= 0) continue;
      qtyByProduct.set(key, (qtyByProduct.get(key) ?? 0) + qty);
    }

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
      await db
        .update(productStockReservationsTable)
        .set({
          settledQuantity: next.settledQuantity ?? 0,
          heldUntilDebit: next.heldUntilDebit === true,
          releasedAt: next.releasedAt ?? null,
          releaseReason: next.releaseReason ?? null,
        })
        .where(eq(productStockReservationsTable.id, row.id));
    }
  } catch (err) {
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
      productId: productStockReservationsTable.productId,
      quantity: productStockReservationsTable.quantity,
      settledQuantity: productStockReservationsTable.settledQuantity,
      heldUntilDebit: productStockReservationsTable.heldUntilDebit,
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

  const availableOf = (productId: string) => pageStockTotals(
    customerStockQtyForProduct(physical, productId),
    grouped.get(productId.toLowerCase()) ?? [],
    now,
  ).available;

  const mismatches: Array<{ id: string; name: string; sentPrice: number; currentPrice: number }> = [];
  for (const line of lines) {
    const product = byId.get(line.productId);
    if (!product || product.showPageStock !== true || line.skipPriceCheck) continue;
    const expected = unitPriceForOrderLine(product, line.quantity, availableOf(line.productId), now);
    if (Math.abs(Number(line.unitPrice) - expected) > 0.001) {
      mismatches.push({
        id: line.productId,
        name: line.name || product.name,
        sentPrice: Number(line.unitPrice),
        currentPrice: expected,
      });
    }
  }
  if (mismatches.length > 0) throw new PageStockPriceChangedError(mismatches);

  const holds = quantitiesToReserve(lines.map((line) => ({
    productId: line.productId,
    quantity: line.quantity,
    showPageStock: byId.get(line.productId)?.showPageStock === true,
  })));
  if (holds.length === 0) return;

  const expiresAt = reservationExpiresAt(now);
  await tx.insert(productStockReservationsTable).values(holds.map((hold) => ({
    id: crypto.randomBytes(8).toString("hex"),
    orderId,
    productId: hold.productId,
    quantity: hold.quantity,
    expiresAt,
  })));
}
