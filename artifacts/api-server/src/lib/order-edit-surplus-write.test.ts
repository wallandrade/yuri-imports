import assert from "node:assert/strict";
import test from "node:test";
import {
  executeClaimOnStore,
  executeOrderEditOnStore,
  type OrderEditLockedRow,
  type OrderEditStore,
  type OrderEditWrite,
} from "./order-edit-surplus-write";

function memoryStore(initial: OrderEditLockedRow) {
  let row = { ...initial };
  let snapshot: OrderEditLockedRow | null = null;
  const writes: OrderEditWrite[] = [];
  let credits = 0;
  const store: OrderEditStore = {
    async lock() {
      return { ...row };
    },
    async write(_orderId, update) {
      writes.push(update);
      row = {
        ...row,
        discountAmount: update.values.discountAmount != null
          ? Number(update.values.discountAmount)
          : row.discountAmount,
        total: update.values.total != null ? Number(update.values.total) : row.total,
        status: update.values.status != null ? String(update.values.status) : row.status,
        paidAmount: update.values.paidAmount != null ? Number(update.values.paidAmount) : row.paidAmount,
        storeCreditWithheldFromEdit: row.storeCreditWithheldFromEdit + update.withholdDelta,
        storeCreditFromEdit: row.storeCreditFromEdit + update.fromEditDelta,
        editDiscountGranted: row.editDiscountGranted + (update.grantDelta || 0),
        userId: update.userId || row.userId,
      };
    },
    async savepoint() {
      snapshot = { ...row };
    },
    async rollbackSavepoint() {
      if (snapshot) row = { ...snapshot };
    },
    async releaseSavepoint() {
      snapshot = null;
    },
  };
  return {
    store,
    writes,
    credits: () => credits,
    noteCredit() { credits += 1; },
    undoCredit() { credits = Math.max(0, credits - 1); },
    read: () => ({ ...row }),
  };
}

function baseRow(extra: Partial<OrderEditLockedRow> = {}): OrderEditLockedRow {
  return {
    id: "ped-1",
    userId: "cli-1",
    clientEmail: null,
    clientDocument: null,
    discountAmount: 0,
    total: 200,
    paidAmount: 200,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
    editDiscountGranted: 0,
    status: "paid",
    ...extra,
  };
}

test("a edicao grava desconto e retido no mesmo update", async () => {
  const db = memoryStore(baseRow());
  const saved = await executeOrderEditOnStore({
    orderId: "ped-1",
    store: db.store,
    patch: { subtotal: "200.00" },
    chargeBase: 200,
    nextDiscountAmount: 30,
    skipWallet: false,
    resolveUserId: async () => "cli-1",
    credit: async () => {
      throw new Error("nao devia creditar");
    },
  });
  assert.equal(saved.skipped, "discount_withheld");
  assert.equal(saved.withheld, 30);
  assert.equal(db.writes.length, 1);
  assert.equal(db.writes[0].values.discountAmount, "30.00");
  assert.equal(db.writes[0].withholdDelta, 30);
  assert.equal(db.writes[0].fromEditDelta, 0);
  assert.equal("storeCreditWithheldFromEdit" in db.writes[0].values, false);
  assert.equal(db.read().storeCreditWithheldFromEdit, 30);
  assert.equal(db.read().discountAmount, 30);
});

test("falha ao creditar a carteira mantem o desconto retido e o claim nao credita de novo", async () => {
  const db = memoryStore(baseRow({ total: 440, paidAmount: 440 }));
  const saved = await executeOrderEditOnStore({
    orderId: "ped-1",
    store: db.store,
    patch: {},
    chargeBase: 350,
    nextDiscountAmount: 40,
    skipWallet: false,
    resolveUserId: async () => "cli-1",
    credit: async () => {
      throw new Error("carteira fora");
    },
  });
  assert.equal(saved.skipped, "credit_error");
  assert.equal(saved.withheld, 40);
  assert.equal(saved.credited, 0);
  assert.equal(db.read().storeCreditWithheldFromEdit, 40);
  assert.equal(db.read().storeCreditFromEdit, 0);
  assert.equal(db.read().discountAmount, 40);

  const claim = await executeClaimOnStore({
    orderId: "ped-1",
    store: db.store,
    resolveUserId: async () => "cli-1",
    credit: async ({ amount }) => {
      db.noteCredit();
      return { applied: amount, balance: amount };
    },
  });
  assert.equal(claim.credited, 90);
  assert.equal(db.read().storeCreditFromEdit, 90);
  const again = await executeClaimOnStore({
    orderId: "ped-1",
    store: db.store,
    resolveUserId: async () => "cli-1",
    credit: async () => {
      throw new Error("segunda vez");
    },
  });
  assert.equal(again.credited, 0);
  assert.equal(db.read().storeCreditFromEdit, 90);
});

