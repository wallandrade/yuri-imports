import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  balanceRowIdsForDestination,
  debitInventoryAfterClaim,
  finalBalanceAfterPriorDebit,
  inventoryDebitWon,
  inventoryPoolLabel,
  isDeferredDebitPool,
  isInventoryPoolChangeAllowed,
  isRetryableInventoryLockError,
  itemsForPoolRelease,
  logInventoryPoolSwapFailure,
  overlayLockedBalances,
  parseInventoryPool,
  rollbackReleasedPoolDebit,
  runInventoryPoolSwap,
  staleSnapshotBalance,
  withInventoryLockRetry,
  type InventoryMoveItem,
} from "./order-inventory-debit";
import {
  applyInventoryDebitToHold,
  applyInventoryRestoreToHold,
  debitQuantitiesForReservations,
  type PageStockReservationView,
} from "./page-stock-logic";

test("santa catarina é pool próprio e só baixa no Dar baixa agora", () => {
  assert.equal(parseInventoryPool("santa_catarina"), "santa_catarina");
  assert.equal(parseInventoryPool("Santa_Catarina"), "santa_catarina");
  assert.equal(inventoryPoolLabel("santa_catarina"), "Santa Catarina");
  assert.equal(isDeferredDebitPool("santa_catarina"), true);
  assert.equal(parseInventoryPool("santa catarina"), null);
});

test("pedido pendente pode escolher ou trocar pool", () => {
  assert.equal(isInventoryPoolChangeAllowed({
    enviado: false,
    currentlyReserved: false,
    currentPool: null,
    nextPool: "loja",
  }), true);
  assert.equal(isInventoryPoolChangeAllowed({
    enviado: false,
    currentlyReserved: true,
    currentPool: "loja",
    nextPool: "motoboy",
  }), true);
});

test("enviado sem baixa ainda pode escolher pool e dar baixa depois", () => {
  assert.equal(isInventoryPoolChangeAllowed({
    enviado: true,
    currentlyReserved: false,
    currentPool: "loja",
    nextPool: "loja",
  }), true);
  assert.equal(isInventoryPoolChangeAllowed({
    enviado: true,
    currentlyReserved: false,
    currentPool: null,
    nextPool: "motoboy",
  }), true);
  assert.equal(isInventoryPoolChangeAllowed({
    enviado: true,
    currentlyReserved: false,
    currentPool: "loja",
    nextPool: "minas",
  }), true);
});

test("dois cliques simultâneos: só o primeiro affectedRows baixa e solta a reserva", () => {
  let reserved = false;
  const cas = () => {
    if (reserved) return 0;
    reserved = true;
    return 1;
  };
  const first = inventoryDebitWon(cas());
  const second = inventoryDebitWon(cas());
  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(first && !second, true);
});

test("falha no meio da baixa desfaz tudo e o retry não duplica", async () => {
  type Tx = { id: number };
  let reserved = false;
  let stock = 10;
  let movements = 0;
  let openConnections = 0;

  const transaction = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
    const snap = { reserved, stock, movements };
    const tx = { id: 1 };
    openConnections += 1;
    try {
      const result = await fn(tx);
      return result;
    } catch (err) {
      reserved = snap.reserved;
      stock = snap.stock;
      movements = snap.movements;
      throw err;
    } finally {
      openConnections -= 1;
    }
  };

  const claim = async (tx: Tx) => {
    assert.equal(tx.id, 1);
    assert.equal(openConnections, 1);
    if (reserved) return false;
    reserved = true;
    return true;
  };

  const write = (fail: boolean) => async (tx: Tx) => {
    assert.equal(tx.id, 1);
    assert.equal(openConnections, 1);
    stock -= 2;
    movements += 1;
    if (fail) throw new Error("settle");
    return ["notice"];
  };

  await assert.rejects(() => debitInventoryAfterClaim({ transaction, claim, write: write(true) }));
  assert.equal(reserved, false);
  assert.equal(stock, 10);
  assert.equal(movements, 0);
  assert.equal(openConnections, 0);

  const retried = await debitInventoryAfterClaim({ transaction, claim, write: write(false) });
  assert.equal(retried.won, true);
  assert.deepEqual(retried.notices, ["notice"]);
  assert.equal(stock, 8);
  assert.equal(movements, 1);

  const again = await debitInventoryAfterClaim({ transaction, claim, write: write(false) });
  assert.equal(again.won, false);
  assert.equal(stock, 8);
  assert.equal(movements, 1);
  assert.equal(openConnections, 0);
});

