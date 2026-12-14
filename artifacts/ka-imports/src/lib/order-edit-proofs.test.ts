import assert from "node:assert/strict";
import test from "node:test";
import { mergeOrderPaymentProofs, openOrderEditBalance, orderEditRequiresResubmittedProofs, previewOrderEditSettlement } from "./order-edit-proofs";
import { remainingOrderPayable } from "./order-store-credit-money";
import { isOnSendCard } from "./send-card-list";

const PROOFS = [
  "data:image/jpeg;base64,comprovante-um",
  "data:image/png;base64,comprovante-dois",
];

test("adicionar produto não apaga os comprovantes que a resposta omitiu", () => {
  const merged = mergeOrderPaymentProofs(
    { proofUrl: PROOFS[1], proofUrls: PROOFS },
    { proofUrl: null, proofUrls: [] },
  );
  assert.deepEqual(merged.proofUrls, PROOFS);
  assert.equal(merged.proofUrl, PROOFS[1]);
  assert.equal(orderEditRequiresResubmittedProofs({
    previousProofCount: PROOFS.length,
    nextProofCount: merged.proofUrls.length,
  }), false);
});

test("pedido de 100 que vai a 150 sai da fila e a diferença reabre sem novo comprovante", () => {
  const proofs = PROOFS;
  const merged = mergeOrderPaymentProofs(
    { proofUrl: proofs[1], proofUrls: proofs },
    { proofUrl: proofs[1], proofUrls: proofs },
  );
  assert.equal(openOrderEditBalance({ status: "awaiting_payment", total: 150, paidAmount: 100, editDifferenceOpen: true }), 50);
  assert.equal(openOrderEditBalance({ status: "awaiting_payment", total: 180, paidAmount: null }), 0);
  assert.equal(isOnSendCard({ id: "p", status: "awaiting_payment", total: 150, paidAmount: 100, enviado: false }), false);
  assert.equal(isOnSendCard({ id: "c", status: "completed", total: 150, paidAmount: 100, editDifferenceOpen: true, enviado: false }), false);
  assert.equal(isOnSendCard({ id: "n", status: "paid", total: 180, paidAmount: 180, enviado: false }), true);
  assert.equal(orderEditRequiresResubmittedProofs({
    previousProofCount: proofs.length,
    nextProofCount: merged.proofUrls.length,
  }), false);
});

test("awaiting_payment com crédito parcial e reenvio aberto usam o mesmo saldo", () => {
  const due = openOrderEditBalance({ status: "awaiting_payment", total: 150, paidAmount: 100, storeCreditFromEdit: 20, editDifferenceOpen: true });
  assert.equal(due, 70);
  assert.equal(isOnSendCard({
    id: "r",
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    storeCreditFromEdit: 20,
    editDifferenceOpen: true,
    enviado: false,
    reshipment: { id: "rs", status: "reenvio_pronto_para_envio" },
  }), false);
  assert.equal(openOrderEditBalance({ total: 150, paidAmount: 100, storeCreditUsed: 50 }), 0);
});

test("cartão e PIX parcial não abrem diferença de edição", () => {
  assert.equal(openOrderEditBalance({ status: "paid", total: 200, paidAmount: 50 }), 0);
  assert.equal(remainingOrderPayable({ status: "awaiting_payment", total: 150, paidAmount: 100, subtotal: 150 }), 50);
});

test("PIX pendente com saldo não vira cobrança de diferença", () => {
  const same = previewOrderEditSettlement({
    newTotal: 100,
    orderTotal: 70,
    paidAmount: null,
    storeCreditUsed: 30,
    subtotal: 100,
    status: "pending",
    keepInStore: false,
  });
  assert.equal(same.increase, 0);
  assert.equal(same.replacesPendingPix, false);
  assert.equal(same.amountToCollect, 70);
  const raised = previewOrderEditSettlement({
    newTotal: 120,
    orderTotal: 70,
    paidAmount: null,
    storeCreditUsed: 30,
    subtotal: 100,
    status: "pending",
    keepInStore: false,
  });
  assert.equal(raised.increase, 0);
  assert.equal(raised.replacesPendingPix, true);
  assert.equal(raised.amountToCollect, 90);
  assert.equal(openOrderEditBalance({
    status: "pending",
    total: 70,
    paidAmount: null,
    storeCreditUsed: 30,
  }), 0);
});

