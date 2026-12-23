import assert from "node:assert/strict";
import test from "node:test";

import { splitHoldMessage } from "./held-pix-card";

test("separa frase, hash, remetente e mensagem do comprovante repetido", () => {
  const parts = splitHoldMessage(
    "Comprovante duplicado: a mesma imagem já foi registrada no pedido Ka #3390 (outra vendedora/loja). Segurado aguardando a decisão do Wallace. Hash 3a2af5f94078… Remetente: Beatriz (5511917082244). Mensagem: 3EB0D408D0E0F611784104.",
  );
  assert.deepEqual(parts, {
    text: "Comprovante duplicado: a mesma imagem já foi registrada no pedido Ka #3390 (outra vendedora/loja). Segurado aguardando a decisão do Wallace.",
    hash: "3a2af5f94078…",
    senderName: "Beatriz",
    senderPhone: "5511917082244",
    messageId: "3EB0D408D0E0F611784104",
  });
});

test("remetente e mensagem desconhecidos ('?') e telefone vazio", () => {
  const parts = splitHoldMessage(
    "Comprovante recebido no grupo interno, mas o pedido #3401 não está aguardando pagamento (status atual: paid). Aguardando conferência do Wallace. Hash abc123def456… Remetente: ? (). Mensagem: ?.",
  );
  assert.ok(parts);
  assert.equal(parts.senderName, "?");
  assert.equal(parts.senderPhone, "");
  assert.equal(parts.messageId, "?");
  assert.match(parts.text, /status atual: paid\)\. Aguardando conferência do Wallace\.$/);
});

test("nome com espaços e frase com travessão continuam inteiros", () => {
  const parts = splitHoldMessage(
    "Comprovante recebido no grupo interno (WhatsApp) pro pedido #3373. Aguardando conferência e aprovação do Wallace — valor e pagador conferidos na aprovação (sem OCR nesta versão). Hash 0011aabbccdd… Remetente: Ana Paula Souza (5511900000000). Mensagem: 3EB0ABC.",
  );
  assert.ok(parts);
  assert.equal(parts.senderName, "Ana Paula Souza");
  assert.match(parts.text, /\(sem OCR nesta versão\)\.$/);
});

test("mensagem fora do formato fica inteira (null)", () => {
  assert.equal(splitHoldMessage("Comprovante no grupo interno."), null);
  assert.equal(splitHoldMessage(""), null);
  assert.equal(splitHoldMessage(null), null);
  assert.equal(splitHoldMessage("Hash abc… Remetente: X (1). Mensagem: Y."), null);
});