type Hold = PageStockReservationView & { productId: string };

const tirzRelease: InventoryMoveItem[] = [{
  productId: "old-tirz",
  productName: "Tirzepatida",
  quantity: 2,
  sourceProductId: "catalog-tirz",
  fallbackProductId: "old-tirz",
}];

const tirzDestination: InventoryMoveItem[] = [{
  productId: "catalog-tirz",
  productName: "Tirzepatida",
  quantity: 2,
  sourceProductId: "catalog-tirz",
  fallbackProductId: "old-tirz",
}];

function settledHold(productId: string): Hold {
  return {
    productId,
    quantity: 2,
    settledQuantity: 2,
    heldUntilDebit: false,
    expiresAt: new Date("2026-12-06T12:00:00Z"),
    releasedAt: new Date("2026-12-06T13:00:00Z"),
    releaseReason: "debited",
  };
}

function moveHolds(rows: Hold[], items: InventoryMoveItem[], direction: "debit" | "restore"): Hold[] {
  const qty = debitQuantitiesForReservations(rows, items);
  return rows.map((row) => {
    const move = qty.get(row.productId.trim().toLowerCase()) ?? 0;
    if (move <= 0) return row;
    return direction === "debit"
      ? applyInventoryDebitToHold(row, move, new Date("2026-12-06T15:00:00Z"))
      : applyInventoryRestoreToHold(row, move);
  });
}

type SwapWorld = {
  stock: Record<string, number>;
  pool: string;
  reserved: boolean;
  holds: Hold[];
  releaseIds: string[];
  rollbackIds: string[];
};

function snapshotWorld(state: SwapWorld): SwapWorld {
  return {
    stock: { ...state.stock },
    pool: state.pool,
    reserved: state.reserved,
    holds: state.holds.map((row) => ({ ...row, expiresAt: new Date(row.expiresAt), releasedAt: row.releasedAt ? new Date(row.releasedAt) : null })),
    releaseIds: [...state.releaseIds],
    rollbackIds: [...state.rollbackIds],
  };
}

test("recadastro: solta e rollback usam o id antigo e o do catálogo", () => {
  const resolved = [{
    productId: "catalog-tirz",
    productName: "Tirzepatida",
    quantity: 2,
    fallbackProductId: "old-tirz",
  }];
  const failed = itemsForPoolRelease(resolved, { ok: false, details: "sem saldo" });
  const again = itemsForPoolRelease(resolved, { ok: false, details: "sem saldo" });
  assert.deepEqual(failed, again);
  assert.equal(failed[0]?.productId, "old-tirz");
  assert.equal(failed[0]?.sourceProductId, "catalog-tirz");
  assert.equal(failed[0]?.fallbackProductId, "old-tirz");

  const picked = itemsForPoolRelease(resolved, {
    ok: true,
    items: [{
      productId: "catalog-tirz",
      productName: "Tirzepatida",
      quantity: 2,
      sourceProductId: "catalog-tirz",
    }],
  });
  assert.equal(picked[0]?.productId, "catalog-tirz");
  assert.equal(picked[0]?.fallbackProductId, "old-tirz");
  assert.deepEqual(itemsForPoolRelease(resolved, {
    ok: true,
    items: [{
      productId: "catalog-tirz",
      productName: "Tirzepatida",
      quantity: 2,
      sourceProductId: "catalog-tirz",
    }],
  }), picked);
});