test("prévia do crédito mede pelo valor coberto, não pelo total antigo", () => {
  assert.equal(openOrderEditBalance({
    status: "awaiting_payment",
    total: 150,
    paidAmount: null,
    storeCreditUsed: 100,
    editDifferenceOpen: true,
  }), 50);
  const raised = previewOrderEditSettlement({
    newTotal: 90,
    orderTotal: 80,
    paidAmount: null,
    storeCreditUsed: 100,
    status: "paid",
    keepInStore: false,
  });
  assert.equal(raised.covered, 100);
  assert.equal(raised.increase, 0);
  assert.equal(raised.toWallet, 0);
  assert.equal(raised.pendingReturn, 10);
  const gap = previewOrderEditSettlement({
    newTotal: 150,
    orderTotal: 100,
    paidAmount: null,
    storeCreditUsed: 100,
    status: "paid",
    keepInStore: false,
  });
  assert.equal(gap.increase, 50);
  assert.equal(gap.toWallet, 0);
  const legacy = previewOrderEditSettlement({
    newTotal: 200,
    orderTotal: 200,
    paidAmount: null,
    status: "paid",
    keepInStore: false,
  });
  assert.equal(legacy.covered, 200);
  assert.equal(legacy.increase, 0);
  assert.equal(legacy.toWallet, 0);
});

test("a caixa marcada segura o crédito já aplicado e a prévia não manda nada à carteira", () => {
  const open = previewOrderEditSettlement({
    newTotal: 120,
    paidAmount: 100,
    storeCreditUsed: 50,
    orderTotal: 150,
    keepInStore: false,
  });
  assert.equal(open.covered, 150);
  assert.equal(open.toWallet, 0);
  assert.equal(open.pendingReturn, 30);
  assert.equal(open.keptInStore, 0);
  const kept = previewOrderEditSettlement({
    newTotal: 120,
    paidAmount: 100,
    storeCreditUsed: 50,
    orderTotal: 150,
    keepInStore: true,
  });
  assert.equal(kept.toWallet, 0);
  assert.equal(kept.pendingReturn, 30);
  assert.equal(kept.keptInStore, 0);
  const creditOnly = previewOrderEditSettlement({
    newTotal: 100,
    paidAmount: null,
    storeCreditUsed: 100,
    orderTotal: 100,
    keepInStore: false,
  });
  assert.equal(creditOnly.covered, 100);
  assert.equal(creditOnly.toWallet, 0);
  assert.equal(creditOnly.increase, 0);
  const alreadyPending = previewOrderEditSettlement({
    newTotal: 80,
    orderTotal: 100,
    paidAmount: 100,
    surplusPendingReturn: 20,
    status: "paid",
    keepInStore: false,
  });
  assert.equal(alreadyPending.pendingReturn, 0);
  assert.equal(alreadyPending.increase, 0);
  assert.equal(openOrderEditBalance({
    status: "paid",
    total: 100,
    paidAmount: 100,
    surplusPendingReturn: 30,
    editDifferenceOpen: true,
  }), 30);
});

test("remover produto mantém os dois comprovantes mesmo se a API devolver só um", () => {
  const merged = mergeOrderPaymentProofs(
    { proofUrl: PROOFS[1], proofUrls: PROOFS },
    { proofUrl: PROOFS[0], proofUrls: [PROOFS[0]] },
  );
  assert.deepEqual(merged.proofUrls, PROOFS);
  assert.equal(orderEditRequiresResubmittedProofs({
    previousProofCount: 2,
    nextProofCount: merged.proofUrls.length,
  }), false);
});