test("desfazer o desconto abate o retido na mesma gravacao", async () => {
  const db = memoryStore(baseRow());
  await executeOrderEditOnStore({
    orderId: "ped-1",
    store: db.store,
    patch: {},
    chargeBase: 200,
    nextDiscountAmount: 30,
    skipWallet: false,
    resolveUserId: async () => "cli-1",
    credit: async ({ amount }) => ({ applied: amount, balance: amount }),
  });
  const undone = await executeOrderEditOnStore({
    orderId: "ped-1",
    store: db.store,
    patch: {},
    chargeBase: 200,
    nextDiscountAmount: 0,
    skipWallet: false,
    resolveUserId: async () => "cli-1",
    credit: async () => {
      throw new Error("nao ha sobra");
    },
  });
  assert.equal(undone.released, 30);
  assert.equal(undone.skipped, "no_surplus");
  assert.equal(db.read().storeCreditWithheldFromEdit, 0);
  assert.equal(db.read().total, 200);
  assert.equal(db.read().status, "paid");
  const last = db.writes[db.writes.length - 1];
  assert.equal(last.values.discountAmount, "0.00");
  assert.equal(last.withholdDelta, -30);
});

test("sem conta nao credita a reducao de itens e o desconto continua retido", async () => {
  const db = memoryStore(baseRow({ total: 440, paidAmount: 440, userId: null }));
  const saved = await executeOrderEditOnStore({
    orderId: "ped-1",
    store: db.store,
    patch: {},
    chargeBase: 350,
    nextDiscountAmount: 40,
    skipWallet: false,
    resolveUserId: async () => null,
    credit: async () => {
      throw new Error("sem conta nao credita");
    },
  });
  assert.equal(saved.skipped, "no_account");
  assert.equal(saved.credited, 0);
  assert.equal(db.read().storeCreditWithheldFromEdit, 40);
  assert.equal(db.read().storeCreditFromEdit, 0);
});

test("desconto absorvido em duas edicoes nao vai para a carteira", async () => {
  const db = memoryStore(baseRow({ total: 100, paidAmount: 100 }));
  const first = await executeOrderEditOnStore({
    orderId: "ped-1",
    store: db.store,
    patch: {},
    chargeBase: 150,
    nextDiscountAmount: 50,
    skipWallet: false,
    resolveUserId: async () => "cli-1",
    credit: async () => { throw new Error("sem sobra"); },
  });
  assert.equal(first.credited, 0);
  assert.equal(first.withheld, 0);
  assert.equal(db.read().editDiscountGranted, 50);
  assert.equal(db.read().total, 100);
  const second = await executeOrderEditOnStore({
    orderId: "ped-1",
    store: db.store,
    patch: {},
    chargeBase: 100,
    nextDiscountAmount: 50,
    skipWallet: false,
    resolveUserId: async () => "cli-1",
    credit: async () => { throw new Error("nao pode creditar o desconto"); },
  });
  assert.equal(second.credited, 0);
  assert.equal(second.withheld, 50);
  assert.equal(db.read().storeCreditFromEdit, 0);
  assert.equal(db.read().editDiscountGranted, 50);
  assert.equal(db.read().storeCreditWithheldFromEdit, 50);
});

test("pedido cancelado nao manda reducao para a carteira", async () => {
  const db = memoryStore(baseRow({ status: "cancelled", total: 100, paidAmount: 100 }));
  const saved = await executeOrderEditOnStore({
    orderId: "ped-1",
    store: db.store,
    patch: {},
    chargeBase: 60,
    nextDiscountAmount: 0,
    skipWallet: false,
    resolveUserId: async () => "cli-1",
    credit: async () => { throw new Error("cancelado nao credita"); },
  });
  assert.equal(saved.skipped, "cancelled");
  assert.equal(saved.credited, 0);
  assert.equal(saved.withheld, 0);
  assert.equal(db.read().storeCreditFromEdit, 0);
  assert.equal(db.read().storeCreditWithheldFromEdit, 0);
});

test("claim respeita o que ja ficou retido", async () => {
  const db = memoryStore(baseRow({
    discountAmount: 30,
    total: 170,
    storeCreditWithheldFromEdit: 30,
  }));
  const claim = await executeClaimOnStore({
    orderId: "ped-1",
    store: db.store,
    resolveUserId: async () => "cli-1",
    credit: async () => {
      throw new Error("nao credita retido");
    },
  });
  assert.equal(claim.credited, 0);
  assert.equal(db.writes.length, 0);
});
