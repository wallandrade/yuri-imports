import { and, eq } from "drizzle-orm";
import {
  db,
  inventoryBalancesTable,
  inventoryMinasBalancesTable,
  inventoryMotoboyBalancesTable,
  inventorySantaCatarinaBalancesTable,
  ordersTable,
} from "@workspace/db";
import {
  buildNamedStockMap,
  mapInventoryBalanceRows,
  pickNamedInventoryDebit,
  remapInventoryItem,
  resolveCatalogByOptionName,
  type CatalogIndex,
  type NamedStockRow,
} from "./inventory-catalog";
import { enrichNameMapWithLegacyOrders, fetchCatalogIndex, loadCatalogContext } from "./inventory-resolve";
import { inventoryOrderLabel } from "./inventory-movement-reason";
import { scheduleInventoryChangedNotify } from "./inventory-sync";
import { settlePageStockForInventoryMove } from "./page-stock";
import { mysqlAffectedRows } from "./mysql-affected-rows";
import {
  registerInventoryEntry,
  registerMinasInventoryEntry,
  registerMotoboyInventoryEntry,
  registerSantaCatarinaInventoryEntry,
  type InventoryEntryNotice,
  type InventoryWriter,
} from "./reshipments";

export type InventoryPoolKind = "loja" | "motoboy" | "minas" | "santa_catarina";

export type ResolvedOrderInventoryItem = {
  productId: string;
  productName: string;
  quantity: number;
  fallbackProductId: string | null;
};

export function parseInventoryPool(raw: unknown): InventoryPoolKind | null {
  const value = String(raw || "").toLowerCase().trim();
  if (value === "loja" || value === "motoboy" || value === "minas" || value === "santa_catarina") return value;
  return null;
}

export function inventoryPoolLabel(pool: InventoryPoolKind): string {
  if (pool === "motoboy") return "Motoboy";
  if (pool === "minas") return "Minas";
  if (pool === "santa_catarina") return "Santa Catarina";
  return "Foz Guaçu";
}

export function isDeferredDebitPool(pool: InventoryPoolKind): boolean {
  return pool === "motoboy" || pool === "minas" || pool === "santa_catarina";
}

/**
 * Pedido enviado ainda pode escolher pool e dar baixa se ainda não baixou.
 * Com baixa já feita, trocar de pool exige Marcar como Pendente.
 */
export function isInventoryPoolChangeAllowed(params: {
  enviado: boolean;
  currentlyReserved: boolean;
  currentPool: InventoryPoolKind | null;
  nextPool: InventoryPoolKind;
}): boolean {
  if (!params.enviado) return true;
  if (!params.currentlyReserved) return true;
  return params.currentPool === params.nextPool;
}

export function parseOrderItemsForInventory(raw: unknown): Array<{ productId: string | null; productName: string; quantity: number }> {
  const parsed = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? (() => {
          try {
            const value = JSON.parse(raw);
            return Array.isArray(value) ? value : [];
          } catch {
            return [];
          }
        })()
      : [];

  const items = parsed
    .map((item) => {
      const row = item as { id?: unknown; name?: unknown; quantity?: unknown };
      return {
        productId: String(row?.id || "").trim() || null,
        productName: String(row?.name || "Produto").trim() || "Produto",
        quantity: Number(row?.quantity || 0),
      };
    })
    .filter((item) => Number.isFinite(item.quantity) && item.quantity > 0);

  const grouped = new Map<string, { productId: string | null; productName: string; quantity: number }>();
  for (const item of items) {
    const key = item.productId ? `id:${item.productId}` : `name:${item.productName.toLowerCase()}`;
    const prev = grouped.get(key);
    grouped.set(key, {
      productId: prev?.productId || item.productId,
      productName: prev?.productName || item.productName,
      quantity: (prev?.quantity || 0) + item.quantity,
    });
  }

  return [...grouped.values()];
}

