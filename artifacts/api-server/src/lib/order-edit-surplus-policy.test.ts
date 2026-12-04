import assert from "node:assert/strict";
import test from "node:test";
import {
  computeOrderEditSurplus,
  effectivePrepaidAmount,
  nextStatusAfterOrderEdit,
  orderEditCreditIncrementSql,
  orderEditDiscountEffect,
  orderEditWalletSkipReason,
  planClaimGuestOrderSurplus,
  planOrderEditMoney,
  resolveEditDiscountAmount,
  shouldFillMissingPaidAmount,
  splitOrderEditSurplus,
  type OrderEditMoneyState,
} from "./order-edit-surplus-policy";

test("reducao 440 pago vs 350 total vira 90 de carteira", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 350,
    paidAmount: 440,
    storeCreditFromEdit: 0,
  }), 90);
});

test("nao credita de novo o que ja foi para a carteira", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 350,
    paidAmount: 440,
    storeCreditFromEdit: 90,
  }), 0);
});

test("segunda reducao credita so o delta", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 300,
    paidAmount: 440,
    storeCreditFromEdit: 90,
  }), 50);
});

test("sem paidAmount nao gera carteira", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 200,
    paidAmount: null,
  }), 0);
});

test("prepaid efetivo desconta o que ja foi a carteira", () => {
  assert.equal(effectivePrepaidAmount(440, 90), 350);
});

test("prepaid efetivo tambem desconta saldo retido na loja", () => {
  assert.equal(effectivePrepaidAmount(440, 0, 90), 350);
  assert.equal(effectivePrepaidAmount(440, 40, 50), 350);
});

test("saldo retido na loja nao volta a virar carteira", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 350,
    paidAmount: 440,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 90,
  }), 0);
});

test("nova reducao depois do retido credita so o delta", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 300,
    paidAmount: 440,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 90,
  }), 50);
});

test("total acima do prepaid efetivo pede PIX de diferenca", () => {
  assert.equal(nextStatusAfterOrderEdit({
    currentStatus: "paid",
    newTotal: 400,
    paidAmount: 440,
    storeCreditFromEdit: 90,
    isPaidStatus: true,
    previousTotal: 350,
  }), "awaiting_payment");
});

test("saldo retido na loja nao pede PIX de novo", () => {
  assert.equal(nextStatusAfterOrderEdit({
    currentStatus: "paid",
    newTotal: 350,
    paidAmount: 440,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 90,
    isPaidStatus: true,
    previousTotal: 440,
  }), "paid");
});

test("total igual ou abaixo do prepaid efetivo volta a pago", () => {
  assert.equal(nextStatusAfterOrderEdit({
    currentStatus: "awaiting_payment",
    newTotal: 350,
    paidAmount: 440,
    storeCreditFromEdit: 90,
    isPaidStatus: true,
    previousTotal: 440,
  }), "paid");
});

test("pedido pago sem paidAmount grava o total atual como pago", () => {
  assert.equal(shouldFillMissingPaidAmount({ paidAmount: null, isPaidStatus: true }), true);
  assert.equal(shouldFillMissingPaidAmount({ paidAmount: 440, isPaidStatus: true }), false);
  assert.equal(shouldFillMissingPaidAmount({ paidAmount: null, isPaidStatus: false }), false);
});

test("so desconto: a sobra inteira fica na loja mesmo com o checkbox desmarcado", () => {
  const surplus = computeOrderEditSurplus({ newTotal: 400, paidAmount: 440 });
  const split = splitOrderEditSurplus({
    surplus,
    chargeBase: 440,
    previousDiscountAmount: 0,
    nextDiscountAmount: 40,
    skipWallet: false,
    hasCustomerAccount: true,
  });
  assert.equal(surplus, 40);
  assert.equal(split.discountPortion, 40);
  assert.equal(split.itemPortion, 0);
  assert.equal(split.withholdNow, 40);
  assert.equal(split.creditNow, 0);
  assert.equal(split.pendingWallet, 0);
});

test("so reducao de itens: a sobra vai para a carteira se o checkbox estiver desmarcado", () => {
  const surplus = computeOrderEditSurplus({ newTotal: 350, paidAmount: 440 });
  const split = splitOrderEditSurplus({
    surplus,
    chargeBase: 350,
    previousDiscountAmount: 0,
    nextDiscountAmount: 0,
    skipWallet: false,
  });
  assert.equal(split.discountPortion, 0);
  assert.equal(split.itemPortion, 90);
  assert.equal(split.withholdNow, 0);
  assert.equal(split.creditNow, 90);
});

test("so reducao de itens com o checkbox marcado continua toda na loja", () => {
  const split = splitOrderEditSurplus({
    surplus: 90,
    chargeBase: 350,
    previousDiscountAmount: 0,
    nextDiscountAmount: 0,
    skipWallet: true,
  });
  assert.equal(split.discountPortion, 0);
  assert.equal(split.itemPortion, 90);
  assert.equal(split.withholdNow, 90);
  assert.equal(split.creditNow, 0);
  assert.equal(split.pendingWallet, 0);
});

