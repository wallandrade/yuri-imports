import assert from "node:assert/strict";
import test from "node:test";
import {
  computeOrderEditSurplus,
  effectivePrepaidAmount,
  nextStatusAfterOrderEdit,
  orderEditDiscountEffect,
  shouldFillMissingPaidAmount,
  splitOrderEditSurplus,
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

test("sem conta do cliente: desconto fica retido e a reducao de itens espera o cadastro", () => {
  const both = splitOrderEditSurplus({
    surplus: 130,
    chargeBase: 350,
    previousDiscountAmount: 0,
    nextDiscountAmount: 40,
    skipWallet: false,
    hasCustomerAccount: false,
  });
  assert.equal(both.withholdNow, 40);
  assert.equal(both.creditNow, 0);
  assert.equal(both.pendingWallet, 90);

  const discountOnly = splitOrderEditSurplus({
    surplus: 40,
    chargeBase: 440,
    previousDiscountAmount: 0,
    nextDiscountAmount: 40,
    hasCustomerAccount: false,
  });
  assert.equal(discountOnly.withholdNow, 40);
  assert.equal(discountOnly.creditNow, 0);
  assert.equal(discountOnly.pendingWallet, 0);

  const itemsOnly = splitOrderEditSurplus({
    surplus: 90,
    chargeBase: 350,
    previousDiscountAmount: 0,
    nextDiscountAmount: 0,
    hasCustomerAccount: false,
  });
  assert.equal(itemsOnly.withholdNow, 0);
  assert.equal(itemsOnly.creditNow, 0);
  assert.equal(itemsOnly.pendingWallet, 90);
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