export async function resolveOrderInventoryItems(products: unknown): Promise<ResolvedOrderInventoryItem[]> {
  const orderItems = parseOrderItemsForInventory(products);
  if (orderItems.length === 0) return [];

  const index = await fetchCatalogIndex();
  const resolvedItems = orderItems.map((item) => {
    const remapped = remapInventoryItem(index, item.productId, item.productName);
    if (!remapped.productId) {
      const byOption = resolveCatalogByOptionName(index, item.productName);
      if (byOption) {
        return {
          productId: byOption.id,
          productName: byOption.name,
          quantity: item.quantity,
          fallbackProductId: null,
        };
      }
    }
    return {
      productId: remapped.productId,
      productName: remapped.productName,
      quantity: item.quantity,
      fallbackProductId: remapped.fallbackProductId,
    };
  });

  const stillMissing = resolvedItems.filter((item) => !item.productId);
  if (stillMissing.length > 0) {
    const names = stillMissing.map((item) => item.productName).join(", ");
    const err = new Error(`Não foi possível mapear os produtos no estoque: ${names}.`) as Error & { code?: string };
    err.code = "INVENTORY_PRODUCT_MAPPING_ERROR";
    throw err;
  }

  return resolvedItems;
}

async function listNamedBalancesForPool(pool: InventoryPoolKind): Promise<{
  catalog: CatalogIndex;
  balances: NamedStockRow[];
}> {
  const rows = pool === "motoboy"
    ? await db
      .select({ productId: inventoryMotoboyBalancesTable.productId, quantity: inventoryMotoboyBalancesTable.quantity })
      .from(inventoryMotoboyBalancesTable)
    : pool === "minas"
      ? await db
        .select({ productId: inventoryMinasBalancesTable.productId, quantity: inventoryMinasBalancesTable.quantity })
        .from(inventoryMinasBalancesTable)
      : pool === "santa_catarina"
        ? await db
          .select({ productId: inventorySantaCatarinaBalancesTable.productId, quantity: inventorySantaCatarinaBalancesTable.quantity })
          .from(inventorySantaCatarinaBalancesTable)
        : await db
        .select({ productId: inventoryBalancesTable.productId, quantity: inventoryBalancesTable.quantity })
        .from(inventoryBalancesTable);
  const catalog = await loadCatalogContext();
  const nameMap = await enrichNameMapWithLegacyOrders(
    catalog.nameMap,
    catalog.index,
    rows.map((row) => String(row.productId || "")),
  );
  return {
    catalog: catalog.index,
    balances: mapInventoryBalanceRows(rows, nameMap),
  };
}

export type InventoryMoveItem = {
  productId: string;
  productName: string;
  quantity: number;
  sourceProductId?: string | null;
  fallbackProductId?: string | null;
};

export async function pickOrderInventoryDebit(
  pool: InventoryPoolKind,
  items: ResolvedOrderInventoryItem[],
): Promise<{
  ok: true;
  items: InventoryMoveItem[];
} | {
  ok: false;
  details: string;
}> {
  if (items.length === 0) return { ok: true, items: [] };
  const named = await listNamedBalancesForPool(pool);
  const stockByProduct = buildNamedStockMap(named.balances);
  const debitItems: InventoryMoveItem[] = [];
  const insufficient: string[] = [];
  for (const item of items) {
    const picked = pickNamedInventoryDebit({
      catalog: named.catalog,
      stock: stockByProduct,
      namedBalances: named.balances,
      productId: item.productId,
      productName: item.productName,
      quantity: item.quantity,
      fallbackProductId: item.fallbackProductId,
    });
    if (picked.available < item.quantity) {
      insufficient.push(`${item.productName} (precisa ${item.quantity}, disponível ${picked.available})`);
      continue;
    }
    debitItems.push({
      productId: picked.productId,
      productName: picked.productName,
      quantity: item.quantity,
      sourceProductId: item.productId,
      fallbackProductId: item.fallbackProductId,
    });
  }
  if (insufficient.length > 0) {
    return { ok: false, details: insufficient.join("; ") };
  }
  return { ok: true, items: debitItems };
}

