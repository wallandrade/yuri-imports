import assert from "node:assert/strict";
import test from "node:test";
import { isServerToServerPath } from "./server-to-server-paths";

const OLD_PIX_CONFIRMATIONS = [
  "/api/webhook/pix",
  "/api/webhook",
  "/api/webhook/pix/order/tok/pedido-1",
  "/api/webhook/pix/charge/tok/cobranca-1",
  "/api/webhook/raffle-pix",
  "/api/pix/callback/tok",
  "/api/custom-charges/callback/tok/cobranca-1",
];

test("confirmação de PIX antigo não entra no limite da loja", () => {
  for (const path of OLD_PIX_CONFIRMATIONS) {
    assert.equal(isServerToServerPath(path), true, path);
  }
});

test("Z-API e webhook de frete também ficam fora do balde", () => {
  for (const path of [
    "/api/whatsapp/support/inbound",
    "/api/whatsapp/groups/inbound",
    "/api/webhook/superfrete/conta-1",
    "/api/webhook/envioecom",
  ]) {
    assert.equal(isServerToServerPath(path), true, path);
  }
});

test("senha, PIX do checkout e catalog-grant continuam no limite", () => {
  for (const path of [
    "/api/verify-password",
    "/api/checkout/pix",
    "/api/checkout/catalog-grant",
    "/api/orders",
  ]) {
    assert.equal(isServerToServerPath(path), false, path);
  }
});
