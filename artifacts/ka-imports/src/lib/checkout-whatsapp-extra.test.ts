import assert from "node:assert/strict";
import test from "node:test";
import {
  checkoutDeliveryDaysLabel,
  checkoutSellerNameText,
  checkoutWhatsappExtraLines,
} from "./checkout-whatsapp-extra.ts";

test("prazo e vendedor viram duas linhas", () => {
  assert.equal(
    checkoutWhatsappExtraLines({ deliveryDays: 5, sellerName: "Beatriz" }),
    "Prazo de entrega: 5 dias úteis\nVendedor: Beatriz\n",
  );
  assert.equal(checkoutWhatsappExtraLines({ deliveryDays: 1 }), "Prazo de entrega: 1 dia útil\n");
});

test("o que falta não entra", () => {
  assert.equal(checkoutWhatsappExtraLines({}), "");
  assert.equal(checkoutWhatsappExtraLines({ deliveryDays: null, sellerName: "  " }), "");
  assert.equal(checkoutWhatsappExtraLines({ sellerName: "Poly" }), "Vendedor: Poly\n");
});

test("prazo inválido some e nome é limpo", () => {
  assert.equal(checkoutDeliveryDaysLabel(0), "");
  assert.equal(checkoutDeliveryDaysLabel("abc"), "");
  assert.equal(checkoutDeliveryDaysLabel(200), "");
  assert.equal(checkoutSellerNameText("*Bia*\n_Loja_"), "Bia Loja");
  assert.equal(checkoutSellerNameText(null), "");
});
