import assert from "node:assert/strict";
import test from "node:test";
import { planOrderEditMoney, type OrderEditMoneyState } from "../../../api-server/src/lib/order-edit-surplus-policy.ts";
import { clampEditDiscount, previewOrderEditWallet } from "./order-edit-wallet-preview";

test("checkbox so controla itens e nao fica marcado ao zerar o desconto", () => {
  const both = previewOrderEditWallet({
    status: "paid",
    paidAmount: 440,
    previousTotal: 440,
    previousDiscount: 0,
    nextDiscount: 40,
    chargeBase: 350,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
    skipItems: false,
  });
  assert.equal(both.checkboxVisible, true);
  assert.equal(both.checkboxChecked, false);
  assert.equal(both.checkboxDisabled, false);
  assert.equal(both.discountKept, 40);
  assert.equal(both.itemToWallet, 90);

  const checked = previewOrderEditWallet({
    status: "paid",
    paidAmount: 440,
    previousTotal: 440,
    previousDiscount: 0,
    nextDiscount: 40,
    chargeBase: 350,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
    skipItems: true,
  });
  assert.equal(checked.checkboxChecked, true);
  assert.equal(checked.itemKept, 90);
  assert.equal(checked.itemToWallet, 0);
  assert.equal(checked.discountKept, 40);

  const cleared = previewOrderEditWallet({
    status: "paid",
    paidAmount: 200,
    previousTotal: 170,
    previousDiscount: 30,
    nextDiscount: 0,
    chargeBase: 200,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 30,
    skipItems: false,
  });
  assert.equal(cleared.checkboxChecked, false);
  assert.equal(cleared.checkboxVisible, false);
  assert.equal(cleared.pixDue, 0);
  assert.equal(cleared.discountKept, 0);
});

test("desfazer desconto de 30 para 0, 10 e 50 nao cobra PIX", () => {
  const base = {
    status: "paid",
    paidAmount: 200,
    previousTotal: 170,
    previousDiscount: 30,
    chargeBase: 200,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 30,
    editDiscountGranted: 30,
    skipItems: false,
  };
  assert.equal(previewOrderEditWallet({ ...base, nextDiscount: 0 }).pixDue, 0);
  assert.equal(previewOrderEditWallet({ ...base, nextDiscount: 10 }).pixDue, 0);
  const up = previewOrderEditWallet({ ...base, nextDiscount: 50 });
  assert.equal(up.pixDue, 0);
  assert.equal(up.discountKept, 20);
});

test("pedido pendente sem pagamento nao mostra sobra de carteira", () => {
  const pending = previewOrderEditWallet({
    status: "pending",
    paidAmount: null,
    previousTotal: 200,
    previousDiscount: 0,
    nextDiscount: 30,
    chargeBase: 200,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
    skipItems: false,
  });
  assert.equal(pending.showWalletLines, false);
  assert.equal(pending.discountKept, 0);
  assert.equal(pending.checkboxVisible, false);
});

test("desconto absorvido nao aparece como credito de itens", () => {
  const back = previewOrderEditWallet({
    status: "paid",
    paidAmount: 100,
    previousTotal: 100,
    previousDiscount: 50,
    nextDiscount: 50,
    chargeBase: 100,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
    editDiscountGranted: 50,
    skipItems: false,
  });
  assert.equal(back.itemToWallet, 0);
  assert.equal(back.discountKept, 50);
  assert.equal(back.pixDue, 0);
});

test("pagamento no meio devolve a reducao de itens inteira", () => {
  const afterPay = previewOrderEditWallet({
    status: "paid",
    paidAmount: 170,
    previousTotal: 170,
    previousDiscount: 30,
    nextDiscount: 30,
    chargeBase: 150,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
    editDiscountGranted: 30,
    skipItems: false,
  });
  assert.equal(afterPay.itemToWallet, 50);
  assert.equal(afterPay.discountKept, 0);

  const afterPix = previewOrderEditWallet({
    status: "paid",
    paidAmount: 220,
    previousTotal: 220,
    previousDiscount: 30,
    nextDiscount: 30,
    chargeBase: 200,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
    editDiscountGranted: 30,
    skipItems: false,
  });
  assert.equal(afterPix.itemToWallet, 50);
  assert.equal(afterPix.discountKept, 0);
});

test("desconto da tela nao passa de subtotal frete e seguro", () => {
  assert.equal(clampEditDiscount(999, 200), 200);
  assert.equal(clampEditDiscount(-4, 200), 0);
  assert.equal(clampEditDiscount(40, 200), 40);
});

test("previa acompanha o servidor com pagamento no meio", () => {
  const run = (seedStart: number) => {
    let mismatches = 0;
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
        const total = Math.max(0, base - discount);
        let state: OrderEditMoneyState = {
          total,
          paidAmount: rand() < 0.5 ? 0 : total,
          status: rand() < 0.5 ? "pending" : "paid",
          discountAmount: discount,
          storeCreditFromEdit: 0,
          storeCreditWithheldFromEdit: 0,
          editDiscountGranted: 0,
        };
        for (let step = 0; step < 6; step += 1) {
          if (rand() < 0.35 && state.total > (state.paidAmount || 0)) {
            state = { ...state, paidAmount: state.total, status: "paid" };
          }
          if (rand() < 0.4) base += 10 + Math.floor(rand() * 70);
          else base = Math.max(20, base - Math.floor(rand() * 50));
          discount = Math.min(base, Math.floor(rand() * (base + 1)));
          const skipItems = rand() < 0.35;
          const plan = planOrderEditMoney(state, {
            chargeBase: base,
            nextDiscountAmount: discount,
            skipWallet: skipItems,
          });
          const preview = previewOrderEditWallet({
            status: state.status,
            paidAmount: state.paidAmount,
            previousTotal: state.total,
            previousDiscount: state.discountAmount,
            nextDiscount: discount,
            chargeBase: base,
            storeCreditFromEdit: state.storeCreditFromEdit,
            storeCreditWithheldFromEdit: state.storeCreditWithheldFromEdit,
            editDiscountGranted: state.editDiscountGranted,
            skipItems,
          });
          const paidBase = (state.paidAmount || 0) > 0.01
            || state.status === "paid"
            || state.status === "completed";
          if (Math.abs(preview.itemToWallet - plan.creditNow) > 0.02) mismatches += 1;
          if (paidBase && Math.abs(preview.pixDue - plan.pixDue) > 0.02) mismatches += 1;
          if (Math.abs(preview.discountKept + preview.itemKept - plan.withholdAdded) > 0.02) mismatches += 1;
          state = {
            ...state,
            discountAmount: plan.nextDiscount,
            total: plan.newTotal,
            status: plan.newStatus,
            paidAmount: plan.recordedPaid,
            storeCreditFromEdit: Math.round((state.storeCreditFromEdit + plan.creditNow) * 100) / 100,
            storeCreditWithheldFromEdit: Math.max(0, Math.round((state.storeCreditWithheldFromEdit + plan.netWithheldDelta) * 100) / 100),
            editDiscountGranted: Math.max(0, Math.round((state.editDiscountGranted + plan.grantDelta) * 100) / 100),
          };
        }
      }
    }
    return mismatches;
  };
  assert.equal(run(777), 0);
  assert.equal(run(4242), 0);
});
