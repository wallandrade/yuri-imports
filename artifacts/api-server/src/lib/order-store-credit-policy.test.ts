import assert from "node:assert/strict";
import test from "node:test";
import {
  applySerializedAbatements,
  isOrderOpenForStoreCredit,
  nextTotalsAfterStoreCreditApply,
  storeCreditOutcomeAfterDebit,
  remainingOrderPayable,
  storeCreditAmountToApply,
} from "./order-store-credit-policy";

test("pedido pendente sem pago tem o total restante", () => {
  assert.equal(remainingOrderPayable({ status: "pending", total: 423, paidAmount: null }), 423);
});

test("pedido pago ou cancelado nao tem restante", () => {
  assert.equal(remainingOrderPayable({ status: "paid", total: 423, paidAmount: null }), 0);
  assert.equal(remainingOrderPayable({ status: "cancelled", total: 423, paidAmount: null }), 0);
});

test("diferenca em aberto no pago ou concluido pode abater saldo", () => {
  assert.equal(remainingOrderPayable({ status: "paid", total: 150, paidAmount: 100 }), 50);
  assert.equal(remainingOrderPayable({ status: "completed", total: 150, paidAmount: 100 }), 50);
  assert.equal(remainingOrderPayable({ status: "awaiting_payment", total: 150, paidAmount: 100 }), 50);
});

test("paidAmount reduz o que ainda da para abater", () => {
  assert.equal(remainingOrderPayable({ status: "pending", total: 423, paidAmount: 100 }), 323);
});

test("abate o menor entre saldo e restante", () => {
  assert.equal(storeCreditAmountToApply(423, 80), 80);
  assert.equal(storeCreditAmountToApply(50, 80), 50);
  assert.equal(storeCreditAmountToApply(423, 0), 0);
});

test("abate parcial reduz o total e mantem pendente", () => {
  const next = nextTotalsAfterStoreCreditApply({
    remaining: 423,
    availableBalance: 80,
    currentTotal: 423,
    currentStoreCreditUsed: 0,
    currentPaymentMethod: "pix",
    currentStatus: "pending",
  });
  assert.equal(next.toApply, 80);
  assert.equal(next.nextTotal, 343);
  assert.equal(next.nextStoreCreditUsed, 80);
  assert.equal(next.nextStatus, "pending");
  assert.equal(next.nextPaymentMethod, "pix");
  assert.equal(next.fullyCovered, false);
});

test("abate total marca pago com saldo da loja", () => {
  const next = nextTotalsAfterStoreCreditApply({
    remaining: 423,
    availableBalance: 500,
    currentTotal: 423,
    currentStoreCreditUsed: 0,
    currentPaymentMethod: "pix",
    currentStatus: "pending",
  });
  assert.equal(next.toApply, 423);
  assert.equal(next.nextTotal, 423);
  assert.equal(next.nextStoreCreditUsed, 423);
  assert.equal(next.nextStatus, "paid");
  assert.equal(next.nextPaymentMethod, "store_credit");
  assert.equal(next.fullyCovered, true);
});

test("abate da diferença mantém o total e quita com paidAmount mais crédito", () => {
  const next = nextTotalsAfterStoreCreditApply({
    remaining: 50,
    availableBalance: 50,
    currentTotal: 150,
    currentStoreCreditUsed: 0,
    currentPaymentMethod: "pix",
    currentStatus: "awaiting_payment",
    paidAmount: 100,
  });
  assert.equal(next.nextTotal, 150);
  assert.equal(next.nextPaidAmount, 100);
  assert.equal(next.nextStoreCreditUsed, 50);
  assert.equal(next.fullyCovered, true);
  assert.equal(next.remainingAfter, 0);
  assert.equal(next.nextStatus, "paid");
  assert.equal(100 + next.nextStoreCreditUsed >= next.nextTotal, true);
});

test("abate da diferença em concluído não rebaixa para pago", () => {
  const next = nextTotalsAfterStoreCreditApply({
    remaining: 50,
    availableBalance: 50,
    currentTotal: 150,
    currentStoreCreditUsed: 0,
    currentPaymentMethod: "pix",
    currentStatus: "completed",
    paidAmount: 100,
  });
  assert.equal(next.nextTotal, 150);
  assert.equal(next.nextStatus, "completed");
  assert.equal(next.fullyCovered, true);
});

