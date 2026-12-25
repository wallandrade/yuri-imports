import assert from "node:assert/strict";
import test from "node:test";

import { PROOF_MAX_BYTES, pixPaidMessage, proofFileProblem, proofMessageTail, proofSendMode, storedPaidOrder } from "./pix-proof-share";

const brl = (v: number) => `R$ ${v.toFixed(2).replace(".", ",")}`;

const order = {
  orderId: "3750",
  clientName: "Cliente Teste",
  clientPhone: "11999999999",
  clientEmail: "cliente@example.com",
  clientDocument: "000.000.000-00",
  address: { street: "Rua A", number: "10", complement: "", neighborhood: "Centro", city: "Cidade", state: "SP", cep: "00000-000" },
  products: [{ name: "Produto", quantity: 2, price: 50 }],
  shippingType: "PAC",
  shippingCost: 0,
  includeInsurance: false,
  insuranceAmount: 0,
  subtotal: 100,
  discountAmount: 15,
  couponCode: "",
  total: 85.17,
  pixUniqueCents: 17,
};

test("comprovante: foto ou PDF até 10 MB", () => {
  assert.equal(proofFileProblem({ type: "image/jpeg", size: 200_000 }), null);
  assert.equal(proofFileProblem({ type: "image/png", size: PROOF_MAX_BYTES }), null);
  assert.equal(proofFileProblem({ type: "application/pdf", size: 50_000 }), null);
  assert.match(String(proofFileProblem(null)), /Escolha/);
  assert.match(String(proofFileProblem({ type: "text/html", size: 10 })), /foto ou um PDF/);
  assert.match(String(proofFileProblem({ type: "", size: 10 })), /foto ou um PDF/);
  assert.match(String(proofFileProblem({ type: "image/jpeg", size: 0 })), /vazio/);
  assert.match(String(proofFileProblem({ type: "image/jpeg", size: PROOF_MAX_BYTES + 1 })), /10 MB/);
});

test("com arquivo e celular que compartilha arquivo: vai pelo menu de compartilhar", () => {
  assert.equal(proofSendMode({ hasFile: true, canShareFiles: true }), "share");
  assert.equal(proofSendMode({ hasFile: true, canShareFiles: false }), "chat");
  assert.equal(proofSendMode({ hasFile: false, canShareFiles: true }), "chat");
  assert.match(proofMessageTail("share"), /em anexo/);
  assert.match(proofMessageTail("chat"), /aqui na conversa/);
});

test("mensagem do pedido: mesma de antes, com centavos e total", () => {
  const msg = pixPaidMessage(order, "3750", brl, proofMessageTail("share"));
  assert.match(msg, /Pagamento PIX Realizado/);
  assert.match(msg, /\*Nº do Pedido:\* 3750/);
  assert.match(msg, /2x Produto — R\$ 100,00/);
  assert.match(msg, /\*Desconto:\* -R\$ 15,00/);
  assert.match(msg, /Centavos de identificação do Pix:\* \+R\$ 0,17/);
  assert.match(msg, /\*Total Pago:\* R\$ 85,17/);
  assert.ok(msg.endsWith("Segue o comprovante do Pix em anexo."));
});

test("sem os dados do pedido no aparelho: manda só o número", () => {
  const msg = pixPaidMessage(null, "3750", brl, proofMessageTail("chat"));
  assert.match(msg, /\*Pedido:\* 3750/);
  assert.ok(msg.endsWith("Vou enviar o comprovante do Pix aqui na conversa."));
  assert.doesNotMatch(pixPaidMessage(null, null, brl), /Pedido:/);
});

test("pedido salvo no aparelho: só usa se for o mesmo pedido", () => {
  const raw = JSON.stringify(order);
  assert.equal(storedPaidOrder(raw, "3750")?.orderId, "3750");
  assert.equal(storedPaidOrder(raw, null)?.orderId, "3750");
  assert.equal(storedPaidOrder(raw, "9999"), null, "outro pedido: não mistura os dados");
  assert.equal(storedPaidOrder("{bad", "3750"), null);
  assert.equal(storedPaidOrder(null, "3750"), null);
  assert.equal(storedPaidOrder(JSON.stringify({ orderId: "3750" }), "3750"), null);
});
