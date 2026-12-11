import assert from "node:assert/strict";
import test from "node:test";
import {
  computeOrderEditSurplus,
  effectivePrepaidAmount,
  listPaymentProofs,
  nextStatusAfterOrderEdit,
  paymentProofsDropped,
  planSellerOrderItemEdit,
  shouldFillMissingPaidAmount,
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

const TWO_PROOFS = [
  "data:image/jpeg;base64,comprovante-um",
  "data:image/png;base64,comprovante-dois",
];

test("vendedor limitado remove produto e mantém os comprovantes e o concluído", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "completed",
    previousTotal: 200,
    newTotal: 140,
    paidAmount: 200,
    proofUrl: TWO_PROOFS[1],
    proofUrls: TWO_PROOFS,
  });
  assert.equal(plan.allowed, true);
  assert.equal(plan.status, "completed");
  assert.deepEqual(plan.proofUrls, TWO_PROOFS);
  assert.equal(plan.proofUrl, TWO_PROOFS[1]);
  assert.equal(plan.mustResubmitProofs, false);
});

test("vendedor limitado adiciona produto, guarda os comprovantes e não pede reenvio", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "completed",
    previousTotal: 200,
    newTotal: 260,
    paidAmount: 200,
    proofUrl: TWO_PROOFS[1],
    proofUrls: TWO_PROOFS,
  });
  assert.equal(plan.allowed, true);
  assert.equal(plan.status, "completed");
  assert.deepEqual(plan.proofUrls, TWO_PROOFS);
  assert.equal(plan.mustResubmitProofs, false);
  assert.equal(listPaymentProofs(plan.proofUrl, plan.proofUrls).length, 2);
});

test("sem comprovante, total acima do pago ainda pede a diferença", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "paid",
    previousTotal: 200,
    newTotal: 260,
    paidAmount: 200,
    proofUrls: [],
  });
  assert.equal(plan.status, "awaiting_payment");
  assert.deepEqual(plan.proofUrls, []);
  assert.equal(plan.mustResubmitProofs, false);
});

test("PIX já pago não perde a confirmação quando o item sai e o total ainda cabe", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "paid",
    previousTotal: 200,
    newTotal: 150,
    paidAmount: 200,
    proofUrls: TWO_PROOFS,
  });
  assert.equal(plan.status, "paid");
  assert.equal(plan.mustResubmitProofs, false);
  assert.deepEqual(plan.proofUrls, TWO_PROOFS);
});

test("vendedora continua sem editar o pedido", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "vendedora", isPrimary: false },
    currentStatus: "pending",
    previousTotal: 80,
    newTotal: 40,
    paidAmount: null,
    proofUrls: TWO_PROOFS,
  });
  assert.equal(plan.allowed, false);
  assert.equal(plan.status, "pending");
  assert.deepEqual(plan.proofUrls, TWO_PROOFS);
  assert.equal(plan.mustResubmitProofs, false);
});

test("comprovante some na leitura depois da edição e a lista anterior cobre a falta", () => {
  assert.equal(paymentProofsDropped(
    { proofUrl: TWO_PROOFS[1], proofUrls: JSON.stringify(TWO_PROOFS) },
    { proofUrl: null, proofUrls: null },
  ), true);
  assert.equal(paymentProofsDropped(
    { proofUrl: TWO_PROOFS[1], proofUrls: JSON.stringify(TWO_PROOFS) },
    { proofUrl: TWO_PROOFS[1], proofUrls: JSON.stringify(TWO_PROOFS) },
  ), false);
});

test("concluído com total ainda coberto não volta para pago", () => {
  assert.equal(nextStatusAfterOrderEdit({
    currentStatus: "completed",
    newTotal: 140,
    paidAmount: 200,
    isPaidStatus: true,
    previousTotal: 200,
  }), "completed");
});
