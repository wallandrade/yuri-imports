import assert from "node:assert/strict";
import test from "node:test";
import { approveChoice, duplicateWarningFromConflicts } from "./duplicate-payment-warning.ts";

test("aviso traz o número e a vendedora", () => {
  const text = duplicateWarningFromConflicts([
    { orderId: "abc", orderNumber: 11, sellerName: "Larissa", state: "preconfirmed" },
  ]);
  assert.match(text, /#11/);
  assert.match(text, /Larissa/);
  assert.match(text, /pré-confirmado/);
});

test("aprovação mostra os dois quando há conflito e segura se o outro já está pago", () => {
  assert.equal(approveChoice([]), "plain");
  assert.equal(approveChoice([{ orderId: "1", state: "preconfirmed", sellerName: "Poly" }]), "approve_only");
  assert.equal(approveChoice([{ orderId: "1", state: "paid", sellerName: "Poly" }]), "hold_or_release");
});