test("falha no meio da troca desfaz o crédito e o retry não credita de novo", async () => {
  const state: SwapWorld = {
    stock: { motoboy: 1, minas: 5 },
    pool: "motoboy",
    reserved: true,
    holds: [settledHold("old-tirz"), settledHold("outro")],
    releaseIds: [],
    rollbackIds: [],
  };
  let failDestination = true;
  const original = snapshotWorld(state);

  const transaction = async <T>(fn: (tx: { id: number }) => Promise<T>): Promise<T> => {
    const snap = snapshotWorld(state);
    try {
      return await fn({ id: 1 });
    } catch (err) {
      state.stock = snap.stock;
      state.pool = snap.pool;
      state.reserved = snap.reserved;
      state.holds = snap.holds;
      state.releaseIds = snap.releaseIds;
      state.rollbackIds = snap.rollbackIds;
      throw err;
    }
  };

  const run = () => runInventoryPoolSwap({
    transaction,
    lockOrder: async () => ({ inventoryPool: state.pool, inventoryReserved: state.reserved }),
    lockDestinationBalances: async () => {},
    pickDestination: async () => ({ ok: true, items: tirzDestination }),
    fromPool: "motoboy",
    toPool: "minas",
    reserveOnDestination: true,
    releaseItems: tirzRelease,
    applyDelta: async (_tx, pool, items, kind) => {
      if (pool === "motoboy" && kind === "release") state.releaseIds.push(items[0]!.productId);
      if (kind === "reserve" && pool === "minas" && failDestination) throw new Error("falha no destino");
      const sign = kind === "release" ? 1 : -1;
      for (const item of items) state.stock[pool] += sign * item.quantity;
      state.holds = moveHolds(state.holds, items, kind === "release" ? "restore" : "debit");
    },
    saveOrder: async (_tx, pool, reserved) => {
      state.pool = pool;
      state.reserved = reserved;
    },
  });

  await assert.rejects(run, /falha no destino/);
  assert.deepEqual(state.stock, original.stock);
  assert.equal(state.pool, "motoboy");
  assert.equal(state.reserved, true);
  assert.equal(state.holds[0]?.settledQuantity, 2);
  assert.equal(state.holds[0]?.releaseReason, "debited");
  assert.equal(state.holds[1]?.settledQuantity, 2);

  failDestination = false;
  const retried = await run();
  assert.equal(retried.ok, true);
  if (retried.ok) assert.equal(retried.alreadyApplied, false);
  assert.deepEqual(state.stock, { motoboy: 3, minas: 3 });
  assert.equal(state.pool, "minas");
  assert.equal(state.reserved, true);
  assert.equal(state.holds.find((row) => row.productId === "old-tirz")?.releaseReason, "debited");
  assert.equal(state.holds.find((row) => row.productId === "old-tirz")?.settledQuantity, 2);
  assert.equal(state.holds.find((row) => row.productId === "outro")?.settledQuantity, 2);

  const again = await run();
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.alreadyApplied, true);
  assert.deepEqual(state.stock, { motoboy: 3, minas: 3 });
});