test("awaiting_payment com crédito já na carteira mostra a diferença efetiva", () => {
  assert.equal(remainingOrderPayable({
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    storeCreditFromEdit: 20,
  }), 70);
  assert.equal(remainingOrderPayable({
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    storeCreditUsed: 20,
  }), 30);
});

test("dois abates parciais quitam 50 e o terceiro não debita", () => {
  const firstDue = remainingOrderPayable({
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    storeCreditUsed: 0,
  });
  assert.equal(firstDue, 50);
  const first = nextTotalsAfterStoreCreditApply({
    remaining: firstDue,
    availableBalance: 20,
    currentTotal: 150,
    currentStoreCreditUsed: 0,
    currentStatus: "awaiting_payment",
    paidAmount: 100,
  });
  assert.equal(first.toApply, 20);
  assert.equal(first.nextTotal, 150);
  assert.equal(first.remainingAfter, 30);
  const secondDue = remainingOrderPayable({
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    storeCreditUsed: first.nextStoreCreditUsed,
  });
  assert.equal(secondDue, 30);
  const second = nextTotalsAfterStoreCreditApply({
    remaining: secondDue,
    availableBalance: 80,
    currentTotal: 150,
    currentStoreCreditUsed: first.nextStoreCreditUsed,
    currentStatus: "awaiting_payment",
    paidAmount: 100,
  });
  assert.equal(second.toApply, 30);
  assert.equal(second.nextStoreCreditUsed, 50);
  assert.equal(second.nextTotal, 150);
  assert.equal(second.fullyCovered, true);
  assert.equal(remainingOrderPayable({
    status: second.nextStatus,
    total: 150,
    paidAmount: 100,
    storeCreditUsed: second.nextStoreCreditUsed,
  }), 0);
});

test("pendente de 100 com abate de 30 fica 70 e o segundo cobra 70", () => {
  const firstDue = remainingOrderPayable({ status: "pending", total: 100, paidAmount: null, storeCreditUsed: 0 });
  assert.equal(firstDue, 100);
  const first = nextTotalsAfterStoreCreditApply({
    remaining: 30,
    availableBalance: 30,
    currentTotal: 100,
    currentStoreCreditUsed: 0,
    currentStatus: "pending",
    paidAmount: null,
  });
  assert.equal(first.toApply, 30);
  assert.equal(first.nextTotal, 70);
  assert.equal(first.nextStoreCreditUsed, 30);
  assert.equal(first.fullyCovered, false);
  assert.equal(first.nextStatus, "pending");
  const secondDue = remainingOrderPayable({
    status: "pending",
    total: first.nextTotal,
    paidAmount: null,
    storeCreditUsed: first.nextStoreCreditUsed,
    subtotal: 100,
  });
  assert.equal(secondDue, 70);
  const partial = nextTotalsAfterStoreCreditApply({
    remaining: secondDue,
    availableBalance: 40,
    currentTotal: first.nextTotal,
    currentStoreCreditUsed: first.nextStoreCreditUsed,
    currentStatus: "pending",
    paidAmount: null,
    subtotal: 100,
  });
  assert.equal(partial.toApply, 40);
  assert.equal(partial.fullyCovered, false);
  assert.equal(partial.nextStoreCreditUsed, 70);
  const second = nextTotalsAfterStoreCreditApply({
    remaining: secondDue,
    availableBalance: 200,
    currentTotal: first.nextTotal,
    currentStoreCreditUsed: first.nextStoreCreditUsed,
    currentStatus: "pending",
    paidAmount: null,
    subtotal: 100,
  });
  assert.equal(second.toApply, 70);
  assert.equal(second.nextStoreCreditUsed, 100);
  assert.equal(second.nextTotal, 100);
  assert.equal(second.fullyCovered, true);
  assert.equal(second.nextStatus, "paid");
});

