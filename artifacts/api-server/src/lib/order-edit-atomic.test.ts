import assert from "node:assert/strict";
import test from "node:test";
import { orderEditWillCreditWallet, saveOrderEditWithSurplus, WalletCreditFailed } from "./order-edit-surplus-policy";

type MemoryState = {
  ledger: number[];
  total: number;
  storeCreditUsed: number;
};

function memoryDb(initial: MemoryState) {
  const state: MemoryState = { ...initial, ledger: [...initial.ledger] };
  return {
    state,
    async transaction<T>(fn: (tx: MemoryState) => Promise<T>): Promise<T> {
      const snapshot: MemoryState = { ...state, ledger: [...state.ledger] };
      try {
        return await fn(state);
      } catch (err) {
        state.ledger = snapshot.ledger;
        state.total = snapshot.total;
        state.storeCreditUsed = snapshot.storeCreditUsed;
        throw err;
      }
    },
  };
}

test("falha no update do pedido desfaz o crédito e a nova gravação devolve uma vez", async () => {
  const db = memoryDb({ ledger: [], total: 50, storeCreditUsed: 50 });
  let failOrderUpdate = true;

  await assert.rejects(
    () => saveOrderEditWithSurplus<MemoryState>({
      transaction: (fn) => db.transaction(fn),
      expectedCredit: 20,
      writeOrder: async (tx) => {
        tx.total = 30;
      },
      creditSurplus: async (tx) => {
        tx.ledger.push(20);
        if (failOrderUpdate) throw new Error("order update failed");
        tx.storeCreditUsed = 30;
        return { credited: 20, skipped: null, balance: 20, userId: "cliente" };
      },
    }),
    /order update failed/,
  );
  assert.deepEqual(db.state.ledger, []);
  assert.equal(db.state.total, 50);
  assert.equal(db.state.storeCreditUsed, 50);

  failOrderUpdate = false;
  const saved = await saveOrderEditWithSurplus<MemoryState>({
    transaction: (fn) => db.transaction(fn),
    expectedCredit: 20,
    writeOrder: async (tx) => {
      tx.total = 30;
    },
    creditSurplus: async (tx) => {
      tx.ledger.push(20);
      tx.storeCreditUsed = 30;
      return { credited: 20, skipped: null, balance: 20, userId: "cliente" };
    },
  });
  assert.equal(saved.credited, 20);
  assert.deepEqual(db.state.ledger, [20]);
  assert.equal(db.state.total, 30);
  assert.equal(db.state.storeCreditUsed, 30);
});

test("falha genérica no crédito e update sem efeito revertem a edição", async () => {
  const failed = memoryDb({ ledger: [], total: 50, storeCreditUsed: 50 });
  await assert.rejects(
    () => saveOrderEditWithSurplus<MemoryState>({
      transaction: (fn) => failed.transaction(fn),
      expectedCredit: 20,
      writeOrder: async (tx) => {
        tx.total = 30;
      },
      creditSurplus: async () => {
        throw new Error("insert failed");
      },
    }),
    /insert failed/,
  );
  assert.equal(failed.state.total, 50);
  assert.deepEqual(failed.state.ledger, []);

  const untouched = memoryDb({ ledger: [], total: 50, storeCreditUsed: 50 });
  await assert.rejects(
    () => saveOrderEditWithSurplus<MemoryState>({
      transaction: (fn) => untouched.transaction(fn),
      expectedCredit: 20,
      writeOrder: async (tx) => {
        tx.total = 30;
      },
      creditSurplus: async () => ({ credited: 0, skipped: "zero_applied", balance: 0, userId: "cliente" }),
    }),
    (err: unknown) => err instanceof WalletCreditFailed,
  );
  assert.equal(untouched.state.total, 50);
  assert.equal(untouched.state.storeCreditUsed, 50);
});

test("pedido cancelado sem conta salva e não pede carteira", async () => {
  assert.equal(orderEditWillCreditWallet("cancelled", 20, false), false);
  assert.equal(orderEditWillCreditWallet("cancelado", 20, false), false);
  assert.equal(orderEditWillCreditWallet("paid", 20, false), true);
  assert.equal(orderEditWillCreditWallet("pending", 0, false), false);
  assert.equal(orderEditWillCreditWallet("completed", 0, false), false);
  const db = memoryDb({ ledger: [], total: 80, storeCreditUsed: 0 });
  const saved = await saveOrderEditWithSurplus<MemoryState>({
    transaction: (fn) => db.transaction(fn),
    expectedCredit: 0,
    writeOrder: async (tx) => {
      tx.total = 60;
    },
    creditSurplus: async () => ({ credited: 0, skipped: "cancelled", balance: null, userId: null }),
  });
  assert.equal(saved.skipped, "cancelled");
  assert.equal(db.state.total, 60);
  assert.deepEqual(db.state.ledger, []);
});

test("sem conta desfaz o pedido e não deixa lançamento", async () => {
  const db = memoryDb({ ledger: [], total: 50, storeCreditUsed: 50 });
  await assert.rejects(
    () => saveOrderEditWithSurplus<MemoryState>({
      transaction: (fn) => db.transaction(fn),
      expectedCredit: 20,
      writeOrder: async (tx) => {
        tx.total = 30;
      },
      creditSurplus: async () => ({ credited: 0, skipped: "no_account", balance: null, userId: null }),
    }),
    (err: unknown) => err instanceof WalletCreditFailed,
  );
  assert.deepEqual(db.state.ledger, []);
  assert.equal(db.state.total, 50);
  assert.equal(db.state.storeCreditUsed, 50);
});
