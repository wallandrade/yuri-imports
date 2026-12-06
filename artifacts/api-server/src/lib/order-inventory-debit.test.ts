import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { debitInventoryAfterClaim, inventoryDebitWon, inventoryPoolLabel, isDeferredDebitPool, isInventoryPoolChangeAllowed, parseInventoryPool, rollbackReleasedPoolDebit } from "./order-inventory-debit";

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

test("troca Motoboy para Minas sem estoque devolve a baixa e o retry não credita de novo", async () => {
  const qty = 2;
  const start = { motoboy: 3, minas: 0, pageSettled: true, pool: "motoboy", reserved: true };
  let state = { ...start };

  const attempt = async () => {
    state = { ...state, motoboy: state.motoboy + qty, pageSettled: false };
    const destinationHasStock = state.minas >= qty;
    if (!destinationHasStock) {
      await rollbackReleasedPoolDebit(async () => {
        state = { ...state, motoboy: state.motoboy - qty, pageSettled: true };
      });
      return "INSUFFICIENT_STOCK" as const;
    }
    return "ok" as const;
  };

  assert.equal(await attempt(), "INSUFFICIENT_STOCK");
  assert.deepEqual(state, start);
  assert.equal(await attempt(), "INSUFFICIENT_STOCK");
  assert.deepEqual(state, start);

  const route = readFileSync(new URL("../routes/orders.ts", import.meta.url), "utf8");
  const rollbackAt = route.indexOf("await rollbackReleasedPoolDebit");
  assert.ok(rollbackAt > 0);
  const afterRollback = route.slice(rollbackAt, rollbackAt + 900);
  assert.match(afterRollback, /kind: "reserve"/);
  assert.match(afterRollback, /INSUFFICIENT_STOCK/);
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
