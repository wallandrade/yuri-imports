import assert from "node:assert/strict";
import test from "node:test";
import { isServerToServerPath } from "./server-to-server-paths";
import { ordersPostSkipsRateLimit } from "./orders-write-limit";

const allow = (origin: string) => origin === "https://loja.test";

test("pedido sem Origin e sem Referer entra no limite", () => {
  assert.equal(ordersPostSkipsRateLimit({ origin: null, refererOrigin: null, isAllowed: allow }), false);
  assert.equal(ordersPostSkipsRateLimit({ origin: "  ", refererOrigin: "", isAllowed: allow }), false);
});

test("origem permitida e origem forjada entram no limite", () => {
  assert.equal(ordersPostSkipsRateLimit({
    origin: "https://loja.test",
    refererOrigin: "https://loja.test",
    isAllowed: allow,
  }), false);
  assert.equal(ordersPostSkipsRateLimit({
    origin: "https://outro.test",
    refererOrigin: null,
    isAllowed: allow,
  }), false);
});

test("webhook de PIX não é o POST de pedido", () => {
  assert.equal(isServerToServerPath("/api/webhook/pix"), true);
  assert.equal(isServerToServerPath("/api/orders"), false);
  assert.equal(isServerToServerPath("/api/pix/callback/tok"), true);
});
