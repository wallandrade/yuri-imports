import assert from "node:assert/strict";
import test from "node:test";
import { mergeOrderPaymentProofs, orderEditRequiresResubmittedProofs } from "./order-edit-proofs";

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
