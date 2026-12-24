import assert from "node:assert/strict";
import test from "node:test";

import {
  buildTrackingWhatsappMessage,
  cleanSellerName,
  deliveryDaysLabel,
  parseSentTrackingCodes,
  trackingCodesToAnnounce,
} from "./order-tracking-whatsapp";

test("EC e o mesmo código não avisam", () => {
  assert.deepEqual(trackingCodesToAnnounce("", "EC123456", []), []);
  assert.deepEqual(trackingCodesToAnnounce("ec999", "EC999", []), []);
  assert.deepEqual(trackingCodesToAnnounce("8880111", "8880111", []), []);
  assert.deepEqual(trackingCodesToAnnounce("EC123", "8880111", []), ["8880111"]);
  assert.deepEqual(trackingCodesToAnnounce("", "8880111", ["8880111"]), []);
});

test("mensagem leva o número do pedido e um código", () => {
  const message = buildTrackingWhatsappMessage({
    clientName: "Ivan Gomes",
    orderNumber: 1782,
    trackingCode: "8880111",
  });
  assert.match(message, /Ivan, seu código de rastreio chegou/);
  assert.match(message, /Pedido #1782/);
  assert.match(message, /8880111/);
  assert.match(message, /https:\/\/envioecomrastreio.com.br\/8880111/);
  assert.equal(message.includes("**"), false);
  assert.equal(message.includes("EC"), false);
});

test("lista gravada sai do json", () => {
  assert.deepEqual(parseSentTrackingCodes(""), []);
  assert.deepEqual(parseSentTrackingCodes("[\"8880111\"]"), ["8880111"]);
  assert.deepEqual(parseSentTrackingCodes("não-json"), []);
});

test("mensagem leva o prazo da EnvioEcom e o vendedor", () => {
  const message = buildTrackingWhatsappMessage({
    clientName: "Ivan Gomes",
    orderNumber: 1782,
    trackingCode: "8880111",
    deliveryDays: 5,
    sellerName: "Beatriz",
  });
  assert.match(message, /Prazo de entrega da transportadora: até \*5 dias úteis\* após a postagem/);
  assert.match(message, /Seu vendedor: \*Beatriz\*/);
  assert.equal(message.includes("**"), false);
});

test("sem prazo e sem vendedor a mensagem fica como antes", () => {
  const before = buildTrackingWhatsappMessage({ clientName: "Ivan", orderNumber: 1782, trackingCode: "8880111" });
  const empty = buildTrackingWhatsappMessage({
    clientName: "Ivan",
    orderNumber: 1782,
    trackingCode: "8880111",
    deliveryDays: null,
    sellerName: "  ",
  });
  assert.equal(empty, before);
  assert.equal(before.includes("Prazo"), false);
  assert.equal(before.includes("vendedor"), false);
});

test("só um dos dois aparece quando o outro falta", () => {
  const onlySeller = buildTrackingWhatsappMessage({ trackingCode: "8880111", sellerName: "Beatriz" });
  assert.match(onlySeller, /Seu vendedor/);
  assert.equal(onlySeller.includes("Prazo"), false);
  const onlyDays = buildTrackingWhatsappMessage({ trackingCode: "8880111", deliveryDays: 1 });
  assert.match(onlyDays, /até \*1 dia útil\*/);
  assert.equal(onlyDays.includes("vendedor"), false);
});

test("prazo inválido some e nome do vendedor é limpo", () => {
  assert.equal(deliveryDaysLabel(0), "");
  assert.equal(deliveryDaysLabel(-3), "");
  assert.equal(deliveryDaysLabel("abc"), "");
  assert.equal(deliveryDaysLabel(200), "");
  assert.equal(deliveryDaysLabel(7), "7 dias úteis");
  assert.equal(cleanSellerName("*Bia*\n_Loja_"), "Bia Loja");
  assert.equal(cleanSellerName(null), "");
});