export async function applyOrderInventoryDelta(params: {
  pool: InventoryPoolKind;
  items: InventoryMoveItem[];
  orderId: string;
  orderNumber?: number | null;
  clientName: string | null;
  kind: "reserve" | "release" | "ship" | "unship";
  reasonOverride?: string;
  referenceId?: string;
  exec?: InventoryWriter;
}): Promise<InventoryEntryNotice[]> {
  const isExit = params.kind === "reserve" || params.kind === "ship";
  const exec = params.exec;
  const poolLabel = inventoryPoolLabel(params.pool);
  const pedido = inventoryOrderLabel({ id: params.orderId, orderNumber: params.orderNumber });
  const reasonByKind: Record<typeof params.kind, string> = {
    reserve: `Reserva ${poolLabel} pedido ${pedido}`,
    release: `Liberação reserva ${poolLabel} pedido ${pedido}`,
    ship: `Saída ${poolLabel} por envio do pedido ${pedido}`,
    unship: `Estorno ${poolLabel} de saída do pedido ${pedido}`,
  };
  const reason = params.reasonOverride || reasonByKind[params.kind];
  const notices: InventoryEntryNotice[] = [];
  for (const item of params.items) {
    const qty = isExit ? -item.quantity : item.quantity;
    const entry = {
      productId: item.productId,
      quantity: qty,
      reason,
      referenceId: params.referenceId || params.orderId,
      clientName: params.clientName,
    };
    const notice = !exec
      ? params.pool === "motoboy"
        ? await registerMotoboyInventoryEntry(entry)
        : params.pool === "minas"
          ? await registerMinasInventoryEntry(entry)
          : params.pool === "santa_catarina"
            ? await registerSantaCatarinaInventoryEntry(entry)
            : await registerInventoryEntry(entry)
      : params.pool === "motoboy"
        ? await registerMotoboyInventoryEntry(entry, exec, true)
        : params.pool === "minas"
          ? await registerMinasInventoryEntry(entry, exec, true)
          : params.pool === "santa_catarina"
            ? await registerSantaCatarinaInventoryEntry(entry, exec, true)
            : await registerInventoryEntry(entry, exec);
    if (notice) notices.push(notice);
  }
  if (exec) {
    await settlePageStockForInventoryMove(params.orderId, params.items, isExit ? "debit" : "restore", exec, true);
  } else {
    await settlePageStockForInventoryMove(params.orderId, params.items, isExit ? "debit" : "restore");
  }
  return notices;
}

export function publishInventoryDebitNotices(notices: InventoryEntryNotice[]): void {
  for (const notice of notices) scheduleInventoryChangedNotify(notice);
}

/**
 * Solta e rollback usam a mesma lista.
 * Com saldo escolhido, o id é o da baixa e o fallback do recadastro vai junto.
 * Sem saldo escolhido, o crédito vai para o id antigo (`fallbackProductId`) ou, se não houver, o do catálogo.
 */
export function itemsForPoolRelease(
  resolved: ResolvedOrderInventoryItem[],
  pick: { ok: true; items: InventoryMoveItem[] } | { ok: false; details?: string },
): InventoryMoveItem[] {
  if (!pick.ok) {
    return resolved.map((item) => ({
      productId: item.fallbackProductId || item.productId,
      productName: item.productName,
      quantity: item.quantity,
      sourceProductId: item.productId,
      fallbackProductId: item.fallbackProductId,
    }));
  }
  return pick.items.map((item, index) => {
    const source = resolved[index];
    return {
      productId: item.productId,
      productName: item.productName,
      quantity: item.quantity,
      sourceProductId: item.sourceProductId || source?.productId,
      fallbackProductId: item.fallbackProductId ?? source?.fallbackProductId ?? null,
    };
  });
}

/**
 * Devolve, na mesma transação, a baixa que acabou de ser solta.
 * A lista é a do crédito. Se falhar, a exceção sobe e a transação inteira aborta.
 */
export async function rollbackReleasedPoolDebit(restore: () => Promise<void>): Promise<void> {
  await restore();
}

/** Log da troca: id do pedido e pools. Sem nome, documento, telefone ou senha. */
export function logInventoryPoolSwapFailure(orderId: string, fromPool: string, toPool: string, err: unknown): void {
  const name = err instanceof Error ? err.name : "Error";
  console.error("[inventory-pool] troca abortada", orderId, fromPool, toPool, name);
}

export type PoolSwapEnd =
  | { ok: true; alreadyApplied: boolean; inventoryPool: InventoryPoolKind; inventoryReserved: boolean }
  | { ok: false; error: "INSUFFICIENT_STOCK"; details: string }
  | { ok: false; error: "POOL_CHANGED" };

/**
 * Troca o depósito do pedido numa transação só.
 * Quem chama trava a linha. Retry depois do commit não credita de novo.
 * Destino sem saldo devolve a baixa com os mesmos itens. Falha nisso aborta a transação.
 */
