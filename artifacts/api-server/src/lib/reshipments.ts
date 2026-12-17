import crypto from "crypto";
import { allocateShippingSlot, releaseShippingSlot } from "./shipping-queue-allocator";
import { scheduleInventoryChangedNotify } from "./inventory-sync";
import {
  collectStockLookupIds,
  mapInventoryBalanceRows,
  normalizeProductId,
  pickDebitProductId,
  remapInventoryItem,
  resolveProductName,
} from "./inventory-catalog";
import { fetchCatalogIndex, loadCatalogContext, enrichNameMapWithLegacyOrders } from "./inventory-resolve";
import { inventoryBrtRange } from "./inventory-date-range";
import {
  collectOrderIdsFromInventoryReason,
  rewriteInventoryReasonWithOrderNumbers,
} from "./inventory-movement-reason";
import { RESHIPMENT_SEND_DEBITS_INVENTORY } from "./reshipment-send-debit-logic";
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import {
  db,
  pool,
  inventoryBalancesTable,
  inventoryMovementsTable,
  inventoryMotoboyBalancesTable,
  inventoryMotoboyMovementsTable,
  inventoryMinasBalancesTable,
  inventoryMinasMovementsTable,
  inventorySantaCatarinaBalancesTable,
  inventorySantaCatarinaMovementsTable,
  manualReshipmentsTable,
  ordersTable,
  productsTable,
  reshipmentsTable,
  supportTicketsTable,
} from "@workspace/db";
import { mysqlAffectedRows } from "./mysql-affected-rows";
import { normalizeStoredClientDocument } from "./related-shipments";
import { queueReportanaOrderSync } from "./reportana";

export type ReshipmentStatus =
  | "reenvio_aguardando_estoque"
  | "reenvio_pronto_para_envio"
  | "reenvio_resolvido_sem_entrada"
  | "reenvio_enviado";

type OrderProductInput = {
  id?: string;
  name?: string;
  quantity?: number;
};

type ReshipmentProduct = {
  id: string;
  name: string;
  quantity: number;
  fallbackId?: string | null;
};

export type ReshipmentSource = "support" | "manual";

function toProducts(raw: unknown): ReshipmentProduct[] {
  const list = Array.isArray(raw)
    ? (raw as OrderProductInput[])
    : typeof raw === "string"
      ? (() => {
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? (parsed as OrderProductInput[]) : [];
          } catch {
            return [];
          }
        })()
      : [];

  return list
    .map((item) => ({
      id: String(item?.id || "").trim(),
      name: String(item?.name || "Produto").trim() || "Produto",
      quantity: Number(item?.quantity) || 0,
    }))
    .filter((item) => item.id && item.quantity > 0);
}

async function resolveReshipmentProducts(raw: unknown): Promise<ReshipmentProduct[]> {
  const items = toProducts(raw);
  if (items.length === 0) return [];
  const index = await fetchCatalogIndex();
  return items.map((item) => {
    const remapped = remapInventoryItem(index, item.id, item.name);
    return {
      id: remapped.productId || item.id,
      name: remapped.productName,
      quantity: item.quantity,
      fallbackId: remapped.fallbackProductId,
    };
  }).filter((item) => item.id && item.quantity > 0);
}

