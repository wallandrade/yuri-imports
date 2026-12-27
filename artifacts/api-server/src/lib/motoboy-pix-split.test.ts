import test from "node:test";
import assert from "node:assert/strict";
import {
  deliveryBalanceAfterEdit,
  isDeliveryBalanceOrder,
  motoboyFeeMatchesCoverage,
  orderDueOnDelivery,
  orderSaleValue,
  parseMotoboyPixDeliveryOnly,
  splitMotoboyPixPayment,
} from "./motoboy-pix-split";
import { buildOrderPaidWhatsappMessage } from "./order-paid-whatsapp";

test("desligado ou sem motoboy: não divide", () => {
  assert.equal(splitMotoboyPixPayment({ enabled: false, isMotoboy: true, shippingCost: 15, payable: 200 }), null);
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: false, shippingCost: 15, payable: 200 }), null);
});

test("motoboy ligado: Pix só da taxa, resto na entrega", () => {
  assert.deepEqual(
    splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 15, payable: 215.9 }),
    { pixAmount: 15, dueOnDelivery: 200.9 },
  );
});

test("taxa zero ou carrinho que não passa da taxa: Pix cobra tudo", () => {
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 0, payable: 300 }), null);
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 15, payable: 15 }), null);
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 15, payable: 10 }), null);
});

test("valores inválidos não dividem", () => {
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: Number.NaN, payable: 100 }), null);
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 10, payable: Number.NaN }), null);
});

test("taxa do navegador tem que bater com a cobertura", () => {
  assert.equal(motoboyFeeMatchesCoverage(15, 15), true);
  assert.equal(motoboyFeeMatchesCoverage(15, 15.004), true);
  assert.equal(motoboyFeeMatchesCoverage(0.01, 15), false);
  assert.equal(motoboyFeeMatchesCoverage(15, null), false);
  assert.equal(motoboyFeeMatchesCoverage(0, 0), false);
});

test("leitura do saldo e do valor do pedido inteiro", () => {
  assert.equal(orderDueOnDelivery({ amountDueOnDelivery: "200.90" }), 200.9);
  assert.equal(orderDueOnDelivery({ amountDueOnDelivery: null }), 0);
  assert.equal(orderDueOnDelivery({ amountDueOnDelivery: "x" }), 0);
  assert.equal(orderSaleValue({ total: "14.92", amountDueOnDelivery: "200.90" }), 215.82);
  assert.equal(orderSaleValue({ total: "99.28" }), 99.28);
  assert.equal(isDeliveryBalanceOrder({ amountDueOnDelivery: "0.00" }), true);
  assert.equal(isDeliveryBalanceOrder({ amountDueOnDelivery: null }), false);
});

test("edição: Pix já cobrado fica, muda o saldo; abaixo do Pix deixa de dividir", () => {
  assert.equal(deliveryBalanceAfterEdit({ fullPayable: 250.82, pixPortion: 14.92 }), 235.9);
  assert.equal(deliveryBalanceAfterEdit({ fullPayable: 14.92, pixPortion: 14.92 }), 0);
  assert.equal(deliveryBalanceAfterEdit({ fullPayable: 10, pixPortion: 14.92 }), null);
});

test("toggle", () => {
  assert.equal(parseMotoboyPixDeliveryOnly("1"), true);
  assert.equal(parseMotoboyPixDeliveryOnly("0"), false);
  assert.equal(parseMotoboyPixDeliveryOnly(null), false);
});

test("WhatsApp de pago lembra o saldo na entrega", () => {
  const withBalance = buildOrderPaidWhatsappMessage({ clientName: "Ana", orderNumber: 7, amountDueOnDelivery: "200.90" });
  assert.match(withBalance, /Quando o motoboy chegar, falta pagar \*R\$ 200,90\*/);
  const without = buildOrderPaidWhatsappMessage({ clientName: "Ana", orderNumber: 7 });
  assert.doesNotMatch(without, /Pagamento na entrega/);
});
