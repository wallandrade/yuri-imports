import assert from "node:assert/strict";
import test from "node:test";
import {
  applySerializedPaymentClaims,
  conflictFromOrder,
  decideDuplicatePayment,
  DUPLICATE_ORDER_WINDOW_MS,
  isInsideDuplicateWindow,
  isLockContentionError,
  isPixStopOutcome,
  normalizeCustomerDocument,
  normalizeCustomerPhone,
  paymentProofSha256,
  sellerCommissionEligible,
  type DuplicateOrderView,
} from "./duplicate-order-payment";

function order(partial: Partial<DuplicateOrderView> & Pick<DuplicateOrderView, "id" | "sellerCode" | "sellerName">): DuplicateOrderView {
  return {
    orderNumber: partial.orderNumber ?? null,
    status: partial.status ?? "pending",
    phone: partial.phone ?? "(11) 98888-7777",
    document: partial.document ?? "123.456.789-09",
    parentOrderId: partial.parentOrderId ?? null,
    preconfirmed: partial.preconfirmed ?? false,
    proofHashes: partial.proofHashes ?? [],
    clientName: partial.clientName ?? "Cliente",
    total: partial.total ?? "150.00",
    ...partial,
  };
}

test("telefone e CPF normalizados batem com máscara diferente", () => {
  assert.equal(normalizeCustomerPhone("+55 (11) 98888-7777"), "11988887777");
  assert.equal(normalizeCustomerPhone("(11) 98888-7777"), "11988887777");
  assert.equal(normalizeCustomerPhone("011988887777"), "11988887777");
  assert.equal(normalizeCustomerPhone("55011988887777"), "11988887777");
  assert.equal(normalizeCustomerPhone("5555999998888"), "55999998888");
  assert.equal(normalizeCustomerDocument("123.456.789-09"), "12345678909");
  assert.equal(normalizeCustomerDocument(""), "");
  assert.equal(normalizeCustomerPhone(""), "");
});