test("destino sem estoque não credita a origem nem muda o pool", async () => {
  const state: SwapWorld = {
    stock: { motoboy: 1, minas: 0 },
    pool: "motoboy",
    reserved: true,
    holds: [settledHold("old-tirz"), settledHold("catalog-tirz")],
    releaseIds: [],
    rollbackIds: [],
  };
  let moves = 0;

  const run = () => runInventoryPoolSwap({
    transaction: async (fn) => fn({ id: 1 }),
    lockOrder: async () => ({ inventoryPool: state.pool, inventoryReserved: state.reserved }),
    lockDestinationBalances: async () => {},
    pickDestination: async () => ({ ok: false, details: "Tirzepatida (precisa 2, disponível 0)" }),
    fromPool: "motoboy",
    toPool: "minas",
    reserveOnDestination: true,
    releaseItems: tirzRelease,
    applyDelta: async () => {
      moves += 1;
    },
    saveOrder: async () => {
      throw new Error("pedido não muda quando o destino não tem saldo");
    },
  });

  const first = await run();
  assert.deepEqual(first, {
    ok: false,
    error: "INSUFFICIENT_STOCK",
    details: "Tirzepatida (precisa 2, disponível 0)",
  });
  assert.equal(moves, 0);
  assert.deepEqual(state.stock, { motoboy: 1, minas: 0 });
  assert.equal(state.pool, "motoboy");
  assert.equal(state.reserved, true);
  for (const row of state.holds) {
    assert.equal(row.settledQuantity, 2);
    assert.equal(row.releaseReason, "debited");
  }

  const second = await run();
  assert.equal(second.ok, false);
  assert.equal(moves, 0);
  assert.deepEqual(state.stock, { motoboy: 1, minas: 0 });
});

test("outro pedido consome o destino entre a leitura e a baixa", async () => {
  let destination = 5;
  const staleReadWouldDebit = destination >= 2;
  assert.equal(staleReadWouldDebit, true);
  destination = 0;

  const state: SwapWorld = {
    stock: { motoboy: 1, minas: 0 },
    pool: "motoboy",
    reserved: true,
    holds: [settledHold("old-tirz")],
    releaseIds: [],
    rollbackIds: [],
  };
  let lockedBalances = false;
  let moves = 0;

  const result = await runInventoryPoolSwap({
    transaction: async (fn) => fn({ id: 1 }),
    lockOrder: async () => {
      assert.equal(lockedBalances, false);
      return { inventoryPool: state.pool, inventoryReserved: state.reserved };
    },
    lockDestinationBalances: async () => {
      lockedBalances = true;
    },
    pickDestination: async () => {
      assert.equal(lockedBalances, true);
      if (destination < 2) {
        return { ok: false, details: "Tirzepatida (precisa 2, disponível 0)" };
      }
      return { ok: true, items: tirzDestination };
    },
    fromPool: "motoboy",
    toPool: "minas",
    reserveOnDestination: true,
    releaseItems: tirzRelease,
    applyDelta: async () => {
      moves += 1;
      state.stock.motoboy += 2;
    },
    saveOrder: async () => {
      state.pool = "minas";
    },
  });

  assert.deepEqual(result, {
    ok: false,
    error: "INSUFFICIENT_STOCK",
    details: "Tirzepatida (precisa 2, disponível 0)",
  });
  assert.equal(moves, 0);
  assert.equal(state.stock.motoboy, 1);
  assert.equal(state.pool, "motoboy");
  assert.equal(state.reserved, true);
  assert.equal(state.holds[0]?.releaseReason, "debited");
  assert.equal(state.holds[0]?.settledQuantity, 2);
});

