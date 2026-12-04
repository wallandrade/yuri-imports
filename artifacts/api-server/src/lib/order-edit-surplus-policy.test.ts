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
    editDiscountGranted: 0,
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
    editDiscountGranted: 30,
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

test("desconto absorvido nao vira credito quando a base volta", () => {
  let state = paidOrder({ total: 100, paidAmount: 100 });
  const up = planOrderEditMoney(state, { chargeBase: 150, nextDiscountAmount: 50 });
  assert.equal(up.creditNow, 0);
  assert.equal(up.withholdAdded, 0);
  assert.equal(up.grantDelta, 50);
  assert.equal(up.newTotal, 100);
  state = {
    ...state,
    discountAmount: up.nextDiscount,
    total: up.newTotal,
    status: up.newStatus,
    editDiscountGranted: 50,
    storeCreditWithheldFromEdit: 0,
  };
  const down = planOrderEditMoney(state, { chargeBase: 100, nextDiscountAmount: 50 });
  assert.equal(down.creditNow, 0);
  assert.equal(down.withholdAdded, 50);
  assert.equal(down.grantDelta, 0);
});

test("tres edicoes com base maior e desconto depois nao creditam", () => {
  let state = paidOrder({ total: 100, paidAmount: 100 });
  const bigger = planOrderEditMoney(state, { chargeBase: 150, nextDiscountAmount: 0 });
  assert.equal(bigger.creditNow, 0);
  assert.equal(bigger.pixDue, 50);
  assert.equal(bigger.newStatus, "awaiting_payment");
  state = {
    ...state,
    total: bigger.newTotal,
    status: bigger.newStatus,
    discountAmount: 0,
  };
  const discounted = planOrderEditMoney(state, { chargeBase: 150, nextDiscountAmount: 50 });
  assert.equal(discounted.creditNow, 0);
  assert.equal(discounted.withholdAdded, 0);
  assert.equal(discounted.grantDelta, 50);
  state = {
    ...state,
    discountAmount: 50,
    total: discounted.newTotal,
    status: discounted.newStatus,
    editDiscountGranted: 50,
  };
  const back = planOrderEditMoney(state, { chargeBase: 100, nextDiscountAmount: 50 });
  assert.equal(back.creditNow, 0);
  assert.equal(back.withholdAdded, 50);
});

test("cupom de checkout continua liberando a reducao de itens", () => {
  const plan = planOrderEditMoney(paidOrder({
    total: 100,
    paidAmount: 100,
    discountAmount: 50,
    editDiscountGranted: 0,
  }), { chargeBase: 100, nextDiscountAmount: 50 });
  assert.equal(plan.newTotal, 50);
  assert.equal(plan.creditNow, 50);
  assert.equal(plan.grantDelta, 0);
});

test("pedido cancelado nao credita nem retém", () => {
  for (const status of ["cancelled", "canceled", "cancelado"]) {
    const plan = planOrderEditMoney(paidOrder({ status, total: 100, paidAmount: 100 }), {
      chargeBase: 60,
      nextDiscountAmount: 0,
    });
    assert.equal(plan.cancelled, true);
    assert.equal(plan.creditNow, 0);
    assert.equal(plan.withholdAdded, 0);
    assert.equal(plan.netWithheldDelta, 0);
    assert.equal(plan.grantDelta, 0);
  }
});

test("0x10 e notacao cientifica nao viram desconto", () => {
  for (const raw of ["0x10", "1e2", "1e999", "10.5.5", " 0x10 "]) {
    const decision = resolveEditDiscountAmount({ raw, provided: true, existingAmount: 30, chargeBase: 200 });
    assert.equal(decision.ok, false);
  }
  const plain = resolveEditDiscountAmount({ raw: "10.50", provided: true, existingAmount: 0, chargeBase: 200 });
  assert.equal(plain.ok, true);
  if (plain.ok) assert.equal(plain.amount, 10.5);
});

function applyPlan(state: OrderEditMoneyState, plan: ReturnType<typeof planOrderEditMoney>): OrderEditMoneyState {
  return {
    ...state,
    discountAmount: plan.nextDiscount,
    total: plan.newTotal,
    status: plan.newStatus,
    paidAmount: plan.recordedPaid,
    storeCreditFromEdit: roundMoneyState(state.storeCreditFromEdit + plan.creditNow),
    storeCreditWithheldFromEdit: Math.max(0, roundMoneyState(state.storeCreditWithheldFromEdit + plan.netWithheldDelta)),
    editDiscountGranted: Math.max(0, roundMoneyState(state.editDiscountGranted + plan.grantDelta)),
  };
}