test("desconto e reducao de itens juntos: so o desconto fica retido", () => {
  const surplus = computeOrderEditSurplus({ newTotal: 310, paidAmount: 440 });
  const split = splitOrderEditSurplus({
    surplus,
    chargeBase: 350,
    previousDiscountAmount: 0,
    nextDiscountAmount: 40,
    skipWallet: false,
  });
  assert.equal(surplus, 130);
  assert.equal(split.discountEffect, 40);
  assert.equal(split.discountPortion, 40);
  assert.equal(split.itemPortion, 90);
  assert.equal(split.withholdNow, 40);
  assert.equal(split.creditNow, 90);
});

test("desconto e itens com o checkbox marcado retém a sobra inteira", () => {
  const split = splitOrderEditSurplus({
    surplus: 130,
    chargeBase: 350,
    previousDiscountAmount: 0,
    nextDiscountAmount: 40,
    skipWallet: true,
  });
  assert.equal(split.discountPortion, 40);
  assert.equal(split.itemPortion, 90);
  assert.equal(split.withholdNow, 130);
  assert.equal(split.creditNow, 0);
});

test("desconto que estoura a base nao engole a reducao de itens", () => {
  const surplus = computeOrderEditSurplus({ newTotal: 0, paidAmount: 200 });
  const split = splitOrderEditSurplus({
    surplus,
    chargeBase: 80,
    previousDiscountAmount: 0,
    nextDiscountAmount: 150,
    skipWallet: false,
  });
  assert.equal(orderEditDiscountEffect({
    chargeBase: 80,
    previousDiscountAmount: 0,
    nextDiscountAmount: 150,
  }), 80);
  assert.equal(surplus, 200);
  assert.equal(split.discountPortion, 80);
  assert.equal(split.itemPortion, 120);
  assert.equal(split.withholdNow, 80);
  assert.equal(split.creditNow, 120);
});

test("desconto que o pedido ja tinha nao conta de novo numa reducao de itens", () => {
  const surplus = computeOrderEditSurplus({ newTotal: 310, paidAmount: 400 });
  const split = splitOrderEditSurplus({
    surplus,
    chargeBase: 350,
    previousDiscountAmount: 40,
    nextDiscountAmount: 40,
    skipWallet: false,
  });
  assert.equal(split.discountEffect, 0);
  assert.equal(split.discountPortion, 0);
  assert.equal(split.itemPortion, 90);
  assert.equal(split.creditNow, 90);
  assert.equal(split.withholdNow, 0);
});

test("aumentar o desconto que o pedido ja tinha retém so o aumento", () => {
  const keptItems = splitOrderEditSurplus({
    surplus: computeOrderEditSurplus({ newTotal: 370, paidAmount: 400 }),
    chargeBase: 440,
    previousDiscountAmount: 40,
    nextDiscountAmount: 70,
    skipWallet: false,
  });
  assert.equal(keptItems.surplus, 30);
  assert.equal(keptItems.discountPortion, 30);
  assert.equal(keptItems.itemPortion, 0);
  assert.equal(keptItems.withholdNow, 30);
  assert.equal(keptItems.creditNow, 0);

  const withItems = splitOrderEditSurplus({
    surplus: computeOrderEditSurplus({ newTotal: 280, paidAmount: 400 }),
    chargeBase: 350,
    previousDiscountAmount: 40,
    nextDiscountAmount: 70,
    skipWallet: false,
  });
  assert.equal(withItems.surplus, 120);
  assert.equal(withItems.discountPortion, 30);
  assert.equal(withItems.itemPortion, 90);
  assert.equal(withItems.withholdNow, 30);
  assert.equal(withItems.creditNow, 90);
});

test("desconto ja retido nao volta na edicao seguinte", () => {
  const surplus = computeOrderEditSurplus({
    newTotal: 310,
    paidAmount: 440,
    storeCreditWithheldFromEdit: 40,
    storeCreditFromEdit: 90,
  });
  const split = splitOrderEditSurplus({
    surplus,
    chargeBase: 350,
    previousDiscountAmount: 40,
    nextDiscountAmount: 40,
    skipWallet: false,
  });
  assert.equal(surplus, 0);
  assert.equal(split.withholdNow, 0);
  assert.equal(split.creditNow, 0);
});

function paidOrder(extra: Partial<OrderEditMoneyState> = {}): OrderEditMoneyState {
  return {
    discountAmount: 0,
    total: 200,
    paidAmount: 200,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
    status: "paid",
    ...extra,
  };
}

