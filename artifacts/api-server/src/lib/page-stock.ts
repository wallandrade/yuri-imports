import { and, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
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
  pageStockTotals,
  quantitiesToReserve,
  reservationExpiresAt,
  unitPriceForOrderLine,
  type PageStockCommitLine,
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
      expiresAt: productStockReservationsTable.expiresAt,
      releasedAt: productStockReservationsTable.releasedAt,
    })
    .from(productStockReservationsTable)
    .where(and(
      inArray(productStockReservationsTable.productId, ids),
      isNull(productStockReservationsTable.releasedAt),
      gt(productStockReservationsTable.expiresAt, now),
    ));

  const grouped = new Map<string, Array<{ quantity: number; expiresAt: Date; releasedAt: null }>>();
  for (const row of rows) {
    const key = String(row.productId || "").trim().toLowerCase();
    if (!key) continue;
    const list = grouped.get(key) ?? [];
    list.push({ quantity: row.quantity, expiresAt: row.expiresAt, releasedAt: null });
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
      lte(productStockReservationsTable.expiresAt, now),
    ));
}

/**
 * Solta a reserva do pedido. Não altera `orders` e não baixa estoque.
 * Pago depois de 1h continua confirmando: esta função só corre depois do status.
 */
export async function releasePageStockReservations(
  orderId: string,
  reason: "paid" | "cancelled",
): Promise<void> {
  const id = String(orderId || "").trim();
  if (!id) return;
  try {
    await db
      .update(productStockReservationsTable)
      .set({ releasedAt: new Date(), releaseReason: reason })
      .where(and(
        eq(productStockReservationsTable.orderId, id),
        isNull(productStockReservationsTable.releasedAt),
      ));
  } catch (err) {
    console.error("[page-stock] falha ao soltar reserva", id, reason, err);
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
      expiresAt: productStockReservationsTable.expiresAt,
      releasedAt: productStockReservationsTable.releasedAt,
    })
    .from(productStockReservationsTable)
    .where(and(
      inArray(productStockReservationsTable.productId, flaggedIds),
      isNull(productStockReservationsTable.releasedAt),
      gt(productStockReservationsTable.expiresAt, now),
    ));

  const grouped = new Map<string, Array<{ quantity: number; expiresAt: Date; releasedAt: null }>>();
  for (const row of openRows) {
    const key = String(row.productId || "").trim().toLowerCase();
    const list = grouped.get(key) ?? [];
    list.push({ quantity: row.quantity, expiresAt: row.expiresAt, releasedAt: null });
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