test("Poly marca pago primeiro: comissão dela, Larissa fica segurada", () => {
  const poly = order({ id: "poly-1", orderNumber: 10, sellerCode: "poly", sellerName: "Poly", status: "pending" });
  const larissa = order({
    id: "larissa-1",
    orderNumber: 11,
    sellerCode: "larissa",
    sellerName: "Larissa",
    status: "pending",
    phone: "+55 11 98888-7777",
    document: "12345678909",
    preconfirmed: true,
  });

  const marked = decideDuplicatePayment({ actor: "trusted_mark_paid", order: poly, others: [larissa] });
  assert.equal(marked.outcome, "warn");
  assert.equal(marked.marksPaid, true);
  assert.equal(marked.grantsCommission, true);
  assert.match(marked.message, /#11/);
  assert.match(marked.message, /Larissa/);
  assert.match(marked.message, /pré-confirmado/);
  poly.status = "paid";

  const approval = decideDuplicatePayment({
    actor: "primary_approve",
    order: larissa,
    others: [poly],
    actorIsPrimary: true,
  });
  assert.equal(approval.outcome, "hold");
  assert.equal(approval.marksPaid, false);
  assert.equal(approval.grantsCommission, false);
  assert.match(approval.message, /#10/);
  assert.match(approval.message, /Poly/);
  assert.equal(larissa.status, "pending");
  assert.equal(sellerCommissionEligible(poly.status, marked.grantsCommission), true);
  assert.equal(sellerCommissionEligible(larissa.status, approval.grantsCommission), false);
});

test("admin aprova a Larissa antes da Poly: comissão da Larissa e a Poly fica segurada", () => {
  const poly = order({ id: "poly-1", orderNumber: 10, sellerCode: "poly", sellerName: "Poly", status: "pending" });
  const larissa = order({
    id: "larissa-1",
    orderNumber: 11,
    sellerCode: "larissa",
    sellerName: "Larissa",
    status: "awaiting_payment",
    preconfirmed: true,
  });

  const preconfirm = decideDuplicatePayment({ actor: "limited_preconfirm", order: larissa, others: [poly] });
  assert.equal(preconfirm.outcome, "allow");
  assert.equal(preconfirm.marksPaid, false);
  assert.equal(preconfirm.grantsCommission, false);

  const approval = decideDuplicatePayment({
    actor: "primary_approve",
    order: larissa,
    others: [poly],
    actorIsPrimary: true,
  });
  assert.equal(approval.outcome, "allow");
  assert.equal(approval.marksPaid, true);
  assert.equal(approval.grantsCommission, true);
  larissa.status = "paid";
  larissa.preconfirmed = false;

  const later = decideDuplicatePayment({ actor: "trusted_mark_paid", order: poly, others: [larissa] });
  assert.equal(later.outcome, "hold");
  assert.equal(later.marksPaid, false);
  assert.equal(later.grantsCommission, false);
  assert.match(later.message, /#11/);
  assert.match(later.message, /Larissa/);
  assert.equal(poly.status, "pending");
  assert.equal(sellerCommissionEligible("paid", approval.grantsCommission), true);
  assert.equal(sellerCommissionEligible(poly.status, later.grantsCommission), false);
});

test("o mesmo comprovante bloqueia a segunda confirmação", () => {
  const bytes = Buffer.from("comprovante-igual");
  const hash = paymentProofSha256(bytes);
  assert.equal(paymentProofSha256(Buffer.from("comprovante-igual")), hash);
  const poly = order({
    id: "poly-1",
    orderNumber: 10,
    sellerCode: "poly",
    sellerName: "Poly",
    status: "pending",
    proofHashes: [hash],
  });
  const larissa = order({
    id: "larissa-1",
    orderNumber: 11,
    sellerCode: "larissa",
    sellerName: "Larissa",
    status: "pending",
  });
  const blocked = decideDuplicatePayment({
    actor: "limited_preconfirm",
    order: larissa,
    others: [poly],
    incomingProofHash: hash,
    proofOwners: [conflictFromOrder(poly, "preconfirmed")],
  });
  assert.equal(blocked.outcome, "block_same_proof");
  assert.equal(blocked.marksPaid, false);
  assert.equal(blocked.grantsCommission, false);
  assert.match(blocked.message, /#10/);
  assert.match(blocked.message, /Poly/);
  assert.match(blocked.message, /bloqueada/);
  assert.equal(larissa.status, "pending");
  assert.equal(poly.status, "pending");
});

test("segundo pedido legítimo só fica pago quando o admin principal libera", () => {
  const poly = order({ id: "poly-1", orderNumber: 10, sellerCode: "poly", sellerName: "Poly", status: "paid" });
  const larissa = order({
    id: "larissa-1",
    orderNumber: 22,
    sellerCode: "larissa",
    sellerName: "Larissa",
    status: "pending",
    preconfirmed: true,
    phone: "+55 11 98888-7777",
    document: "12345678909",
  });
  const held = decideDuplicatePayment({
    actor: "primary_approve",
    order: larissa,
    others: [poly],
    actorIsPrimary: true,
  });
  assert.equal(held.outcome, "hold");
  assert.equal(held.marksPaid, false);
  assert.equal(larissa.status, "pending");
  assert.notEqual(larissa.status, "cancelled");

  const released = decideDuplicatePayment({
    actor: "primary_approve",
    order: larissa,
    others: [poly],
    actorIsPrimary: true,
    releaseLegitimate: true,
  });
  assert.equal(released.marksPaid, true);
  assert.equal(released.grantsCommission, true);
  assert.match(released.message, /Segundo pedido/);
  larissa.status = "paid";
  assert.equal(sellerCommissionEligible(poly.status, true), true);
  assert.equal(sellerCommissionEligible(larissa.status, released.grantsCommission), true);

  const trustedCannotRelease = decideDuplicatePayment({
    actor: "trusted_mark_paid",
    order: { ...larissa, status: "pending" },
    others: [poly],
    releaseLegitimate: true,
    actorIsPrimary: false,
  });
  assert.equal(trustedCannotRelease.outcome, "hold");
});

test("PIX sem conflito confirma, PIX do segundo pedido fica segurado e o antigo continua pago", () => {
  const alone = order({ id: "sozinho", orderNumber: 1, sellerCode: "poly", sellerName: "Poly", phone: "11911112222", document: "11144477735" });
  const firstPix = decideDuplicatePayment({ actor: "pix", order: alone, others: [] });
  assert.equal(firstPix.outcome, "allow");
  assert.equal(firstPix.marksPaid, true);
  assert.equal(firstPix.grantsCommission, true);

  const poly = order({ id: "poly-1", orderNumber: 10, sellerCode: "poly", sellerName: "Poly", status: "paid" });
  const larissa = order({ id: "larissa-1", orderNumber: 11, sellerCode: "larissa", sellerName: "Larissa", status: "awaiting_payment" });
  const secondPix = decideDuplicatePayment({
    actor: "pix",
    order: larissa,
    others: [poly],
    releaseLegitimate: true,
    actorIsPrimary: true,
  });
  assert.equal(secondPix.outcome, "hold");
  assert.equal(secondPix.marksPaid, false);
  assert.equal(secondPix.grantsCommission, false);
  assert.equal(poly.status, "paid");

  const retry = decideDuplicatePayment({ actor: "pix", order: poly, others: [larissa], releaseLegitimate: true, actorIsPrimary: true });
  assert.equal(retry.outcome, "allow");
  assert.equal(retry.marksPaid, false);
  assert.equal(poly.status, "paid");
});

test("mesmo vendedor, cliente diferente e reenvio não são conflito", () => {
  const poly = order({ id: "poly-1", orderNumber: 10, sellerCode: "poly", sellerName: "Poly", status: "paid" });
  const sameSeller = order({ id: "poly-2", orderNumber: 12, sellerCode: "poly", sellerName: "Poly", status: "pending" });
  assert.equal(decideDuplicatePayment({ actor: "trusted_mark_paid", order: sameSeller, others: [poly] }).outcome, "allow");

  const otherCustomer = order({
    id: "outro",
    orderNumber: 13,
    sellerCode: "larissa",
    sellerName: "Larissa",
    phone: "21988887777",
    document: "390.533.447-05",
  });
  assert.equal(decideDuplicatePayment({ actor: "trusted_mark_paid", order: otherCustomer, others: [poly] }).outcome, "allow");

  const child = order({ id: "filho", orderNumber: 14, sellerCode: "larissa", sellerName: "Larissa", parentOrderId: "poly-1" });
  assert.equal(decideDuplicatePayment({ actor: "pix", order: child, others: [poly] }).marksPaid, false);

  const blank = order({ id: "sem", orderNumber: 15, sellerCode: "larissa", sellerName: "Larissa", phone: "", document: "" });
  const blankOther = order({ id: "sem-2", orderNumber: 16, sellerCode: "poly", sellerName: "Poly", status: "paid", phone: "", document: "" });
  assert.equal(decideDuplicatePayment({ actor: "pix", order: blank, others: [blankOther] }).outcome, "allow");
});

test("pré-confirmação avisa e não marca pago quando o outro já está pago", () => {
  const poly = order({ id: "poly-1", orderNumber: 10, sellerCode: "poly", sellerName: "Poly", status: "paid" });
  const larissa = order({ id: "larissa-1", orderNumber: 11, sellerCode: "larissa", sellerName: "Larissa", status: "pending" });
  const decision = decideDuplicatePayment({ actor: "limited_preconfirm", order: larissa, others: [poly] });
  assert.equal(decision.outcome, "warn");
  assert.equal(decision.marksPaid, false);
  assert.equal(decision.grantsCommission, false);
  assert.match(decision.message, /#10/);
  assert.match(decision.message, /Poly/);
});

test("cliente recorrente: pedido pago antigo de outra vendedora não segura o pedido novo", () => {
  const now = Date.parse("2026-12-18T15:00:00.000Z");
  const oldPaid = order({
    id: "poly-antiga",
    orderNumber: 4,
    sellerCode: "poly",
    sellerName: "Poly",
    status: "paid",
    createdAt: new Date(now - DUPLICATE_ORDER_WINDOW_MS - 60 * 60 * 1000).toISOString(),
  });
  const fresh = order({
    id: "larissa-nova",
    orderNumber: 80,
    sellerCode: "larissa",
    sellerName: "Larissa",
    status: "awaiting_payment",
    createdAt: new Date(now).toISOString(),
  });
  assert.equal(isInsideDuplicateWindow(fresh.createdAt, oldPaid.createdAt), false);
  const pix = decideDuplicatePayment({ actor: "pix", order: fresh, others: [oldPaid] });
  assert.equal(pix.outcome, "allow");
  assert.equal(pix.marksPaid, true);
  assert.equal(pix.grantsCommission, true);
  assert.equal(oldPaid.status, "paid");

  const near = order({
    ...oldPaid,
    id: "poly-perto",
    orderNumber: 79,
    status: "paid",
    createdAt: new Date(now - DUPLICATE_ORDER_WINDOW_MS + 60 * 1000).toISOString(),
  });
  const held = decideDuplicatePayment({ actor: "pix", order: fresh, others: [near] });
  assert.equal(held.outcome, "hold");
  assert.equal(held.marksPaid, false);
});

test("duas confirmações ao mesmo tempo: a trava deixa só a primeira marcar pago", () => {
  const createdAt = "2026-12-18T15:00:00.000Z";
  const poly = order({ id: "poly-1", orderNumber: 10, sellerCode: "poly", sellerName: "Poly", status: "pending", createdAt });
  const larissa = order({
    id: "larissa-1",
    orderNumber: 11,
    sellerCode: "larissa",
    sellerName: "Larissa",
    status: "pending",
    preconfirmed: true,
    createdAt,
  });
  const [first, second] = applySerializedPaymentClaims({
    orders: [poly, larissa],
    claims: [
      { orderId: "poly-1", actor: "trusted_mark_paid" },
      { orderId: "larissa-1", actor: "primary_approve", actorIsPrimary: true },
    ],
  });
  assert.equal(first.decision.marksPaid, true);
  assert.equal(first.decision.grantsCommission, true);
  assert.equal(first.statusAfter, "paid");
  assert.equal(second.decision.outcome, "hold");
  assert.equal(second.decision.marksPaid, false);
  assert.equal(second.decision.grantsCommission, false);
  assert.equal(second.statusAfter, "pending");
});

test("comprovante sem a tabela nova não trava a confirmação", () => {
  const larissa = order({ id: "larissa-1", orderNumber: 11, sellerCode: "larissa", sellerName: "Larissa" });
  const decision = decideDuplicatePayment({
    actor: "proof_upload",
    order: larissa,
    others: [],
    incomingProofHash: "abc",
    proofRegistryReady: false,
  });
  assert.equal(decision.outcome, "allow");
  assert.equal(decision.marksPaid, true);
  assert.equal(decision.grantsCommission, true);
});

test("PIX de pedido filho ou cancelado não é barrado pela checagem de duplicado", () => {
  const poly = order({ id: "poly-1", orderNumber: 10, sellerCode: "poly", sellerName: "Poly", status: "paid" });
  const child = order({ id: "child-1", orderNumber: 12, sellerCode: "larissa", sellerName: "Larissa", parentOrderId: "x" });
  const cancelled = order({ id: "c-1", orderNumber: 13, sellerCode: "larissa", sellerName: "Larissa", status: "cancelled" });
  for (const current of [child, cancelled]) {
    const decision = decideDuplicatePayment({ actor: "pix", order: current, others: [poly] });
    assert.equal(decision.outcome, "allow");
    assert.equal(isPixStopOutcome(decision), false);
  }
});

test("PIX para quando o pedido fica segurado ou o comprovante é repetido", () => {
  const poly = order({ id: "poly-1", orderNumber: 10, sellerCode: "poly", sellerName: "Poly", status: "paid" });
  const larissa = order({ id: "larissa-1", orderNumber: 11, sellerCode: "larissa", sellerName: "Larissa" });
  const decision = decideDuplicatePayment({ actor: "pix", order: larissa, others: [poly] });
  assert.equal(decision.outcome, "hold");
  assert.equal(isPixStopOutcome(decision), true);
  assert.equal(isPixStopOutcome({ outcome: "block_same_proof" }), true);
  assert.equal(isPixStopOutcome({ outcome: "warn" }), false);
  assert.equal(isPixStopOutcome({ outcome: "allow" }), false);
});

test("deadlock e espera de trava são reconhecidos para tentar de novo", () => {
  assert.equal(isLockContentionError({ code: "ER_LOCK_DEADLOCK", errno: 1213 }), true);
  assert.equal(isLockContentionError({ code: "ER_LOCK_WAIT_TIMEOUT" }), true);
  assert.equal(isLockContentionError({ message: "falhou", cause: { errno: 1213 } }), true);
  assert.equal(isLockContentionError({ code: "ER_NO_SUCH_TABLE", errno: 1146 }), false);
  assert.equal(isLockContentionError(new Error("rede")), false);
  assert.equal(isLockContentionError(null), false);
});
