import assert from "node:assert/strict";
import test from "node:test";
import { mergeOrderPaymentProofs, openOrderEditBalance, orderEditRequiresResubmittedProofs } from "./order-edit-proofs";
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
  assert.equal(openOrderEditBalance({ total: 150, paidAmount: 100 }), 50);
  assert.equal(isOnSendCard({ id: "p", status: "awaiting_payment", total: 150, paidAmount: 100, enviado: false }), false);
  assert.equal(isOnSendCard({ id: "c", status: "completed", total: 150, paidAmount: 100, enviado: false }), false);
  assert.equal(orderEditRequiresResubmittedProofs({
    previousProofCount: proofs.length,
    nextProofCount: merged.proofUrls.length,
  }), false);
});

test("awaiting_payment com crédito parcial e reenvio aberto usam o mesmo saldo", () => {
  const due = openOrderEditBalance({ total: 150, paidAmount: 100, storeCreditFromEdit: 20 });
  assert.equal(due, 70);
  assert.equal(isOnSendCard({
    id: "r",
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    storeCreditFromEdit: 20,
    enviado: false,
    reshipment: { id: "rs", status: "reenvio_pronto_para_envio" },
  }), false);
  assert.equal(openOrderEditBalance({ total: 150, paidAmount: 100, storeCreditUsed: 50 }), 0);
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