test("duas trocas ao mesmo tempo creditam uma vez só", async () => {
  const state: SwapWorld = {
    stock: { motoboy: 1, minas: 5 },
    pool: "motoboy",
    reserved: true,
    holds: [settledHold("old-tirz")],
    releaseIds: [],
    rollbackIds: [],
  };
  let held = false;
  const waiters: Array<() => void> = [];
  const transaction = async <T>(fn: (tx: { id: number }) => Promise<T>): Promise<T> => {
    while (held) await new Promise<void>((resolve) => waiters.push(resolve));
    held = true;
    const snap = snapshotWorld(state);
    try {
      return await fn({ id: 1 });
    } catch (err) {
      state.stock = snap.stock;
      state.pool = snap.pool;
      state.reserved = snap.reserved;
      state.holds = snap.holds;
      throw err;
    } finally {
      held = false;
      waiters.shift()?.();
    }
  };
  const once = () => runInventoryPoolSwap({
    transaction,
    lockOrder: async () => ({ inventoryPool: state.pool, inventoryReserved: state.reserved }),
    fromPool: "motoboy",
    toPool: "minas",
    reserveOnDestination: true,
    releaseItems: tirzRelease,
    lockDestinationBalances: async () => {},
    pickDestination: async () => ({ ok: true, items: tirzDestination }),
    applyDelta: async (_tx, pool, items, kind) => {
      await Promise.resolve();
      const sign = kind === "release" ? 1 : -1;
      for (const item of items) state.stock[pool] += sign * item.quantity;
      state.holds = moveHolds(state.holds, items, kind === "release" ? "restore" : "debit");
    },
    saveOrder: async (_tx, pool, reserved) => {
      state.pool = pool;
      state.reserved = reserved;
    },
  });
  const [left, right] = await Promise.all([once(), once()]);
  const applied = [left, right].filter((row) => row.ok && row.alreadyApplied === false);
  const replay = [left, right].filter((row) => row.ok && row.alreadyApplied === true);
  assert.equal(applied.length, 1);
  assert.equal(replay.length, 1);
  assert.deepEqual(state.stock, { motoboy: 3, minas: 3 });
  assert.equal(state.holds[0]?.releaseReason, "debited");
});

test("rollback que falha não é engolido e o log não leva cliente nem senha", async () => {
  await assert.rejects(
    () => rollbackReleasedPoolDebit(async () => {
      throw new Error("senha 123456 cliente Maria 123.456.789-00");
    }),
    /senha 123456/,
  );

  const lines: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args);
  };
  try {
    logInventoryPoolSwapFailure(
      "ped-1",
      "motoboy",
      "minas",
      new Error("senha 123456 cliente Maria 123.456.789-00"),
    );
  } finally {
    console.error = original;
  }
  const text = JSON.stringify(lines);
  assert.match(text, /ped-1/);
  assert.match(text, /motoboy/);
  assert.match(text, /minas/);
  assert.equal(text.includes("Maria"), false);
  assert.equal(text.includes("123456"), false);
  assert.equal(text.includes("123.456.789-00"), false);

  const route = readFileSync(new URL("../routes/orders.ts", import.meta.url), "utf8");
  const handlerAt = route.indexOf('"/admin/orders/:id/inventory-pool"');
  const nextAt = route.indexOf('"/admin/orders/:id/shipments/', handlerAt);
  const body = route.slice(handlerAt, nextAt);
  assert.match(body, /swapOrderInventoryPool\(/);
  assert.equal(body.includes("rollbackReleasedPoolDebit"), false);
  assert.ok(body.indexOf("authorizeInventoryExit") < body.indexOf("swapOrderInventoryPool"));
  const lib = readFileSync(new URL("./order-inventory-debit.ts", import.meta.url), "utf8");
  assert.match(lib, /lockDestinationBalanceRows/);
  const locks = lib.split('.for("update")').length - 1;
  assert.ok(locks >= 2);
  const swapFn = lib.slice(lib.indexOf("export async function runInventoryPoolSwap"));
  const insufficientAt = swapFn.indexOf("INSUFFICIENT_STOCK");
  const releaseAt = swapFn.indexOf('args.applyDelta');
  assert.ok(insufficientAt > 0 && releaseAt > insufficientAt);
  assert.equal(lib.includes('console.error("Rollback inventory reserve failed:"'), false);
});

test("a releitura travada zera o saldo que outro pedido já consumiu", () => {
  const ids = balanceRowIdsForDestination([{
    productId: "catalog-tirz",
    productName: "Tirzepatida",
    quantity: 2,
    fallbackProductId: "old-tirz",
  }]);
  assert.deepEqual(ids, ["catalog-tirz", "old-tirz"]);
  const rows = overlayLockedBalances(
    [{ productId: "catalog-tirz", productName: "Tirzepatida", quantity: 5 }],
    ids,
    [{ productId: "catalog-tirz", quantity: 0 }],
  );
  const catalog = rows.find((row) => row.productId === "catalog-tirz");
  const oldId = rows.find((row) => row.productId === "old-tirz");
  assert.equal(catalog?.quantity, 0);
  assert.equal(oldId?.quantity, 0);
});