function mapQtyFromIds(map: Map<string, number>, ...ids: Array<string | null | undefined>): number {
  let total = 0;
  const seen = new Set<string>();
  for (const id of ids) {
    const key = String(id || "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    total += map.get(key) || 0;
  }
  return total;
}

function pickReshipmentDebit(
  items: ReshipmentProduct[],
  stock: Map<string, number>,
): { ok: boolean; items: ReshipmentProduct[]; missing: string[] } {
  const next: ReshipmentProduct[] = [];
  const missing: string[] = [];
  for (const item of items) {
    const picked = pickDebitProductId(item.id, item.fallbackId, item.quantity, stock);
    if (picked.available < item.quantity) {
      missing.push(item.name);
      continue;
    }
    next.push({ ...item, id: picked.productId });
  }
  return { ok: missing.length === 0, items: next, missing };
}

async function getStockMap(productIds: string[]): Promise<Map<string, number>> {
  if (productIds.length === 0) return new Map();
  const rows = await db
    .select({ productId: inventoryBalancesTable.productId, quantity: inventoryBalancesTable.quantity })
    .from(inventoryBalancesTable)
    .where(inArray(inventoryBalancesTable.productId, productIds));

  return new Map(rows.map((row) => [row.productId, Number(row.quantity) || 0]));
}

function hasEnoughStock(items: ReshipmentProduct[], stockByProduct: Map<string, number>): boolean {
  return items.every((item) => (stockByProduct.get(item.id) || 0) >= item.quantity);
}

export type InventoryWriter = Pick<typeof db, "select" | "insert" | "update">;

export type InventoryEntryNotice = {
  pool: "motoboy" | "minas" | "santa_catarina";
  productId: string;
  movementId: string;
  quantityDelta: number;
  reason: string | null;
  referenceId: string | null;
};

/** A baixa atômica não cabe no saldo atual. A transação da troca precisa abortar. */
export class InventoryBalanceShortError extends Error {
  constructor() {
    super("Saldo insuficiente no depósito.");
    this.name = "InventoryBalanceShortError";
  }
}

type BalanceTable =
  | typeof inventoryBalancesTable
  | typeof inventoryMotoboyBalancesTable
  | typeof inventoryMinasBalancesTable
  | typeof inventorySantaCatarinaBalancesTable;

/**
 * Soma no valor que está na linha, sem SELECT prévio.
 * Na saída, a cláusula exige saldo suficiente. affectedRows 0 aborta.
 * Quem não pede atômico continua na leitura com teto em zero.
 */
async function changeBalanceAtomic(
  table: BalanceTable,
  productId: string,
  delta: number,
  exec: InventoryWriter,
): Promise<void> {
  const qty = Math.trunc(Number(delta) || 0);
  if (qty === 0) return;
  if (qty > 0) {
    const updated = await exec
      .update(table)
      .set({
        quantity: sql`${table.quantity} + ${qty}`,
        updatedAt: new Date(),
      })
      .where(eq(table.productId, productId));
    if (mysqlAffectedRows(updated) === 1) return;
    await exec.insert(table).values({
      productId,
      quantity: qty,
      updatedAt: new Date(),
    });
    return;
  }
  const updated = await exec
    .update(table)
    .set({
      quantity: sql`${table.quantity} + ${qty}`,
      updatedAt: new Date(),
    })
    .where(and(eq(table.productId, productId), gte(table.quantity, -qty)));
  if (mysqlAffectedRows(updated) !== 1) throw new InventoryBalanceShortError();
}

async function changeBalance(productId: string, delta: number, exec: InventoryWriter = db, atomic = false): Promise<void> {
  if (atomic) {
    await changeBalanceAtomic(inventoryBalancesTable, productId, delta, exec);
    return;
  }
  const currentRows = await exec
    .select({ quantity: inventoryBalancesTable.quantity })
    .from(inventoryBalancesTable)
    .where(eq(inventoryBalancesTable.productId, productId))
    .limit(1);

  const current = Number(currentRows[0]?.quantity || 0);
  const next = Math.max(0, current + delta);

  if (!currentRows[0]) {
    await exec.insert(inventoryBalancesTable).values({
      productId,
      quantity: next,
      updatedAt: new Date(),
    });
    return;
  }

  await exec
    .update(inventoryBalancesTable)
    .set({ quantity: next, updatedAt: new Date() })
    .where(eq(inventoryBalancesTable.productId, productId));
}

async function reserveForReshipment(reshipmentId: string, items: ReshipmentProduct[]): Promise<void> {
  for (const item of items) {
    // Reservation is now a planning marker only; stock is debited when sent.
    await db.insert(inventoryMovementsTable).values({
      id: crypto.randomBytes(8).toString("hex"),
      productId: item.id,
      type: "reservation",
      quantity: -item.quantity,
      reason: `Reserva para reenvio ${reshipmentId}`,
      referenceId: reshipmentId,
      createdAt: new Date(),
    });
  }
}

export async function ensureReshipmentReservation(params: {
  id: string;
  source: ReshipmentSource;
}): Promise<{ ok: boolean; notFound?: boolean; invalidProducts?: boolean; missingProducts: string[] }> {
  const rows = params.source === "support"
    ? await db
        .select({
          productsSnapshot: reshipmentsTable.productsSnapshot,
          orderProducts: ordersTable.products,
        })
        .from(reshipmentsTable)
        .leftJoin(ordersTable, eq(ordersTable.id, reshipmentsTable.orderId))
        .where(eq(reshipmentsTable.id, params.id))
        .limit(1)
    : await db
        .select({ productsSnapshot: manualReshipmentsTable.productsSnapshot })
        .from(manualReshipmentsTable)
        .where(eq(manualReshipmentsTable.id, params.id))
        .limit(1);

  if (!rows[0]) {
    return { ok: false, notFound: true, missingProducts: [] };
  }

  const items = await resolveReshipmentProducts(
    params.source === "support"
      ? (rows[0] as { orderProducts?: unknown; productsSnapshot?: unknown }).orderProducts ?? rows[0].productsSnapshot
      : rows[0].productsSnapshot,
  );
  if (items.length === 0) {
    return { ok: false, invalidProducts: true, missingProducts: [] };
  }

  const reservationRows = await db
    .select({ productId: inventoryMovementsTable.productId, quantity: inventoryMovementsTable.quantity })
    .from(inventoryMovementsTable)
    .where(and(
      eq(inventoryMovementsTable.referenceId, params.id),
      eq(inventoryMovementsTable.type, "reservation"),
    ));

  const reservedByProduct = new Map<string, number>();
  for (const row of reservationRows) {
    const productId = String(row.productId || "").trim();
    if (!productId) continue;
    const qty = Math.max(0, -Number(row.quantity || 0));
    reservedByProduct.set(productId, (reservedByProduct.get(productId) || 0) + qty);
  }

  const remainingItems = items
    .map((item) => ({
      ...item,
      quantity: Math.max(0, item.quantity - mapQtyFromIds(reservedByProduct, item.id, item.fallbackId)),
    }))
    .filter((item) => item.quantity > 0);

  if (remainingItems.length === 0) {
    return { ok: true, missingProducts: [] };
  }

  const stockByProduct = await getStockMap(collectStockLookupIds(
    remainingItems.map((item) => ({ productId: item.id, fallbackProductId: item.fallbackId })),
  ));
  const missingProducts = pickReshipmentDebit(remainingItems, stockByProduct).missing;

  if (missingProducts.length > 0) {
    return { ok: false, missingProducts };
  }

  // Keep this flow as stock validation only for "pronto para envio".
  return { ok: true, missingProducts: [] };
}

export { RESHIPMENT_SEND_DEBITS_INVENTORY };

export async function maybeDebitInventoryOnReshipmentSend(params: {
  id: string;
  source: ReshipmentSource;
  alreadySent: boolean;
}): Promise<{
  ok: boolean;
  notFound?: boolean;
  invalidProducts?: boolean;
  missingProducts: string[];
  debitedProducts: Array<{ productId: string; productName: string; quantity: number }>;
}> {
  if (params.alreadySent || !RESHIPMENT_SEND_DEBITS_INVENTORY) {
    return { ok: true, missingProducts: [], debitedProducts: [] };
  }
  return ensureReshipmentSendDebit({ id: params.id, source: params.source });
}

export async function ensureReshipmentSendDebit(params: {
  id: string;
  source: ReshipmentSource;
}): Promise<{
  ok: boolean;
  notFound?: boolean;
  invalidProducts?: boolean;
  missingProducts: string[];
  debitedProducts: Array<{ productId: string; productName: string; quantity: number }>;
}> {
  const rows = params.source === "support"
    ? await db
        .select({
          productsSnapshot: reshipmentsTable.productsSnapshot,
          orderProducts: ordersTable.products,
        })
        .from(reshipmentsTable)
        .leftJoin(ordersTable, eq(ordersTable.id, reshipmentsTable.orderId))
        .where(eq(reshipmentsTable.id, params.id))
        .limit(1)
    : await db
        .select({ productsSnapshot: manualReshipmentsTable.productsSnapshot })
        .from(manualReshipmentsTable)
        .where(eq(manualReshipmentsTable.id, params.id))
        .limit(1);

  if (!rows[0]) {
    return { ok: false, notFound: true, missingProducts: [], debitedProducts: [] };
  }

  const items = await resolveReshipmentProducts(
    params.source === "support"
      ? (rows[0] as { orderProducts?: unknown; productsSnapshot?: unknown }).orderProducts ?? rows[0].productsSnapshot
      : rows[0].productsSnapshot,
  );
  if (items.length === 0) {
    return { ok: false, invalidProducts: true, missingProducts: [], debitedProducts: [] };
  }

  const movementRows = await db
    .select({
      productId: inventoryMovementsTable.productId,
      quantity: inventoryMovementsTable.quantity,
      type: inventoryMovementsTable.type,
      reason: inventoryMovementsTable.reason,
    })
    .from(inventoryMovementsTable)
    .where(and(
      eq(inventoryMovementsTable.referenceId, params.id),
      inArray(inventoryMovementsTable.type, ["exit", "entry"]),
    ));

  const netDebitedByProduct = new Map<string, number>();
  for (const row of movementRows) {
    const productId = String(row.productId || "").trim();
    if (!productId) continue;
    const qty = Number(row.quantity || 0);
    if (row.type === "exit" && qty < 0) {
      netDebitedByProduct.set(productId, (netDebitedByProduct.get(productId) || 0) + Math.abs(qty));
      continue;
    }
    const normalizedReason = String(row.reason || "").trim().toLowerCase();
    const isEstornoEntry = row.type === "entry" && qty > 0 && normalizedReason.startsWith("estorno de baixa do reenvio");
    if (isEstornoEntry) {
      netDebitedByProduct.set(productId, (netDebitedByProduct.get(productId) || 0) - qty);
    }
  }

  const remainingItems = items
    .map((item) => ({
      ...item,
      quantity: Math.max(0, item.quantity - Math.max(0, mapQtyFromIds(netDebitedByProduct, item.id, item.fallbackId))),
    }))
    .filter((item) => item.quantity > 0);

  if (remainingItems.length === 0) {
    return { ok: true, missingProducts: [], debitedProducts: [] };
  }

  const stockByProduct = await getStockMap(collectStockLookupIds(
    remainingItems.map((item) => ({ productId: item.id, fallbackProductId: item.fallbackId })),
  ));
  const debitPick = pickReshipmentDebit(remainingItems, stockByProduct);
  if (!debitPick.ok) {
    return { ok: false, missingProducts: debitPick.missing, debitedProducts: [] };
  }

  const debitedProducts: Array<{ productId: string; productName: string; quantity: number }> = [];
  for (const item of debitPick.items) {
    await registerInventoryEntry({
      productId: item.id,
      quantity: -item.quantity,
      reason: `Saída por envio do reenvio ${params.id}`,
      referenceId: params.id,
    });
    debitedProducts.push({ productId: item.id, productName: item.name, quantity: item.quantity });
  }

  return { ok: true, missingProducts: [], debitedProducts };
}

export async function ensureReshipmentSendReversal(params: {
  id: string;
  source: ReshipmentSource;
}): Promise<{
  ok: boolean;
  notFound?: boolean;
  invalidProducts?: boolean;
  restoredProducts: Array<{ productId: string; productName: string; quantity: number }>;
}> {
  const rows = params.source === "support"
    ? await db
        .select({
          productsSnapshot: reshipmentsTable.productsSnapshot,
          orderProducts: ordersTable.products,
        })
        .from(reshipmentsTable)
        .leftJoin(ordersTable, eq(ordersTable.id, reshipmentsTable.orderId))
        .where(eq(reshipmentsTable.id, params.id))
        .limit(1)
    : await db
        .select({ productsSnapshot: manualReshipmentsTable.productsSnapshot })
        .from(manualReshipmentsTable)
        .where(eq(manualReshipmentsTable.id, params.id))
        .limit(1);

  if (!rows[0]) {
    return { ok: false, notFound: true, restoredProducts: [] };
  }

  const items = await resolveReshipmentProducts(
    params.source === "support"
      ? (rows[0] as { orderProducts?: unknown; productsSnapshot?: unknown }).orderProducts ?? rows[0].productsSnapshot
      : rows[0].productsSnapshot,
  );

  if (items.length === 0) {
    return { ok: false, invalidProducts: true, restoredProducts: [] };
  }

  const movementRows = await db
    .select({
      productId: inventoryMovementsTable.productId,
      quantity: inventoryMovementsTable.quantity,
      type: inventoryMovementsTable.type,
      reason: inventoryMovementsTable.reason,
    })
    .from(inventoryMovementsTable)
    .where(and(
      eq(inventoryMovementsTable.referenceId, params.id),
      inArray(inventoryMovementsTable.type, ["exit", "entry"]),
    ));

  const netDebitedByProduct = new Map<string, number>();
  for (const row of movementRows) {
    const productId = String(row.productId || "").trim();
    if (!productId) continue;
    const qty = Number(row.quantity || 0);
    if (row.type === "exit" && qty < 0) {
      netDebitedByProduct.set(productId, (netDebitedByProduct.get(productId) || 0) + Math.abs(qty));
      continue;
    }
    const normalizedReason = String(row.reason || "").trim().toLowerCase();
    const isEstornoEntry = row.type === "entry" && qty > 0 && normalizedReason.startsWith("estorno de baixa do reenvio");
    if (isEstornoEntry) {
      netDebitedByProduct.set(productId, (netDebitedByProduct.get(productId) || 0) - qty);
    }
  }

  const restoredProducts: Array<{ productId: string; productName: string; quantity: number }> = [];

  for (const item of items) {
    const ids = [item.id, item.fallbackId].filter(Boolean) as string[];
    for (const productId of [...new Set(ids)]) {
      const netDebited = Math.max(0, netDebitedByProduct.get(productId) || 0);
      if (netDebited <= 0) continue;
      await registerInventoryEntry({
        productId,
        quantity: netDebited,
        reason: `Estorno de baixa do reenvio ${params.id}`,
        referenceId: params.id,
      });
      restoredProducts.push({ productId, productName: item.name, quantity: netDebited });
    }
  }

  return { ok: true, restoredProducts };
}

export async function createOrRefreshReshipment(params: {
  orderId: string;
  supportTicketId: string;
  productsRaw: unknown;
  resolvedReason?: string;
}): Promise<{ id: string; status: ReshipmentStatus; missingProducts: string[] }> {
  const items = await resolveReshipmentProducts(params.productsRaw);
  const id = crypto.randomBytes(8).toString("hex");

  if (items.length === 0) {
    throw new Error("Pedido não possui itens válidos para reenvio.");
  }

  const productIds = Array.from(new Set(items.map((item) => item.id)));

  const existingProductRows = await db
    .select({ id: productsTable.id })
    .from(productsTable)
    .where(inArray(productsTable.id, productIds));

  const existingProductIds = new Set(existingProductRows.map((row) => row.id));
  const validItems = items.filter((item) => existingProductIds.has(item.id));

  if (validItems.length === 0) {
    throw new Error("Itens do pedido não existem no catálogo de produtos.");
  }

  const existingRows = await db
    .select({ id: reshipmentsTable.id, status: reshipmentsTable.status })
    .from(reshipmentsTable)
    .where(eq(reshipmentsTable.orderId, params.orderId))
    .limit(1);

  const stockByProduct = await getStockMap(collectStockLookupIds(
    validItems.map((item) => ({ productId: item.id, fallbackProductId: item.fallbackId })),
  ));
  const enoughNow = pickReshipmentDebit(validItems, stockByProduct).ok;
  const keepAwaiting = existingRows[0]?.status === "reenvio_aguardando_estoque";
  const nextStatus: ReshipmentStatus = keepAwaiting
    ? "reenvio_aguardando_estoque"
    : (enoughNow ? "reenvio_pronto_para_envio" : "reenvio_aguardando_estoque");

  const reshipmentId = existingRows[0]?.id || id;

  if (existingRows[0]) {
    await db
      .update(reshipmentsTable)
      .set({
        supportTicketId: params.supportTicketId,
        status: nextStatus,
        productsSnapshot: validItems,
        resolvedReason: params.resolvedReason || null,
        authorizedAt: new Date(),
        sentAt: null,
        updatedAt: new Date(),
      })
      .where(eq(reshipmentsTable.id, reshipmentId));
  } else {
    await db.insert(reshipmentsTable).values({
      id: reshipmentId,
      orderId: params.orderId,
      supportTicketId: params.supportTicketId,
      status: nextStatus,
      productsSnapshot: validItems,
      resolvedReason: params.resolvedReason || null,
      authorizedAt: new Date(),
      sentAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  const missingProducts = validItems
    .filter((item) => (stockByProduct.get(item.id) || 0) < item.quantity)
    .map((item) => item.name);

  return {
    id: reshipmentId,
    status: nextStatus,
    missingProducts,
  };
}

export type ReshipmentAddressOverride = {
  cep: string;
  street: string;
  number: string;
  complement?: string;
  neighborhood: string;
  city: string;
  state: string;
};

type PricedOrderProduct = {
  id: string;
  name: string;
  quantity: number;
  price: number;
  costPrice?: number;
  extraQuantity?: number;
  image?: string | null;
};

function toPricedProducts(raw: unknown): PricedOrderProduct[] {
  const list = Array.isArray(raw)
    ? (raw as Array<Record<string, unknown>>)
    : typeof raw === "string"
      ? (() => {
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
          } catch {
            return [];
          }
        })()
      : [];

  const merged = new Map<string, PricedOrderProduct>();
  for (const item of list) {
    const id = String(item?.id || "").trim();
    if (!id) continue;
    const quantity = Number(item?.quantity) || 0;
    if (quantity <= 0) continue;
    const name = String(item?.name || "Produto").trim() || "Produto";
    const price = Number(item?.price);
    const costPriceRaw = Number(item?.costPrice);
    const image = item?.image == null ? null : String(item.image);
    const existing = merged.get(id);
    if (existing) {
      existing.quantity += quantity;
      if (Number.isFinite(price) && price >= 0) existing.price = price;
      continue;
    }
    merged.set(id, {
      id,
      name,
      quantity,
      price: Number.isFinite(price) && price >= 0 ? price : 0,
      ...(Number.isFinite(costPriceRaw) ? { costPrice: costPriceRaw } : {}),
      ...(image ? { image } : {}),
    });
  }
  return Array.from(merged.values());
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Cria pedido filho (reenvio) a partir do pedido do chamado e coloca a fila
 * `reshipments` no filho — o pedido pai não recebe badge de reenvio novo.
 */
export async function createReshipmentChildOrder(params: {
  parentOrderId: string;
  supportTicketId: string;
  productsRaw: unknown;
  addressOverride?: ReshipmentAddressOverride | null;
}): Promise<{
  childOrderId: string;
  childOrderNumber: number | null;
  total: number;
  reshipment: { id: string; status: ReshipmentStatus; missingProducts: string[] };
}> {
  const parentRows = await db
    .select()
    .from(ordersTable)
    .where(eq(ordersTable.id, params.parentOrderId))
    .limit(1);

  const parent = parentRows[0];
  if (!parent) {
    throw new Error("Pedido do chamado não encontrado.");
  }

  const requested = toPricedProducts(params.productsRaw);
  if (requested.length === 0) {
    throw new Error("Informe ao menos um item válido para o reenvio.");
  }

  const productIds = Array.from(new Set(requested.map((item) => item.id)));
  const catalogRows = await db
    .select({
      id: productsTable.id,
      name: productsTable.name,
      price: productsTable.price,
      costPrice: productsTable.costPrice,
      promoPrice: productsTable.promoPrice,
      image: productsTable.image,
      isActive: productsTable.isActive,
    })
    .from(productsTable)
    .where(inArray(productsTable.id, productIds));

  type CatalogRow = {
    id: string;
    name: string;
    price: string | number | null;
    costPrice: string | number | null;
    promoPrice: string | number | null;
    image: string | null;
    isActive: boolean | null;
  };
  const catalogById = new Map<string, CatalogRow>(
    catalogRows.map((row) => [String(row.id), row as CatalogRow]),
  );
  const parentItems = toPricedProducts(parent.products);
  const parentQtyById = new Map(parentItems.map((item) => [item.id, item.quantity]));
  const parentPriceById = new Map(parentItems.map((item) => [item.id, item.price]));

  const childProducts: PricedOrderProduct[] = [];
  let billableSubtotal = 0;

  for (const item of requested) {
    const catalog = catalogById.get(item.id);
    if (!catalog) {
      throw new Error(`Produto inválido no reenvio: ${item.name || item.id}`);
    }

    const unitFromCatalog = Number(catalog.promoPrice ?? catalog.price);
    const unitPrice = item.price > 0
      ? item.price
      : (parentPriceById.get(item.id) || (Number.isFinite(unitFromCatalog) ? unitFromCatalog : 0));
    const costPrice = Number(catalog.costPrice);
    const parentQty = parentQtyById.get(item.id) || 0;
    const extraQty = Math.max(0, item.quantity - parentQty);
    billableSubtotal += extraQty * unitPrice;

    childProducts.push({
      id: catalog.id,
      name: catalog.name || item.name,
      quantity: item.quantity,
      price: roundMoney(unitPrice),
      extraQuantity: extraQty,
      ...(Number.isFinite(costPrice) ? { costPrice } : {}),
      ...(catalog.image ? { image: String(catalog.image) } : {}),
    });
  }

  billableSubtotal = roundMoney(billableSubtotal);
  const childOrderId = crypto.randomBytes(8).toString("hex");
  const guestAccessToken = crypto.randomBytes(16).toString("hex");
  const parentRef = parent.orderNumber != null ? String(parent.orderNumber) : parent.id;
  const observation = `REENVIO DO PEDIDO ${parentRef} · TICKET ${params.supportTicketId}`;

  const address = params.addressOverride
    ? {
        addressCep: params.addressOverride.cep,
        addressStreet: params.addressOverride.street,
        addressNumber: params.addressOverride.number,
        addressComplement: params.addressOverride.complement || null,
        addressNeighborhood: params.addressOverride.neighborhood,
        addressCity: params.addressOverride.city,
        addressState: params.addressOverride.state,
      }
    : {
        addressCep: parent.addressCep,
        addressStreet: parent.addressStreet,
        addressNumber: parent.addressNumber,
        addressComplement: parent.addressComplement,
        addressNeighborhood: parent.addressNeighborhood,
        addressCity: parent.addressCity,
        addressState: parent.addressState,
      };

  await db.insert(ordersTable).values({
    id: childOrderId,
    parentOrderId: parent.id,
    userId: parent.userId,
    guestAccessToken,
    affiliateUserId: parent.affiliateUserId,
    affiliateCode: parent.affiliateCode,
    clientName: parent.clientName,
    clientEmail: parent.clientEmail,
    clientPhone: parent.clientPhone,
    clientDocument: normalizeStoredClientDocument(parent.clientDocument),
    purchaseIp: parent.purchaseIp,
    ipCity: parent.ipCity,
    ipRegion: parent.ipRegion,
    ipIsp: parent.ipIsp,
    ipIsProxy: parent.ipIsProxy,
    ...address,
    products: childProducts,
    shippingType: "Reenvio",
    includeInsurance: false,
    insurancePlan: null,
    subtotal: String(billableSubtotal),
    shippingCost: "0.00",
    insuranceAmount: "0.00",
    total: String(billableSubtotal),
    status: "paid",
    paymentMethod: parent.paymentMethod || "pix",
    sellerCode: parent.sellerCode,
    whatsappGroup: parent.whatsappGroup,
    sellerCommissionRateSnapshot: parent.sellerCommissionRateSnapshot,
    observation,
    paidAmount: String(billableSubtotal),
    enviado: false,
    inventoryReserved: false,
  });
  queueReportanaOrderSync(childOrderId);

  try {
    await pool.query(
      "UPDATE orders SET is_prioridade = 1, updated_at = NOW() WHERE id = ?",
      [childOrderId],
    );
  } catch {
    // Coluna is_prioridade pode não existir em ambientes antigos — pedido filho segue sem prioridade.
  }

  const [created] = await db
    .select({ orderNumber: ordersTable.orderNumber })
    .from(ordersTable)
    .where(eq(ordersTable.id, childOrderId))
    .limit(1);

  const reshipment = await createOrRefreshReshipment({
    orderId: childOrderId,
    supportTicketId: params.supportTicketId,
    productsRaw: childProducts,
    resolvedReason: "reenvio_autorizado",
  });

  return {
    childOrderId,
    childOrderNumber: created?.orderNumber ?? null,
    total: billableSubtotal,
    reshipment,
  };
}

export async function releasePendingReshipments(): Promise<number> {
  const pendingRows = await db
    .select({
      id: reshipmentsTable.id,
      productsSnapshot: reshipmentsTable.productsSnapshot,
      createdAt: reshipmentsTable.createdAt,
    })
    .from(reshipmentsTable)
    .where(eq(reshipmentsTable.status, "reenvio_aguardando_estoque"))
    .orderBy(asc(reshipmentsTable.createdAt));

  const pendingManualRows = await db
    .select({
      id: manualReshipmentsTable.id,
      productsSnapshot: manualReshipmentsTable.productsSnapshot,
      createdAt: manualReshipmentsTable.createdAt,
    })
    .from(manualReshipmentsTable)
    .where(eq(manualReshipmentsTable.status, "reenvio_aguardando_estoque"))
    .orderBy(asc(manualReshipmentsTable.createdAt));

  let released = 0;

  for (const row of pendingRows) {
    const items = await resolveReshipmentProducts(row.productsSnapshot);
    if (items.length === 0) continue;

    const stockByProduct = await getStockMap(collectStockLookupIds(
      items.map((item) => ({ productId: item.id, fallbackProductId: item.fallbackId })),
    ));
    const canRelease = pickReshipmentDebit(items, stockByProduct).ok;

    if (!canRelease) continue;

    await db
      .update(reshipmentsTable)
      .set({ status: "reenvio_pronto_para_envio", updatedAt: new Date() })
      .where(eq(reshipmentsTable.id, row.id));
    released += 1;
  }

  for (const row of pendingManualRows) {
    const items = await resolveReshipmentProducts(row.productsSnapshot);
    if (items.length === 0) continue;

    const stockByProduct = await getStockMap(collectStockLookupIds(
      items.map((item) => ({ productId: item.id, fallbackProductId: item.fallbackId })),
    ));
    const canRelease = pickReshipmentDebit(items, stockByProduct).ok;

    if (!canRelease) continue;

    await db
      .update(manualReshipmentsTable)
      .set({ status: "reenvio_pronto_para_envio", updatedAt: new Date() })
      .where(eq(manualReshipmentsTable.id, row.id));
    released += 1;
  }

  return released;
}

export async function createManualReshipment(params: {
  clientName: string;
  clientPhone: string;
  clientDocument?: string | null;
  addressCep: string;
  addressStreet: string;
  addressNumber: string;
  addressComplement?: string | null;
  addressNeighborhood: string;
  addressCity: string;
  addressState: string;
  notes?: string | null;
  productId: string;
  quantity: number;
  createdByUsername?: string | null;
}): Promise<{ id: string; status: ReshipmentStatus; missingProducts: string[] }> {
  const productId = String(params.productId || "").trim();
  const quantity = Number(params.quantity || 0);

  if (!productId || !Number.isFinite(quantity) || quantity <= 0) {
    throw new Error("Produto e quantidade devem ser válidos.");
  }

  const [product] = await db
    .select({ id: productsTable.id, name: productsTable.name, isActive: productsTable.isActive })
    .from(productsTable)
    .where(eq(productsTable.id, productId))
    .limit(1);

  if (!product || !product.isActive) {
    throw new Error("Produto inválido para reenvio manual.");
  }

  const items: ReshipmentProduct[] = [{ id: product.id, name: product.name, quantity }];
  const stockByProduct = await getStockMap([product.id]);
  const enoughNow = hasEnoughStock(items, stockByProduct);
  const nextStatus: ReshipmentStatus = enoughNow ? "reenvio_pronto_para_envio" : "reenvio_aguardando_estoque";

  const id = `manual_${crypto.randomBytes(8).toString("hex")}`;

  await db.insert(manualReshipmentsTable).values({
    id,
    status: nextStatus,
    productsSnapshot: items,
    clientName: String(params.clientName || "").trim(),
    clientPhone: String(params.clientPhone || "").trim(),
    clientDocument: String(params.clientDocument || "").trim() || null,
    addressCep: String(params.addressCep || "").trim(),
    addressStreet: String(params.addressStreet || "").trim(),
    addressNumber: String(params.addressNumber || "").trim(),
    addressComplement: String(params.addressComplement || "").trim() || null,
    addressNeighborhood: String(params.addressNeighborhood || "").trim(),
    addressCity: String(params.addressCity || "").trim(),
    addressState: String(params.addressState || "").trim(),
    notes: String(params.notes || "").trim() || null,
    createdByUsername: String(params.createdByUsername || "").trim() || null,
    authorizedAt: new Date(),
    sentAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  return {
    id,
    status: nextStatus,
    missingProducts: enoughNow ? [] : [product.name],
  };
}

export async function registerInventoryEntry(params: {
  productId: string;
  quantity: number;
  reason?: string;
  referenceId?: string;
  entrySource?: "purchase" | "customer_return";
  clientName?: string | null;
  clientPhone?: string | null;
  trackingCode?: string | null;
  affectBalance?: boolean;
  atomicBalance?: boolean;
}, exec: InventoryWriter = db): Promise<null> {
  if (params.affectBalance !== false) {
    await changeBalance(params.productId, params.quantity, exec, params.atomicBalance === true);
  }

  const isExit = Number(params.quantity) < 0;

  await exec.insert(inventoryMovementsTable).values({
    id: crypto.randomBytes(8).toString("hex"),
    productId: params.productId,
    type: isExit ? "exit" : "entry",
    entrySource: params.entrySource || null,
    clientName: params.clientName || null,
    clientPhone: params.clientPhone || null,
    trackingCode: params.trackingCode || null,
    quantity: params.quantity,
    reason: params.reason || (isExit ? "Saida manual de estoque" : "Entrada manual de estoque"),
    referenceId: params.referenceId || null,
    createdAt: new Date(),
  });
  return null;
}

async function changeMotoboyBalance(productId: string, delta: number, exec: InventoryWriter = db, atomic = false): Promise<void> {
  if (atomic) {
    await changeBalanceAtomic(inventoryMotoboyBalancesTable, productId, delta, exec);
    return;
  }
  const currentRows = await exec
    .select({ quantity: inventoryMotoboyBalancesTable.quantity })
    .from(inventoryMotoboyBalancesTable)
    .where(eq(inventoryMotoboyBalancesTable.productId, productId))
    .limit(1);

  const current = Number(currentRows[0]?.quantity || 0);
  const next = Math.max(0, current + delta);

  if (!currentRows[0]) {
    await exec.insert(inventoryMotoboyBalancesTable).values({
      productId,
      quantity: next,
      updatedAt: new Date(),
    });
    return;
  }

  await exec
    .update(inventoryMotoboyBalancesTable)
    .set({ quantity: next, updatedAt: new Date() })
    .where(eq(inventoryMotoboyBalancesTable.productId, productId));
}

export async function getMotoboyStockMap(productIds: string[]): Promise<Map<string, number>> {
  if (productIds.length === 0) return new Map();
  const rows = await db
    .select({ productId: inventoryMotoboyBalancesTable.productId, quantity: inventoryMotoboyBalancesTable.quantity })
    .from(inventoryMotoboyBalancesTable)
    .where(inArray(inventoryMotoboyBalancesTable.productId, productIds));

  return new Map(rows.map((row) => [row.productId, Number(row.quantity) || 0]));
}

export async function registerMotoboyInventoryEntry(params: {
  productId: string;
  quantity: number;
  reason?: string;
  referenceId?: string;
  entrySource?: "purchase" | "customer_return";
  clientName?: string | null;
  clientPhone?: string | null;
  trackingCode?: string | null;
  affectBalance?: boolean;
  atomicBalance?: boolean;
}, exec: InventoryWriter = db, deferNotify = false): Promise<InventoryEntryNotice | null> {
  if (params.affectBalance !== false) {
    await changeMotoboyBalance(params.productId, params.quantity, exec, params.atomicBalance === true);
  }

  const isExit = Number(params.quantity) < 0;
  const movementId = crypto.randomBytes(8).toString("hex");
  const reason = params.reason || (isExit ? "Saida manual estoque Motoboy" : "Entrada manual estoque Motoboy");

  await exec.insert(inventoryMotoboyMovementsTable).values({
    id: movementId,
    productId: params.productId,
    type: isExit ? "exit" : "entry",
    entrySource: params.entrySource || null,
    clientName: params.clientName || null,
    clientPhone: params.clientPhone || null,
    trackingCode: params.trackingCode || null,
    quantity: params.quantity,
    reason,
    referenceId: params.referenceId || null,
    createdAt: new Date(),
  });

  if (params.affectBalance === false) return null;
  const notice: InventoryEntryNotice = {
    pool: "motoboy",
    productId: params.productId,
    movementId,
    quantityDelta: params.quantity,
    reason,
    referenceId: params.referenceId || null,
  };
  if (!deferNotify) scheduleInventoryChangedNotify(notice);
  return deferNotify ? notice : null;
}

type InventoryMovementOverview = {
  id: string;
  productId: string;
  productName: string;
  type: string;
  entrySource: string | null;
  clientName: string | null;
  clientPhone: string | null;
  trackingCode: string | null;
  quantity: number;
  reason: string | null;
  referenceId: string | null;
  createdAt: string;
};

async function loadEnrichedInventoryNameMap(
  candidateIds: Array<unknown>,
): Promise<Map<string, string>> {
  const catalog = await loadCatalogContext();
  return enrichNameMapWithLegacyOrders(
    catalog.nameMap,
    catalog.index,
    candidateIds.map((id) => normalizeProductId(id)),
  );
}

export type InventoryOverviewDates = {
  dateFrom?: string | null;
  dateTo?: string | null;
};

const MOVEMENT_OVERVIEW_DEFAULT = 120;
const MOVEMENT_OVERVIEW_DATE_CAP = 500;

function mapInventoryMovementOverview(
  rows: Array<{
    id: string;
    productId: unknown;
    type: string;
    entrySource?: string | null;
    clientName?: string | null;
    clientPhone?: string | null;
    trackingCode?: string | null;
    quantity: number;
    reason?: string | null;
    referenceId?: string | null;
    createdAt?: Date | null;
  }>,
  nameMap: Map<string, string>,
  opts?: { newestFirst?: boolean },
): InventoryMovementOverview[] {
  const ordered = opts?.newestFirst
    ? rows.slice(0, MOVEMENT_OVERVIEW_DATE_CAP)
    : rows.slice(-MOVEMENT_OVERVIEW_DEFAULT).reverse();
  return ordered.map((row) => {
      const productId = normalizeProductId(row.productId);
      return {
        id: row.id,
        productId,
        productName: resolveProductName(nameMap, productId) || productId,
        type: row.type,
        entrySource: row.entrySource || null,
        clientName: row.clientName || null,
        clientPhone: row.clientPhone || null,
        trackingCode: row.trackingCode || null,
        quantity: Number(row.quantity) || 0,
        reason: row.reason || null,
        referenceId: row.referenceId || null,
        createdAt: row.createdAt?.toISOString() || new Date().toISOString(),
      };
    });
}

async function attachHumanOrderReasons(
  movements: InventoryMovementOverview[],
): Promise<InventoryMovementOverview[]> {
  const ids = [...new Set(movements.flatMap((row) => collectOrderIdsFromInventoryReason(row.reason)))];
  const idToNumber = new Map<string, number>();
  if (ids.length > 0) {
    const rows = await db
      .select({ id: ordersTable.id, orderNumber: ordersTable.orderNumber })
      .from(ordersTable)
      .where(inArray(ordersTable.id, ids));
    for (const row of rows) {
      const n = Number(row.orderNumber);
      if (!Number.isFinite(n) || n <= 0) continue;
      idToNumber.set(row.id, n);
      idToNumber.set(String(row.id).toLowerCase(), n);
    }
  }
  return movements.map((row) => ({
    ...row,
    reason: rewriteInventoryReasonWithOrderNumbers(row.reason, idToNumber),
  }));
}

export async function getMotoboyInventoryOverview(dates?: InventoryOverviewDates): Promise<{
  balances: Array<{ productId: string; productName: string; quantity: number }>;
  movements: InventoryMovementOverview[];
}> {
  const range = inventoryBrtRange(dates?.dateFrom, dates?.dateTo);
  const movementsQuery = range
    ? db
        .select()
        .from(inventoryMotoboyMovementsTable)
        .where(and(
          gte(inventoryMotoboyMovementsTable.createdAt, range.start),
          lte(inventoryMotoboyMovementsTable.createdAt, range.end),
        ))
        .orderBy(desc(inventoryMotoboyMovementsTable.createdAt))
        .limit(MOVEMENT_OVERVIEW_DATE_CAP)
    : db
        .select()
        .from(inventoryMotoboyMovementsTable)
        .orderBy(asc(inventoryMotoboyMovementsTable.createdAt));
  const [balancesRows, movementsRows] = await Promise.all([
    db
      .select({ productId: inventoryMotoboyBalancesTable.productId, quantity: inventoryMotoboyBalancesTable.quantity })
      .from(inventoryMotoboyBalancesTable),
    movementsQuery,
  ]);
  const nameMap = await loadEnrichedInventoryNameMap([
    ...balancesRows.map((row) => row.productId),
    ...movementsRows.map((row) => row.productId),
  ]);

  return {
    balances: mapInventoryBalanceRows(balancesRows, nameMap),
    movements: await attachHumanOrderReasons(
      mapInventoryMovementOverview(movementsRows, nameMap, { newestFirst: !!range }),
    ),
  };
}

async function changeMinasBalance(productId: string, delta: number, exec: InventoryWriter = db, atomic = false): Promise<void> {
  if (atomic) {
    await changeBalanceAtomic(inventoryMinasBalancesTable, productId, delta, exec);
    return;
  }
  const currentRows = await exec
    .select({ quantity: inventoryMinasBalancesTable.quantity })
    .from(inventoryMinasBalancesTable)
    .where(eq(inventoryMinasBalancesTable.productId, productId))
    .limit(1);

  const current = Number(currentRows[0]?.quantity || 0);
  const next = Math.max(0, current + delta);

  if (!currentRows[0]) {
    await exec.insert(inventoryMinasBalancesTable).values({
      productId,
      quantity: next,
      updatedAt: new Date(),
    });
    return;
  }

  await exec
    .update(inventoryMinasBalancesTable)
    .set({ quantity: next, updatedAt: new Date() })
    .where(eq(inventoryMinasBalancesTable.productId, productId));
}

export async function getMinasStockMap(productIds: string[]): Promise<Map<string, number>> {
  if (productIds.length === 0) return new Map();
  const rows = await db
    .select({ productId: inventoryMinasBalancesTable.productId, quantity: inventoryMinasBalancesTable.quantity })
    .from(inventoryMinasBalancesTable)
    .where(inArray(inventoryMinasBalancesTable.productId, productIds));

  return new Map(rows.map((row) => [row.productId, Number(row.quantity) || 0]));
}

export async function registerMinasInventoryEntry(params: {
  productId: string;
  quantity: number;
  reason?: string;
  referenceId?: string;
  entrySource?: "purchase" | "customer_return";
  clientName?: string | null;
  clientPhone?: string | null;
  trackingCode?: string | null;
  affectBalance?: boolean;
  atomicBalance?: boolean;
}, exec: InventoryWriter = db, deferNotify = false): Promise<InventoryEntryNotice | null> {
  if (params.affectBalance !== false) {
    await changeMinasBalance(params.productId, params.quantity, exec, params.atomicBalance === true);
  }

  const isExit = Number(params.quantity) < 0;
  const movementId = crypto.randomBytes(8).toString("hex");
  const reason = params.reason || (isExit ? "Saida manual estoque Minas" : "Entrada manual estoque Minas");

  await exec.insert(inventoryMinasMovementsTable).values({
    id: movementId,
    productId: params.productId,
    type: isExit ? "exit" : "entry",
    entrySource: params.entrySource || null,
    clientName: params.clientName || null,
    clientPhone: params.clientPhone || null,
    trackingCode: params.trackingCode || null,
    quantity: params.quantity,
    reason,
    referenceId: params.referenceId || null,
    createdAt: new Date(),
  });

  if (params.affectBalance === false) return null;
  const notice: InventoryEntryNotice = {
    pool: "minas",
    productId: params.productId,
    movementId,
    quantityDelta: params.quantity,
    reason,
    referenceId: params.referenceId || null,
  };
  if (!deferNotify) scheduleInventoryChangedNotify(notice);
  return deferNotify ? notice : null;
}

export async function getMinasInventoryOverview(dates?: InventoryOverviewDates): Promise<{
  balances: Array<{ productId: string; productName: string; quantity: number }>;
  movements: InventoryMovementOverview[];
}> {
  const range = inventoryBrtRange(dates?.dateFrom, dates?.dateTo);
  const movementsQuery = range
    ? db
        .select()
        .from(inventoryMinasMovementsTable)
        .where(and(
          gte(inventoryMinasMovementsTable.createdAt, range.start),
          lte(inventoryMinasMovementsTable.createdAt, range.end),
        ))
        .orderBy(desc(inventoryMinasMovementsTable.createdAt))
        .limit(MOVEMENT_OVERVIEW_DATE_CAP)
    : db
        .select()
        .from(inventoryMinasMovementsTable)
        .orderBy(asc(inventoryMinasMovementsTable.createdAt));
  const [balancesRows, movementsRows] = await Promise.all([
    db
      .select({ productId: inventoryMinasBalancesTable.productId, quantity: inventoryMinasBalancesTable.quantity })
      .from(inventoryMinasBalancesTable),
    movementsQuery,
  ]);
  const nameMap = await loadEnrichedInventoryNameMap([
    ...balancesRows.map((row) => row.productId),
    ...movementsRows.map((row) => row.productId),
  ]);

  return {
    balances: mapInventoryBalanceRows(balancesRows, nameMap),
    movements: await attachHumanOrderReasons(
      mapInventoryMovementOverview(movementsRows, nameMap, { newestFirst: !!range }),
    ),
  };
}

async function changeSantaCatarinaBalance(productId: string, delta: number, exec: InventoryWriter = db, atomic = false): Promise<void> {
  if (atomic) {
    await changeBalanceAtomic(inventorySantaCatarinaBalancesTable, productId, delta, exec);
    return;
  }
  const currentRows = await exec
    .select({ quantity: inventorySantaCatarinaBalancesTable.quantity })
    .from(inventorySantaCatarinaBalancesTable)
    .where(eq(inventorySantaCatarinaBalancesTable.productId, productId))
    .limit(1);

  const current = Number(currentRows[0]?.quantity || 0);
  const next = Math.max(0, current + delta);

  if (!currentRows[0]) {
    await exec.insert(inventorySantaCatarinaBalancesTable).values({
      productId,
      quantity: next,
      updatedAt: new Date(),
    });
    return;
  }

  await exec
    .update(inventorySantaCatarinaBalancesTable)
    .set({ quantity: next, updatedAt: new Date() })
    .where(eq(inventorySantaCatarinaBalancesTable.productId, productId));
}

export async function getSantaCatarinaStockMap(productIds: string[]): Promise<Map<string, number>> {
  if (productIds.length === 0) return new Map();
  const rows = await db
    .select({ productId: inventorySantaCatarinaBalancesTable.productId, quantity: inventorySantaCatarinaBalancesTable.quantity })
    .from(inventorySantaCatarinaBalancesTable)
    .where(inArray(inventorySantaCatarinaBalancesTable.productId, productIds));

  return new Map(rows.map((row) => [row.productId, Number(row.quantity) || 0]));
}

export async function registerSantaCatarinaInventoryEntry(params: {
  productId: string;
  quantity: number;
  reason?: string;
  referenceId?: string;
  entrySource?: "purchase" | "customer_return";
  clientName?: string | null;
  clientPhone?: string | null;
  trackingCode?: string | null;
  affectBalance?: boolean;
  atomicBalance?: boolean;
}, exec: InventoryWriter = db, deferNotify = false): Promise<InventoryEntryNotice | null> {
  if (params.affectBalance !== false) {
    await changeSantaCatarinaBalance(params.productId, params.quantity, exec, params.atomicBalance === true);
  }

  const isExit = Number(params.quantity) < 0;
  const movementId = crypto.randomBytes(8).toString("hex");
  const reason = params.reason || (isExit ? "Saida manual estoque Santa Catarina" : "Entrada manual estoque Santa Catarina");

  await exec.insert(inventorySantaCatarinaMovementsTable).values({
    id: movementId,
    productId: params.productId,
    type: isExit ? "exit" : "entry",
    entrySource: params.entrySource || null,
    clientName: params.clientName || null,
    clientPhone: params.clientPhone || null,
    trackingCode: params.trackingCode || null,
    quantity: params.quantity,
    reason,
    referenceId: params.referenceId || null,
    createdAt: new Date(),
  });

  if (params.affectBalance === false) return null;
  const notice: InventoryEntryNotice = {
    pool: "santa_catarina",
    productId: params.productId,
    movementId,
    quantityDelta: params.quantity,
    reason,
    referenceId: params.referenceId || null,
  };
  if (!deferNotify) scheduleInventoryChangedNotify(notice);
  return deferNotify ? notice : null;
}

export async function getSantaCatarinaInventoryOverview(dates?: InventoryOverviewDates): Promise<{
  balances: Array<{ productId: string; productName: string; quantity: number }>;
  movements: InventoryMovementOverview[];
}> {
  const range = inventoryBrtRange(dates?.dateFrom, dates?.dateTo);
  const movementsQuery = range
    ? db
        .select()
        .from(inventorySantaCatarinaMovementsTable)
        .where(and(
          gte(inventorySantaCatarinaMovementsTable.createdAt, range.start),
          lte(inventorySantaCatarinaMovementsTable.createdAt, range.end),
        ))
        .orderBy(desc(inventorySantaCatarinaMovementsTable.createdAt))
        .limit(MOVEMENT_OVERVIEW_DATE_CAP)
    : db
        .select()
        .from(inventorySantaCatarinaMovementsTable)
        .orderBy(asc(inventorySantaCatarinaMovementsTable.createdAt));
  const [balancesRows, movementsRows] = await Promise.all([
    db
      .select({ productId: inventorySantaCatarinaBalancesTable.productId, quantity: inventorySantaCatarinaBalancesTable.quantity })
      .from(inventorySantaCatarinaBalancesTable),
    movementsQuery,
  ]);
  const nameMap = await loadEnrichedInventoryNameMap([
    ...balancesRows.map((row) => row.productId),
    ...movementsRows.map((row) => row.productId),
  ]);

  return {
    balances: mapInventoryBalanceRows(balancesRows, nameMap),
    movements: await attachHumanOrderReasons(
      mapInventoryMovementOverview(movementsRows, nameMap, { newestFirst: !!range }),
    ),
  };
}

export async function listReshipments(status?: string): Promise<Array<{
  id: string;
  source: ReshipmentSource;
  orderId: string | null;
  supportTicketId: string | null;
  status: string;
  products: ReshipmentProduct[];
  resolvedReason: string | null;
  authorizedAt: string | null;
  sentAt: string | null;
  createdAt: string | null;
  clientName: string;
  clientPhone: string | null;
  clientDocument: string | null;
  notes: string | null;
}>> {
  const rows = await db
    .select({
      id: reshipmentsTable.id,
      orderId: reshipmentsTable.orderId,
      supportTicketId: reshipmentsTable.supportTicketId,
      status: reshipmentsTable.status,
      productsSnapshot: reshipmentsTable.productsSnapshot,
      orderProducts: ordersTable.products,
      resolvedReason: reshipmentsTable.resolvedReason,
      authorizedAt: reshipmentsTable.authorizedAt,
      sentAt: reshipmentsTable.sentAt,
      createdAt: reshipmentsTable.createdAt,
      clientName: ordersTable.clientName,
      clientPhone: ordersTable.clientPhone,
      clientDocument: ordersTable.clientDocument,
    })
    .from(reshipmentsTable)
    .leftJoin(ordersTable, eq(ordersTable.id, reshipmentsTable.orderId))
    .where(status && status !== "all" ? eq(reshipmentsTable.status, status) : undefined)
    .orderBy(asc(reshipmentsTable.createdAt));

  const manualRows = await db
    .select({
      id: manualReshipmentsTable.id,
      status: manualReshipmentsTable.status,
      productsSnapshot: manualReshipmentsTable.productsSnapshot,
      authorizedAt: manualReshipmentsTable.authorizedAt,
      sentAt: manualReshipmentsTable.sentAt,
      createdAt: manualReshipmentsTable.createdAt,
      clientName: manualReshipmentsTable.clientName,
      clientPhone: manualReshipmentsTable.clientPhone,
      clientDocument: manualReshipmentsTable.clientDocument,
      notes: manualReshipmentsTable.notes,
    })
    .from(manualReshipmentsTable)
    .where(status && status !== "all" ? eq(manualReshipmentsTable.status, status) : undefined)
    .orderBy(asc(manualReshipmentsTable.createdAt));

  const fromSupport = rows.map((row) => ({
    id: row.id,
    source: "support" as const,
    orderId: row.orderId,
    supportTicketId: row.supportTicketId,
    status: row.status,
    products: toProducts(row.productsSnapshot),
    resolvedReason: row.resolvedReason || null,
    authorizedAt: row.authorizedAt?.toISOString() || null,
    sentAt: row.sentAt?.toISOString() || null,
    createdAt: row.createdAt?.toISOString() || null,
    clientName: row.clientName || "Cliente",
    clientPhone: row.clientPhone || null,
    clientDocument: row.clientDocument || null,
    notes: null,
  }));

  const fromManual = manualRows.map((row) => ({
    id: row.id,
    source: "manual" as const,
    orderId: null,
    supportTicketId: null,
    status: row.status,
    products: toProducts(row.productsSnapshot),
    resolvedReason: null,
    authorizedAt: row.authorizedAt?.toISOString() || null,
    sentAt: row.sentAt?.toISOString() || null,
    createdAt: row.createdAt?.toISOString() || null,
    clientName: row.clientName || "Cliente",
    clientPhone: row.clientPhone || null,
    clientDocument: row.clientDocument || null,
    notes: row.notes || null,
  }));

  return [...fromSupport, ...fromManual].sort((a, b) => {
    const ta = Date.parse(a.createdAt || "") || 0;
    const tb = Date.parse(b.createdAt || "") || 0;
    return tb - ta;
  });
}

export async function setReshipmentStatus(id: string, status: ReshipmentStatus): Promise<boolean> {
  const rows = await db
    .select({ id: reshipmentsTable.id, status: reshipmentsTable.status, orderId: reshipmentsTable.orderId })
    .from(reshipmentsTable)
    .where(eq(reshipmentsTable.id, id))
    .limit(1);

  if (!rows[0]) return false;

  await db
    .update(reshipmentsTable)
    .set({
      status,
      sentAt: status === "reenvio_enviado" ? new Date() : null,
      updatedAt: new Date(),
    })
    .where(eq(reshipmentsTable.id, id));

  const orderId = String(rows[0].orderId || "").trim();
  if (orderId) {
    const sent = status === "reenvio_enviado";
    const closed = sent || status === "reenvio_resolvido_sem_entrada";
    const wasSent = String(rows[0].status || "") === "reenvio_enviado";
    await db
      .update(ordersTable)
      .set({
        enviado: sent,
        enviadoAt: sent ? new Date() : null,
        ...(sent ? { aguardandoEstoque: false } : {}),
        updatedAt: new Date(),
      })
      .where(eq(ordersTable.id, orderId));
    if (closed) {
      void releaseShippingSlot(orderId);
    } else if (wasSent) {
      void allocateShippingSlot(orderId);
    }
  }

  return true;
}

export async function setManualReshipmentStatus(id: string, status: ReshipmentStatus): Promise<boolean> {
  const rows = await db
    .select({ id: manualReshipmentsTable.id })
    .from(manualReshipmentsTable)
    .where(eq(manualReshipmentsTable.id, id))
    .limit(1);

  if (!rows[0]) return false;

  await db
    .update(manualReshipmentsTable)
    .set({
      status,
      sentAt: status === "reenvio_enviado" ? new Date() : null,
      updatedAt: new Date(),
    })
    .where(eq(manualReshipmentsTable.id, id));

  return true;
}

export async function getInventoryOverview(dates?: InventoryOverviewDates): Promise<{
  balances: Array<{ productId: string; productName: string; quantity: number }>;
  movements: InventoryMovementOverview[];
}> {
  const range = inventoryBrtRange(dates?.dateFrom, dates?.dateTo);
  const movementsQuery = range
    ? db
        .select()
        .from(inventoryMovementsTable)
        .where(and(
          gte(inventoryMovementsTable.createdAt, range.start),
          lte(inventoryMovementsTable.createdAt, range.end),
        ))
        .orderBy(desc(inventoryMovementsTable.createdAt))
        .limit(MOVEMENT_OVERVIEW_DATE_CAP)
    : db
        .select()
        .from(inventoryMovementsTable)
        .orderBy(asc(inventoryMovementsTable.createdAt));
  const [balancesRows, movementsRows] = await Promise.all([
    db
      .select({ productId: inventoryBalancesTable.productId, quantity: inventoryBalancesTable.quantity })
      .from(inventoryBalancesTable),
    movementsQuery,
  ]);
  const nameMap = await loadEnrichedInventoryNameMap([
    ...balancesRows.map((row) => row.productId),
    ...movementsRows.map((row) => row.productId),
  ]);

  return {
    balances: mapInventoryBalanceRows(balancesRows, nameMap),
    movements: await attachHumanOrderReasons(
      mapInventoryMovementOverview(movementsRows, nameMap, { newestFirst: !!range }),
    ),
  };
}

export async function getReshipmentByOrderIds(orderIds: string[]): Promise<Map<string, {
  id: string;
  status: string;
  supportTicketId: string;
  sentAt: string | null;
  ticketDescription?: string | null;
  ticketTrackingCode?: string | null;
  originalOrderCreatedAt?: string | null;
}>> {
  if (orderIds.length === 0) return new Map();
  const rows = await db
    .select({
      id: reshipmentsTable.id,
      orderId: reshipmentsTable.orderId,
      status: reshipmentsTable.status,
      supportTicketId: reshipmentsTable.supportTicketId,
      sentAt: reshipmentsTable.sentAt,
      ticketDescription: supportTicketsTable.description,
      ticketTrackingCode: supportTicketsTable.trackingCode,
      originalOrderCreatedAt: supportTicketsTable.orderCreatedAt,
    })
    .from(reshipmentsTable)
    .leftJoin(supportTicketsTable, eq(reshipmentsTable.supportTicketId, supportTicketsTable.id))
    .where(inArray(reshipmentsTable.orderId, orderIds));

  return new Map(rows.map((row) => [
    row.orderId,
    {
      id: row.id,
      status: row.status,
      supportTicketId: row.supportTicketId,
      sentAt: row.sentAt?.toISOString() || null,
      ticketDescription: row.ticketDescription || null,
      ticketTrackingCode: row.ticketTrackingCode || null,
      originalOrderCreatedAt: row.originalOrderCreatedAt?.toISOString() || null,
    },
  ]));
}
