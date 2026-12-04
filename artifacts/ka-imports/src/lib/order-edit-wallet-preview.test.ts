import assert from "node:assert/strict";
import test from "node:test";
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

test("desconto da tela nao passa de subtotal frete e seguro", () => {
  assert.equal(clampEditDiscount(999, 200), 200);
  assert.equal(clampEditDiscount(-4, 200), 0);
  assert.equal(clampEditDiscount(40, 200), 40);
});
