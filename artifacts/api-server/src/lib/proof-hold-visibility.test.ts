import assert from "node:assert/strict";
import test from "node:test";
import { isProofHoldVisible } from "./proof-hold-visibility";

test("comprovante do grupo aguardando extrato não aparece", () => {
  assert.equal(isProofHoldVisible({ source: "whatsapp_group", otherOrderId: null, statementStatus: "awaiting_statement" }), false);
});

test("depois do extrato: conferência manual ou casou aparecem", () => {
  assert.equal(isProofHoldVisible({ source: "whatsapp_group", otherOrderId: null, statementStatus: "needs_review" }), true);
  assert.equal(isProofHoldVisible({ source: "whatsapp_group", otherOrderId: null, statementStatus: "matched" }), true);
});

test("comprovante repetido aparece na hora, mesmo aguardando extrato", () => {
  assert.equal(isProofHoldVisible({ source: "whatsapp_group", otherOrderId: "ka:abc", statementStatus: "awaiting_statement" }), true);
  assert.equal(isProofHoldVisible({ source: "whatsapp_group", otherOrderId: "uuid-1", statementStatus: null }), true);
});

test("sem conferência registrada (aviso antigo ou sem tabelas) continua aparecendo", () => {
  assert.equal(isProofHoldVisible({ source: "whatsapp_group", otherOrderId: null, statementStatus: null }), true);
});

test("pendência do 2º pedido do mesmo cliente não muda", () => {
  assert.equal(isProofHoldVisible({ source: "pix", otherOrderId: "o2", statementStatus: "awaiting_statement" }), true);
  assert.equal(isProofHoldVisible({ source: null, otherOrderId: null, statementStatus: null }), true);
});