test("abate da diferença de crédito cobra no máximo 50 e não reduz o total", () => {
  const due = remainingOrderPayable({
    status: "awaiting_payment",
    total: 150,
    paidAmount: null,
    storeCreditUsed: 100,
  });
  assert.equal(due, 50);
  const applied = nextTotalsAfterStoreCreditApply({
    remaining: due,
    availableBalance: 200,
    currentTotal: 150,
    currentStoreCreditUsed: 100,
    currentStatus: "awaiting_payment",
    paidAmount: null,
  });
  assert.equal(applied.toApply, 50);
  assert.equal(applied.nextTotal, 150);
  assert.equal(applied.nextStoreCreditUsed, 150);
  assert.equal(applied.fullyCovered, true);
  assert.equal(applied.remainingAfter, 0);
});

test("abate com marcador só quita se cobrir a sobra", () => {
  const before = {
    status: "awaiting_payment",
    total: 100,
    subtotal: 100,
    paidAmount: 70,
    storeCreditUsed: 0,
    editDifferenceOpen: true,
    surplusPendingReturn: 40,
  };
  const short = nextTotalsAfterStoreCreditApply({
    remaining: 70,
    availableBalance: 30,
    currentTotal: 100,
    currentStoreCreditUsed: 0,
    currentStatus: "awaiting_payment",
    paidAmount: 70,
    subtotal: 100,
  });
  const shortView = storeCreditOutcomeAfterDebit({ before, next: short });
  assert.equal(short.fullyCovered, true);
  assert.equal(shortView.fullyCovered, false);
  assert.equal(shortView.nextStatus, "awaiting_payment");
  assert.equal(shortView.clearMarker, false);
  assert.equal(shortView.remainingAfter, 40);
  const full = nextTotalsAfterStoreCreditApply({
    remaining: 70,
    availableBalance: 70,
    currentTotal: 100,
    currentStoreCreditUsed: 0,
    currentStatus: "awaiting_payment",
    paidAmount: 70,
    subtotal: 100,
  });
  const fullView = storeCreditOutcomeAfterDebit({ before, next: full });
  assert.equal(fullView.fullyCovered, true);
  assert.equal(fullView.nextStatus, "paid");
  assert.equal(fullView.clearMarker, true);
  assert.equal(fullView.remainingAfter, 0);
  const plain = nextTotalsAfterStoreCreditApply({
    remaining: 30,
    availableBalance: 30,
    currentTotal: 100,
    currentStoreCreditUsed: 0,
    currentStatus: "awaiting_payment",
    paidAmount: 70,
    subtotal: 100,
  });
  const plainView = storeCreditOutcomeAfterDebit({
    before: { ...before, editDifferenceOpen: false, surplusPendingReturn: 40 },
    next: plain,
  });
  assert.equal(plainView.fullyCovered, plain.fullyCovered);
  assert.equal(plainView.nextStatus, plain.nextStatus);
  assert.equal(plainView.remainingAfter, plain.remainingAfter);
  assert.equal(plain.fullyCovered, true);
});

test("pedido ja pago nao abre para abater", () => {
  assert.equal(isOrderOpenForStoreCredit("paid"), false);
  assert.equal(isOrderOpenForStoreCredit("pending"), true);
});

test("dois abates paralelos da diferença debitam 50 uma vez", async () => {
  const row = {
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    storeCreditUsed: 0,
    subtotal: 150,
  };
  const serial = applySerializedAbatements({ times: 2, wallet: 200, row });
  assert.equal(serial.debited, 50);
  assert.equal(serial.storeCreditUsed, 50);
  assert.equal(serial.wallet, 150);

  let current = { ...row };
  let wallet = 200;
  let locked = false;
  const waiters: Array<() => void> = [];
  async function withLock<T>(fn: () => Promise<T>): Promise<T> {
    while (locked) await new Promise<void>((resolve) => { waiters.push(resolve); });
    locked = true;
    try {
      return await fn();
    } finally {
      locked = false;
      waiters.shift()?.();
    }
  }
  async function abate() {
    return withLock(async () => {
      await Promise.resolve();
      const before = applySerializedAbatements({ times: 1, wallet, row: current });
      current = { ...current, storeCreditUsed: before.storeCreditUsed, status: before.storeCreditUsed >= 50 ? "paid" : current.status };
      wallet = before.wallet;
      return before.debited;
    });
  }
  const [first, second] = await Promise.all([abate(), abate()]);
  assert.equal(first + second, 50);
  assert.equal(current.storeCreditUsed, 50);
});
