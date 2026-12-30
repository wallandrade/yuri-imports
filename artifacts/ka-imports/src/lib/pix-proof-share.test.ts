import assert from "node:assert/strict";
import test from "node:test";

import { PROOF_MAX_BYTES, isMotoboyPaidOrder, motoboyReceiveLine, orderDisplayRef, orderSellerWhatsApp, pixAdjustmentLine, pixPaidExtraLines, pixPaidMessage, proofFileProblem, proofMessageTail, proofSendMode, storedPaidOrder } from "./pix-proof-share";

const brl = (v: number) => `R$ ${v.toFixed(2).replace(".", ",")}`;

const order = {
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
  total: 84.29,
  pixUniqueCents: -71,
  orderNumber: 3756,
  orderRef: "3756",
  orderId: "9a590f6f07c3b4ec",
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
  assert.match(msg, /\*Nº do Pedido:\* 3756\n/, "número do pedido do admin, não o código longo");
  assert.doesNotMatch(msg, /9a590f6f07c3b4ec/);
  assert.match(msg, /2x Produto — R\$ 100,00/);
  assert.match(msg, /\*Desconto:\* -R\$ 15,00/);
  assert.match(msg, /Desconto de identificação do Pix:\* -R\$ 0,71/);
  assert.match(msg, /\*Total Pago:\* R\$ 84,29/);
  assert.ok(msg.endsWith("Segue o comprovante do Pix em anexo."));
});

test("sem os dados do pedido no aparelho: manda só o número", () => {
  const msg = pixPaidMessage(null, orderDisplayRef({ orderNumber: 3756, orderId: "9a590f6f07c3b4ec" }), brl, proofMessageTail("chat"));
  assert.match(msg, /\*Pedido:\* 3756\n/);
  assert.ok(msg.endsWith("Vou enviar o comprovante do Pix aqui na conversa."));
  assert.doesNotMatch(pixPaidMessage(null, null, brl), /Pedido:/);
});

test("pedido salvo no aparelho: só usa se for o mesmo pedido", () => {
  const raw = JSON.stringify(order);
  assert.equal(storedPaidOrder(raw, "9a590f6f07c3b4ec")?.orderNumber, 3756);
  assert.equal(storedPaidOrder(raw, null)?.orderNumber, 3756);
  assert.equal(storedPaidOrder(raw, "outro-id"), null, "outro pedido: não mistura os dados");
  assert.equal(storedPaidOrder("{bad", "9a590f6f07c3b4ec"), null);
  assert.equal(storedPaidOrder(null, "9a590f6f07c3b4ec"), null);
  assert.equal(storedPaidOrder(JSON.stringify({ orderId: "9a590f6f07c3b4ec" }), "9a590f6f07c3b4ec"), null);
});

test("número do pedido: o do admin; o código longo só se não houver número", () => {
  assert.equal(orderDisplayRef({ orderNumber: 3756, orderRef: "3756", orderId: "9a590f6f07c3b4ec" }), "3756");
  assert.equal(orderDisplayRef({ orderNumber: null, orderRef: "3756", orderId: "9a590f6f07c3b4ec" }), "3756");
  assert.equal(orderDisplayRef({ orderNumber: null, orderRef: null, orderId: "9a590f6f07c3b4ec" }), "9a590f6f07c3b4ec");
  assert.equal(orderDisplayRef(null), null);
});

test("linha do ajuste: desconto com menos, primeiros pedidos com mais", () => {
  assert.equal(pixAdjustmentLine(-71, brl), "*Desconto de identificação do Pix:* -R$ 0,71\n");
  assert.equal(pixAdjustmentLine(37, brl), "*Centavos de identificação do Pix:* +R$ 0,37\n");
  assert.equal(pixAdjustmentLine(0, brl), "");
  assert.equal(pixAdjustmentLine(undefined, brl), "");
  assert.equal(pixAdjustmentLine(-150, brl), "");
});

test("mensagem do pedido: prazo e vendedor depois do total, como no checkout", () => {
  const msg = pixPaidMessage({ ...order, sellerName: "Poly", deliveryDays: 5 }, "3756", brl, proofMessageTail("chat"));
  assert.match(msg, /\*Total Pago:\* R\$ 84,29\n\*Prazo de entrega:\* 5 dias úteis\n\*Vendedor:\* Poly\n\nVou enviar o comprovante/);
});

test("mensagem do pedido: sem prazo (motoboy) e sem vendedor, nada a mais", () => {
  const msg = pixPaidMessage({ ...order, sellerName: null, deliveryDays: null }, "3756", brl, proofMessageTail("share"));
  assert.doesNotMatch(msg, /Prazo de entrega|Vendedor/);
  assert.match(msg, /\*Total Pago:\* R\$ 84,29\n\nSegue o comprovante/);
  assert.equal(pixPaidExtraLines({ deliveryDays: 1, sellerName: " *Ana*  Lima " }), "*Prazo de entrega:* 1 dia útil\n*Vendedor:* Ana Lima\n");
});