test("desconto Infinity, NaN ou texto nao apaga o desconto existente", () => {
  for (const raw of [Infinity, -Infinity, Number.NaN, "abc", "1e999", "", null, -5]) {
    const decision = resolveEditDiscountAmount({
      raw,
      provided: true,
      existingAmount: 30,
      chargeBase: 200,
    });
    assert.equal(decision.ok, false);
  }
  const kept = resolveEditDiscountAmount({
    raw: undefined,
    provided: false,
    existingAmount: 30,
    chargeBase: 200,
  });
  assert.equal(kept.ok, true);
  if (kept.ok) {
    assert.equal(kept.amount, 30);
    assert.equal(kept.keptExisting, true);
  }
  const over = resolveEditDiscountAmount({ raw: 250, provided: true, existingAmount: 0, chargeBase: 200 });
  assert.equal(over.ok, false);
  const exact = resolveEditDiscountAmount({ raw: 200, provided: true, existingAmount: 0, chargeBase: 200 });
  assert.equal(exact.ok, true);
  if (exact.ok) assert.equal(exact.amount, 200);
});

test("reduzir o desconto devolve o retido e nao pede PIX", () => {
  const first = planOrderEditMoney(paidOrder(), { chargeBase: 200, nextDiscountAmount: 30 });
  assert.equal(first.withholdAdded, 30);
  assert.equal(first.pixDue, 0);
  assert.equal(first.newStatus, "paid");
  assert.equal(orderEditWalletSkipReason({
    discountPortion: first.discountPortion,
    itemPortion: first.itemPortion,
    surplus: first.surplus,
    withholdAdded: first.withholdAdded,
    skipWallet: false,
    credited: 0,
    creditFailed: false,
    noAccount: false,
  }), "discount_withheld");

  const afterThirty: OrderEditMoneyState = {
    ...paidOrder(),
    discountAmount: 30,
    total: 170,
    storeCreditWithheldFromEdit: 30,
  };
  const backToZero = planOrderEditMoney(afterThirty, { chargeBase: 200, nextDiscountAmount: 0 });
  assert.equal(backToZero.releaseWithheld, 30);
  assert.equal(backToZero.netWithheldDelta, -30);
  assert.equal(backToZero.pixDue, 0);
  assert.equal(backToZero.newStatus, "paid");
  assert.equal(backToZero.newTotal, 200);

  const downToTen = planOrderEditMoney(afterThirty, { chargeBase: 200, nextDiscountAmount: 10 });
  assert.equal(downToTen.releaseWithheld, 20);
  assert.equal(downToTen.netWithheldDelta, -20);
  assert.equal(downToTen.pixDue, 0);
  assert.equal(downToTen.newTotal, 190);

  const upToFifty = planOrderEditMoney(afterThirty, { chargeBase: 200, nextDiscountAmount: 50 });
  assert.equal(upToFifty.releaseWithheld, 0);
  assert.equal(upToFifty.withholdAdded, 20);
  assert.equal(upToFifty.netWithheldDelta, 20);
  assert.equal(upToFifty.pixDue, 0);
  assert.equal(upToFifty.newTotal, 150);
});

test("desconto e reducao de itens na mesma edicao separam retido e carteira", () => {
  const plan = planOrderEditMoney(paidOrder({ total: 440, paidAmount: 440 }), {
    chargeBase: 350,
    nextDiscountAmount: 40,
  });
  assert.equal(plan.discountPortion, 40);
  assert.equal(plan.itemPortion, 90);
  assert.equal(plan.withholdAdded, 40);
  assert.equal(plan.creditNow, 90);
  assert.equal(plan.pixDue, 0);
});

test("falha da carteira nao devolve o desconto ao claim", () => {
  const edited = planOrderEditMoney(paidOrder(), { chargeBase: 200, nextDiscountAmount: 30 });
  const held: OrderEditMoneyState = {
    ...paidOrder(),
    discountAmount: edited.nextDiscount,
    total: edited.newTotal,
    storeCreditWithheldFromEdit: edited.netWithheldDelta,
  };
  assert.equal(planClaimGuestOrderSurplus(held).creditNow, 0);
  const leaked: OrderEditMoneyState = { ...held, storeCreditWithheldFromEdit: 0 };
  assert.equal(planClaimGuestOrderSurplus(leaked).creditNow, 30);
});

test("incremento de credito soma na coluna e aceita devolucao", () => {
  assert.equal(
    orderEditCreditIncrementSql("store_credit_withheld_from_edit", 30),
    "ROUND(COALESCE(`store_credit_withheld_from_edit`, 0) + (30.00), 2)",
  );
  assert.equal(
    orderEditCreditIncrementSql("store_credit_from_edit", -20),
    "ROUND(COALESCE(`store_credit_from_edit`, 0) + (-20.00), 2)",
  );
});

test("chamada sem base da edicao nao retém desconto antigo de novo", () => {
  const split = splitOrderEditSurplus({
    surplus: 90,
    skipWallet: false,
    hasCustomerAccount: true,
  });
  assert.equal(split.discountPortion, 0);
  assert.equal(split.creditNow, 90);
  assert.equal(split.withholdNow, 0);
});
