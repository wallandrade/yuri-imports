import test from "node:test";
import assert from "node:assert/strict";
import { dueOnDeliveryAmount, isMotoboyShippingName, parseMotoboyPixDeliveryOnly, splitMotoboyPixPayment } from "./motoboy-pix-split";

test("divide só com motoboy, ligado e taxa acima de zero", () => {
  assert.deepEqual(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 15, payable: 215.9 }), { pixAmount: 15, dueOnDelivery: 200.9 });
  assert.equal(splitMotoboyPixPayment({ enabled: false, isMotoboy: true, shippingCost: 15, payable: 215.9 }), null);
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: false, shippingCost: 15, payable: 215.9 }), null);
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 0, payable: 215.9 }), null);
  assert.equal(splitMotoboyPixPayment({ enabled: true, isMotoboy: true, shippingCost: 15, payable: 15 }), null);
});

test("saldo vindo da API e nome do frete", () => {
  assert.equal(dueOnDeliveryAmount(200.9), 200.9);
  assert.equal(dueOnDeliveryAmount(null), 0);
  assert.equal(dueOnDeliveryAmount("0"), 0);
  assert.equal(parseMotoboyPixDeliveryOnly("1"), true);
  assert.equal(parseMotoboyPixDeliveryOnly(undefined), false);
  assert.equal(isMotoboyShippingName("Motoboy"), true);
  assert.equal(isMotoboyShippingName("PAC"), false);
});