function roundMoneyState(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

test("pagamento cobre o desconto e a reducao de itens vai inteira para a carteira", () => {
  let pending = paidOrder({ total: 200, paidAmount: 0, status: "pending" });
  const granted = planOrderEditMoney(pending, { chargeBase: 200, nextDiscountAmount: 30 });
  assert.equal(granted.grantDelta, 30);
  assert.equal(granted.creditNow, 0);
  pending = applyPlan(pending, granted);
  pending = { ...pending, paidAmount: 170, status: "paid" };
  const removed = planOrderEditMoney(pending, { chargeBase: 150, nextDiscountAmount: 30 });
  assert.equal(removed.creditNow, 50);
  assert.equal(removed.withholdAdded, 0);

  let paid = paidOrder({ total: 200, paidAmount: 200 });
  const raised = planOrderEditMoney(paid, { chargeBase: 250, nextDiscountAmount: 30 });
  assert.equal(raised.creditNow, 0);
  assert.equal(raised.pixDue, 20);
  assert.equal(raised.grantDelta, 30);
  paid = applyPlan(paid, raised);
  paid = { ...paid, paidAmount: 220 };
  const back = planOrderEditMoney(paid, { chargeBase: 200, nextDiscountAmount: 30 });
  assert.equal(back.creditNow, 50);
  assert.equal(back.withholdAdded, 0);
});

test("checkbox e queda do desconto nao creditam o desconto que continua", () => {
  let state = paidOrder({ total: 100, paidAmount: 100 });
  state = applyPlan(state, planOrderEditMoney(state, { chargeBase: 150, nextDiscountAmount: 20 }));
  assert.equal(state.editDiscountGranted, 20);
  assert.equal(state.storeCreditWithheldFromEdit, 0);
  state = applyPlan(state, planOrderEditMoney(state, {
    chargeBase: 150,
    nextDiscountAmount: 100,
    skipWallet: true,
  }));
  assert.equal(state.storeCreditWithheldFromEdit, 50);
  assert.equal(state.editDiscountGranted, 100);
  assert.equal(state.storeCreditFromEdit, 0);
  const last = planOrderEditMoney(state, { chargeBase: 100, nextDiscountAmount: 20 });
  assert.equal(last.creditNow, 0);
  assert.equal(roundMoneyState(state.storeCreditWithheldFromEdit + last.netWithheldDelta), 20);
  assert.equal(roundMoneyState(state.storeCreditFromEdit + last.creditNow), 0);
});

test("aumento de desconto depois de retido de itens nao vai para a carteira", () => {
  let state = paidOrder({ total: 200, paidAmount: 200 });
  state = applyPlan(state, planOrderEditMoney(state, {
    chargeBase: 150,
    nextDiscountAmount: 0,
    skipWallet: true,
  }));
  assert.equal(state.storeCreditWithheldFromEdit, 50);
  assert.equal(state.storeCreditFromEdit, 0);
  const raised = planOrderEditMoney(state, { chargeBase: 150, nextDiscountAmount: 30 });
  assert.equal(raised.creditNow, 0);
  assert.equal(raised.withholdAdded, 30);
  assert.equal(raised.discountPortion, 30);
});

test("claim devolve a reducao de itens quando o pago ja cobre o preco", () => {
  const claim = planClaimGuestOrderSurplus({
    total: 120,
    paidAmount: 170,
    discountAmount: 30,
    editDiscountGranted: 30,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
    status: "paid",
    chargeBase: 150,
  });
  assert.equal(claim.creditNow, 50);
  assert.equal(claim.withholdNow, 0);

  const absorbed = planClaimGuestOrderSurplus({
    total: 50,
    paidAmount: 100,
    discountAmount: 50,
    editDiscountGranted: 50,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
    status: "paid",
    chargeBase: 100,
  });
  assert.equal(absorbed.creditNow, 0);
  assert.equal(absorbed.withholdNow, 50);
});

test("fuzz com checkbox e pagamento no meio nao estoura o teto", () => {
  const run = (seedStart: number) => {
    let violations = 0;
    for (let pass = 0; pass < 6; pass += 1) {
      let seed = seedStart + pass;
      const rand = () => {
        seed = Math.imul(seed ^ (seed >>> 15), seed | 1);
        seed ^= seed + Math.imul(seed ^ (seed >>> 7), 61 | seed);
        return ((seed ^ (seed >>> 14)) >>> 0) / 4294967296;
      };
      for (let sequence = 0; sequence < 20000; sequence += 1) {
        let base = 80 + Math.floor(rand() * 40);
        let discount = rand() < 0.4 ? Math.min(base, Math.floor(rand() * 20)) : 0;
        let total = Math.max(0, base - discount);
        let state = paidOrder({
          total,
          paidAmount: rand() < 0.5 ? 0 : total,
          status: rand() < 0.5 ? "pending" : "paid",
          discountAmount: discount,
          editDiscountGranted: 0,
        });
        for (let step = 0; step < 6; step += 1) {
          if (rand() < 0.35 && state.total > (state.paidAmount || 0)) {
            state = { ...state, paidAmount: state.total, status: "paid" };
          }
          if (rand() < 0.4) base += 10 + Math.floor(rand() * 70);
          else base = Math.max(20, base - Math.floor(rand() * 50));
          discount = Math.min(base, Math.floor(rand() * (base + 1)));
          const skipWallet = rand() < 0.35;
          const plan = planOrderEditMoney(state, {
            chargeBase: base,
            nextDiscountAmount: discount,
            skipWallet,
          });
          const paid = plan.recordedPaid || 0;
          const standing = Math.max(0, state.editDiscountGranted + plan.grantDelta);
          const changed = Math.abs(plan.nextDiscount - state.discountAmount) > 0.01;
          const blocking = !changed && paid > base + 0.01 ? 0 : standing;
          const fair = Math.max(0, base - Math.max(0, plan.nextDiscount - blocking));
          const cap = Math.max(0, paid - fair);
          const room = Math.max(0, cap - state.storeCreditFromEdit);
          const priceBefore = Math.max(0, base - state.discountAmount);
          const priceAfter = Math.max(0, base - plan.nextDiscount);
          const discountEffect = Math.max(0, priceBefore - priceAfter);
          const itemCap = Math.max(0, plan.surplus - Math.min(plan.surplus, discountEffect));
          if (plan.creditNow > Math.min(itemCap, room) + 0.02) violations += 1;
          state = applyPlan(state, plan);
        }
      }
    }
    return violations;
  };
  assert.equal(run(777), 0);
  assert.equal(run(4242), 0);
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