test("baixa concorrente antes do lock deixa o saldo exato", () => {
  const starting = 10;
  const snapshot = starting;
  const priorDebit = 2;
  const ourDebit = 2;
  const liveAfterOther = snapshot - priorDebit;
  const exact = finalBalanceAfterPriorDebit(starting, priorDebit, ourDebit);
  assert.equal(liveAfterOther, 8);
  assert.equal(exact, 6);
  assert.equal(staleSnapshotBalance(snapshot, ourDebit), 8);
  assert.notEqual(exact, staleSnapshotBalance(snapshot, ourDebit));
  assert.equal(finalBalanceAfterPriorDebit(starting, 9, 2), null);

  const lib = readFileSync(new URL("./order-inventory-debit.ts", import.meta.url), "utf8");
  assert.match(lib, /atomicBalance: true/);
  const helpers = readFileSync(new URL("./reshipments.ts", import.meta.url), "utf8");
  assert.match(helpers, /quantity\} \+ \$\{qty\}/);
  assert.match(helpers, /gte\(table\.quantity, -qty\)/);
  assert.equal(helpers.split("Math.max(0, current + delta)").length - 1, 4);
});

test("ids de saldo travam em ordem e deadlock repete a transação", async () => {
  const ids = balanceRowIdsForDestination([
    {
      productId: "z-catalog",
      productName: "Tirzepatida",
      quantity: 1,
      fallbackProductId: "m-old",
    },
  ], [
    { productId: "a-orphan", productName: "Tirzepatida", quantity: 4 },
    { productId: "z-other", productName: "Outro", quantity: 9 },
  ]);
  assert.deepEqual(ids, ["a-orphan", "m-old", "z-catalog"]);

  const deadlock = Object.assign(new Error("deadlock"), { errno: 1213, code: "ER_LOCK_DEADLOCK" });
  const wrapped = new Error("driver");
  (wrapped as Error & { cause?: unknown }).cause = Object.assign(new Error("wait"), { errno: 1205, code: "ER_LOCK_WAIT_TIMEOUT" });
  assert.equal(isRetryableInventoryLockError(deadlock), true);
  assert.equal(isRetryableInventoryLockError(wrapped), true);
  assert.equal(isRetryableInventoryLockError(new Error("outro")), false);

  let attempts = 0;
  const done = await withInventoryLockRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw deadlock;
    return "ok";
  });
  assert.equal(done, "ok");
  assert.equal(attempts, 3);

  let refused = 0;
  await assert.rejects(withInventoryLockRetry(async () => {
    refused += 1;
    throw new Error("sem saldo");
  }));
  assert.equal(refused, 1);

  const lib = readFileSync(new URL("./order-inventory-debit.ts", import.meta.url), "utf8");
  const lockFn = lib.slice(
    lib.indexOf("export async function lockDestinationBalanceRows"),
    lib.indexOf("export async function pickDestinationAfterLock"),
  );
  assert.match(lockFn, /\.orderBy\(asc\(/);
  assert.equal(lockFn.split('.for("update")').length - 1, 4);
  const swapFn = lib.slice(lib.indexOf("export async function swapOrderInventoryPool"));
  assert.equal(swapFn.includes("balanceRowIdsForDestination(params.resolvedItems)"), false);
});

test("enviado com baixa feita não troca de pool (exige Pendente)", () => {
  assert.equal(isInventoryPoolChangeAllowed({
    enviado: true,
    currentlyReserved: true,
    currentPool: "loja",
    nextPool: "motoboy",
  }), false);
  assert.equal(isInventoryPoolChangeAllowed({
    enviado: true,
    currentlyReserved: true,
    currentPool: "loja",
    nextPool: "loja",
  }), true);
});