test("WhatsApp do vendedor do pedido: só número de telefone", () => {
  assert.equal(orderSellerWhatsApp("+55 (35) 99999-0000"), "5535999990000");
  assert.equal(orderSellerWhatsApp(null), "");
  assert.equal(orderSellerWhatsApp("123"), "");
  assert.equal(orderSellerWhatsApp("1".repeat(16)), "");
});

test("Pix pago do motoboy com Pix só da entrega: saldo da chegada abaixo do Total Pago", () => {
  const msg = pixPaidMessage({ ...order, amountDueOnDelivery: 200.9 }, "3756", brl, proofMessageTail("chat"));
  assert.match(msg, /\*Total Pago:\* R\$ [\d,.]+\n\*A pagar na entrega \(motoboy\):\* R\$ 200,90\n/);
  assert.doesNotMatch(pixPaidMessage(order, "3756", brl), /A pagar na entrega/);
});

const motoboyOrder = {
  ...order,
  clientName: "Cliente Motoboy",
  clientPhone: "(11) 90000-0000",
  address: { street: "Rua B", number: "20", complement: "Apto 5", neighborhood: "Jardim", city: "Cidade", state: "SP", cep: "00000-001" },
  products: [{ name: "Produto A", quantity: 1, price: 609 }, { name: "Produto B", quantity: 1, price: 739, variantLabel: "60mg" }],
  shippingType: "Motoboy",
  shippingCost: 100,
  subtotal: 1348,
  discountAmount: 0,
  total: 1447.98,
  pixUniqueCents: -2,
  orderNumber: 4001,
  orderRef: "4001",
  isMotoboy: true,
  motoboySlotDate: "2026-12-31",
  motoboySlotLabel: "14h às 18h",
  sellerName: "Vendedora Teste",
};

test("Motoboy: Pix pago sai no formato ENTREGAS DE HOJE", () => {
  const msg = pixPaidMessage(motoboyOrder, null, brl, proofMessageTail("chat"));
  assert.ok(msg.startsWith("🛵 *ENTREGAS DE HOJE*\n━━━━━━━━━━━━━━━━━━\n\n✅ *Pix pago*\n\n📦 *ENTREGA #4001*\n"));
  assert.doesNotMatch(msg, /Pagamento PIX Realizado/);
  assert.match(msg, /👤 \*Cliente:\* Cliente Motoboy\n📞 \*Telefone:\* \(11\) 90000-0000\n/);
  assert.match(msg, /📍 \*Endereço:\* Rua B, 20 — Apto 5\n/);
  assert.match(msg, /🏙️ \*Cidade:\* Cidade\/SP\n📮 \*CEP:\* 00000-001\n/);
  assert.match(msg, /🗓️ \*Receber:\* 31\/12\/2026 — 14h às 18h/);
  assert.match(msg, /• 1x Produto A\n• 1x Produto B \(60mg\)\n/);
  assert.match(msg, /💰 \*Subtotal:\* R\$ 1348,00\n🏍️ \*Motoboy:\* R\$ 100,00\n🔢 \*Desconto de identificação do Pix:\* -R\$ 0,02\n💵 \*TOTAL PAGO: R\$ 1447,98\*\n/);
  assert.match(msg, /🧑‍💼 \*Vendedor:\* Vendedora Teste\n/);
  assert.doesNotMatch(msg, /CPF|E-mail|COBRAR/);
  assert.ok(msg.endsWith("Vou enviar o comprovante do Pix aqui na conversa."));
});

test("Motoboy com Pix só da entrega: mostra o pago e o que cobrar na chegada", () => {
  const msg = pixPaidMessage({ ...motoboyOrder, total: 99.98, amountDueOnDelivery: 1348 }, null, brl);
  assert.match(msg, /✅ \*Pago no Pix:\* R\$ 99,98\n💵 \*COBRAR NA ENTREGA: R\$ 1348,00\*\n/);
  assert.doesNotMatch(msg, /TOTAL PAGO/);
});

test("Motoboy: pedido salvo antes da marca vai pelo nome do frete; outros fretes não mudam", () => {
  assert.equal(isMotoboyPaidOrder({ shippingType: "Motoboy" }), true);
  assert.equal(isMotoboyPaidOrder({ shippingType: "PAC" }), false);
  assert.equal(isMotoboyPaidOrder({ shippingType: "Motoboy", isMotoboy: false }), false);
  const { isMotoboy: _m, motoboySlotDate: _d, motoboySlotLabel: _l, ...legacy } = motoboyOrder;
  assert.match(pixPaidMessage(legacy, null, brl), /ENTREGAS DE HOJE/);
  assert.match(motoboyReceiveLine(null, null), /Horário a confirmar/);
  assert.match(pixPaidMessage(order, null, brl), /Pagamento PIX Realizado/);
});
