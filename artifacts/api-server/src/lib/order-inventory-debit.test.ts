import assert from "node:assert/strict";
import test from "node:test";

import { debitInventoryAfterClaim, inventoryDebitWon, inventoryPoolLabel, isDeferredDebitPool, isInventoryPoolChangeAllowed, parseInventoryPool } from "./order-inventory-debit";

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