export async function runInventoryPoolSwap<E>(args: {
  transaction: <T>(fn: (tx: E) => Promise<T>) => Promise<T>;
  lockOrder: (tx: E) => Promise<{ inventoryPool: string | null; inventoryReserved: boolean }>;
  fromPool: InventoryPoolKind;
  toPool: InventoryPoolKind;
  reserveOnDestination: boolean;
  releaseItems: InventoryMoveItem[];
  destinationItems: InventoryMoveItem[] | null;
  destinationDetails?: string;
  applyDelta: (tx: E, pool: InventoryPoolKind, items: InventoryMoveItem[], kind: "release" | "reserve") => Promise<void>;
  saveOrder: (tx: E, pool: InventoryPoolKind, reserved: boolean) => Promise<void>;
}): Promise<PoolSwapEnd> {
  return args.transaction(async (tx) => {
    const locked = await args.lockOrder(tx);
    const pool = parseInventoryPool(locked.inventoryPool);
    const reserved = !!locked.inventoryReserved;
    const desiredReserved = args.reserveOnDestination;

    if (pool === args.toPool && reserved === desiredReserved) {
      return { ok: true, alreadyApplied: true, inventoryPool: args.toPool, inventoryReserved: desiredReserved };
    }
    if (pool !== args.fromPool || !reserved) {
      return { ok: false, error: "POOL_CHANGED" };
    }

    if (args.reserveOnDestination && args.destinationItems === null) {
      if (args.releaseItems.length > 0) {
        await args.applyDelta(tx, args.fromPool, args.releaseItems, "release");
        await rollbackReleasedPoolDebit(() => args.applyDelta(tx, args.fromPool, args.releaseItems, "reserve"));
      }
      return { ok: false, error: "INSUFFICIENT_STOCK", details: args.destinationDetails || "" };
    }

    if (args.releaseItems.length > 0) {
      await args.applyDelta(tx, args.fromPool, args.releaseItems, "release");
    }
    if (args.reserveOnDestination && args.destinationItems && args.destinationItems.length > 0) {
      await args.applyDelta(tx, args.toPool, args.destinationItems, "reserve");
    }
    await args.saveOrder(tx, args.toPool, desiredReserved);
    return { ok: true, alreadyApplied: false, inventoryPool: args.toPool, inventoryReserved: desiredReserved };
  });
}

export async function swapOrderInventoryPool(params: {
  orderId: string;
  fromPool: InventoryPoolKind;
  toPool: InventoryPoolKind;
  reserveOnDestination: boolean;
  releaseItems: InventoryMoveItem[];
  destinationItems: InventoryMoveItem[] | null;
  destinationDetails?: string;
  orderNumber?: number | null;
  clientName: string | null;
}): Promise<PoolSwapEnd> {
  const notices: InventoryEntryNotice[] = [];
  try {
    const end = await runInventoryPoolSwap<InventoryWriter>({
      transaction: (fn) => db.transaction(async (tx) => fn(tx as unknown as InventoryWriter)),
      lockOrder: async (tx) => {
        const [row] = await tx
          .select({
            inventoryPool: ordersTable.inventoryPool,
            inventoryReserved: ordersTable.inventoryReserved,
          })
          .from(ordersTable)
          .where(eq(ordersTable.id, params.orderId))
          .limit(1)
          .for("update");
        if (!row) {
          const missing = new Error("Pedido não encontrado.") as Error & { code?: string };
          missing.code = "NOT_FOUND";
          throw missing;
        }
        return {
          inventoryPool: row.inventoryPool,
          inventoryReserved: !!row.inventoryReserved,
        };
      },
      fromPool: params.fromPool,
      toPool: params.toPool,
      reserveOnDestination: params.reserveOnDestination,
      releaseItems: params.releaseItems,
      destinationItems: params.destinationItems,
      destinationDetails: params.destinationDetails,
      applyDelta: async (tx, pool, items, kind) => {
        const batch = await applyOrderInventoryDelta({
          pool,
          items,
          orderId: params.orderId,
          orderNumber: params.orderNumber ?? null,
          clientName: params.clientName,
          kind,
          exec: tx,
        });
        notices.push(...batch);
      },
      saveOrder: async (tx, pool, reserved) => {
        await tx
          .update(ordersTable)
          .set({
            inventoryPool: pool,
            inventoryReserved: reserved,
            updatedAt: new Date(),
          } as Record<string, unknown>)
          .where(eq(ordersTable.id, params.orderId));
      },
    });
    if (end.ok && !end.alreadyApplied) publishInventoryDebitNotices(notices);
    return end;
  } catch (err) {
    logInventoryPoolSwapFailure(params.orderId, params.fromPool, params.toPool, err);
    throw err;
  }
}

/**
 * CAS, lançamentos e settle na mesma transação.
 * Se o write falha, a transação desfaz o claim. O aviso só sai depois do commit.
 */
export async function debitInventoryAfterClaim<E, N>(args: {
  transaction: <T>(fn: (tx: E) => Promise<T>) => Promise<T>;
  claim: (tx: E) => Promise<boolean>;
  write: (tx: E) => Promise<N[]>;
}): Promise<{ won: boolean; notices: N[] }> {
  return args.transaction(async (tx) => {
    if (!await args.claim(tx)) return { won: false, notices: [] };
    const notices = await args.write(tx);
    return { won: true, notices };
  });
}

export type EnsureOrderInventoryDebitedResult = {
  ok: boolean;
  alreadyReserved: boolean;
  reserved: boolean;
  pool: InventoryPoolKind;
  details?: string;
};

/** Só o UPDATE que afetou 1 linha ganhou a baixa. O outro clique encontra 0. */
export function inventoryDebitWon(affectedRows: number): boolean {
  return affectedRows === 1;
}

/**
 * Marca o pedido como baixado só se ainda não estava, e só então mexe no depósito.
 * A reserva da página sai dentro de applyOrderInventoryDelta, portanto só no clique que ganhou.
 */
export async function debitOrderInventoryOnce(params: {
  orderId: string;
  pool: InventoryPoolKind;
  items: InventoryMoveItem[];
  orderNumber?: number | null;
  clientName?: string | null;
  reason?: string;
}): Promise<{ won: boolean }> {
  const outcome = await debitInventoryAfterClaim<InventoryWriter, InventoryEntryNotice>({
    transaction: (fn) => db.transaction(async (tx) => fn(tx as unknown as InventoryWriter)),
    claim: async (tx) => {
      const claimed = await tx
        .update(ordersTable)
        .set({
          inventoryReserved: true,
          inventoryPool: params.pool,
          updatedAt: new Date(),
        })
        .where(and(
          eq(ordersTable.id, params.orderId),
          eq(ordersTable.inventoryReserved, false),
        ));
      return inventoryDebitWon(mysqlAffectedRows(claimed));
    },
    write: async (tx) => {
      if (params.items.length === 0) return [];
      return applyOrderInventoryDelta({
        pool: params.pool,
        items: params.items,
        orderId: params.orderId,
        orderNumber: params.orderNumber ?? null,
        clientName: params.clientName || null,
        kind: "reserve",
        reasonOverride: params.reason,
        exec: tx,
      });
    },
  });
  if (outcome.won) publishInventoryDebitNotices(outcome.notices);
  return { won: outcome.won };
}

/** Baixa o estoque do pedido uma vez (`inventory_reserved`). Só chamar no clique manual (Dar baixa agora). Não duplica. */
export async function ensureOrderInventoryDebited(
  order: {
    id: string;
    orderNumber?: number | null;
    products?: unknown;
    clientName?: string | null;
    inventoryPool?: string | null;
    inventoryReserved?: boolean | null;
  },
  opts?: { reason?: string; defaultPool?: InventoryPoolKind; forcePool?: InventoryPoolKind },
): Promise<EnsureOrderInventoryDebitedResult> {
  const defaultPool = opts?.defaultPool || "loja";
  const savedPool = parseInventoryPool(order.inventoryPool);
  const pool = opts?.forcePool || savedPool || defaultPool;

  if (order.inventoryReserved) {
    return { ok: true, alreadyReserved: true, reserved: true, pool: savedPool || pool };
  }

  let items: ResolvedOrderInventoryItem[] = [];
  try {
    items = await resolveOrderInventoryItems(order.products);
  } catch (err) {
    const details = err instanceof Error ? err.message : "Erro ao mapear produtos.";
    return { ok: false, alreadyReserved: false, reserved: false, pool, details };
  }

  let picked: InventoryMoveItem[] = [];
  if (items.length > 0) {
    const pick = await pickOrderInventoryDebit(pool, items);
    if (!pick.ok) {
      return { ok: false, alreadyReserved: false, reserved: false, pool, details: pick.details };
    }
    picked = pick.items;
  }

  const claimed = await debitOrderInventoryOnce({
    orderId: order.id,
    pool,
    items: picked,
    orderNumber: order.orderNumber ?? null,
    clientName: order.clientName || null,
    reason: opts?.reason,
  });
  if (!claimed.won) {
    return { ok: true, alreadyReserved: true, reserved: true, pool };
  }
  return { ok: true, alreadyReserved: false, reserved: true, pool };
}
