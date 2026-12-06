import assert from "node:assert/strict";
import test from "node:test";

import { isOrderProductBlocked } from "./product-purchase";
import {
  applyInventoryDebitToHold,
  applyInventoryRestoreToHold,
  isPageStockReservationActive,
  markHoldUntilDebit,
  pageStockAllowsPurchase,
  pageStockPromoApplies,
  pageStockTotals,
  paymentAfterReservationExpiry,
  publicPageStockPayload,
  quantitiesToReserve,
  releaseDoesNotDebitInventory,
  reservationExpiresAt,
  unitPriceForOrderLine,
} from "./page-stock-logic";

const hour = 60 * 60 * 1000;
const created = new Date("2026-12-06T15:00:00.000Z");

test("reserva dura 1 hora e no instante do prazo deixa de contar", () => {
  const expiresAt = reservationExpiresAt(created);
  assert.equal(expiresAt.getTime() - created.getTime(), hour);
  const row = { quantity: 2, expiresAt, releasedAt: null };
  assert.equal(isPageStockReservationActive(row, new Date(expiresAt.getTime() - 1)), true);
  assert.equal(isPageStockReservationActive(row, expiresAt), false);
  assert.equal(isPageStockReservationActive(row, new Date(expiresAt.getTime() + 60_000)), false);
  assert.equal(isPageStockReservationActive({ ...row, releasedAt: created }, new Date(created.getTime() + 1000)), false);
});

test("disponível é estoque menos reservas ativas, nunca negativo", () => {
  const expiresAt = reservationExpiresAt(created);
  const now = new Date(created.getTime() + 10 * 60 * 1000);
  const live = pageStockTotals(5, [
    { quantity: 2, expiresAt, releasedAt: null },
    { quantity: 1, expiresAt, releasedAt: null },
  ], now);
  assert.deepEqual(live, { available: 2, reserved: 3 });

  const over = pageStockTotals(1, [{ quantity: 4, expiresAt, releasedAt: null }], now);
  assert.deepEqual(over, { available: 0, reserved: 4 });

  const after = pageStockTotals(5, [{ quantity: 3, expiresAt, releasedAt: null }], expiresAt);
  assert.deepEqual(after, { available: 5, reserved: 0 });
});

test("com a chave ligada e disponível 0 o preço volta ao regular e a compra segue", () => {
  const product = { price: "120.00", promoPrice: "90.00", showPageStock: true as const };
  assert.equal(pageStockAllowsPurchase(0), true);
  assert.equal(isOrderProductBlocked({ isActive: true, isSoldOut: true }), false);
  assert.equal(unitPriceForOrderLine(product, 2, 0), 120);
  assert.equal(pageStockPromoApplies(product, 0), false);
  assert.equal(unitPriceForOrderLine(product, 1, 3), 90);
  assert.equal(pageStockPromoApplies(product, 1), true);
});

test("reserva que vence devolve a promoção sem bloquear pagamento nem baixar estoque", () => {
  const expiresAt = reservationExpiresAt(created);
  const product = { price: "200", promoPrice: "150", showPageStock: true as const };
  const whileHeld = pageStockTotals(1, [{ quantity: 1, expiresAt, releasedAt: null }], new Date(created.getTime() + 1000));
  assert.equal(unitPriceForOrderLine(product, 1, whileHeld.available), 200);

  const freed = pageStockTotals(1, [{ quantity: 1, expiresAt, releasedAt: null }], new Date(expiresAt.getTime() + 1));
  assert.equal(freed.available, 1);
  assert.equal(unitPriceForOrderLine(product, 1, freed.available), 150);

  const expiredDecision = paymentAfterReservationExpiry({
    reservationExpired: true,
    webhookConfirmed: true,
    orderStatus: "awaiting_payment",
  });
  const freshDecision = paymentAfterReservationExpiry({
    reservationExpired: false,
    webhookConfirmed: true,
    orderStatus: "awaiting_payment",
  });
  assert.deepEqual(expiredDecision, freshDecision);
  assert.equal(expiredDecision.confirm, true);
  assert.equal(expiredDecision.cancelOrder, false);
  assert.equal(expiredDecision.blockPayment, false);
  assert.deepEqual(releaseDoesNotDebitInventory("paid_hold"), { debitInventory: false, reason: "paid_hold" });
  assert.equal(paymentAfterReservationExpiry({
    reservationExpired: true,
    webhookConfirmed: true,
    orderStatus: "paid",
  }).confirm, false);
});

test("pedido pago continua reservado depois de 1 hora até a baixa, sem descontar duas vezes", () => {
  const expiresAt = reservationExpiresAt(created);
  const afterHour = new Date(expiresAt.getTime() + 60_000);
  const unpaid = { quantity: 4, settledQuantity: 0, heldUntilDebit: false, expiresAt, releasedAt: null as Date | null, releaseReason: null as string | null };
  assert.equal(pageStockTotals(10, [unpaid], afterHour).available, 10);

  const paid = markHoldUntilDebit({ ...unpaid, releasedAt: afterHour, releaseReason: "expired" });
  assert.equal(paid.heldUntilDebit, true);
  assert.equal(paid.releasedAt, null);
  const beforeDebit = pageStockTotals(10, [paid], afterHour);
  assert.deepEqual(beforeDebit, { available: 6, reserved: 4 });

  const partial = applyInventoryDebitToHold(paid, 1, afterHour);
  const afterPartial = pageStockTotals(9, [partial], afterHour);
  assert.equal(afterPartial.reserved, 3);
  assert.equal(afterPartial.available, beforeDebit.available);

  const debited = applyInventoryDebitToHold(paid, 4, afterHour);
  assert.equal(debited.releaseReason, "debited");
  const afterDebit = pageStockTotals(6, [debited], afterHour);
  assert.deepEqual(afterDebit, { available: 6, reserved: 0 });
  assert.equal(afterDebit.available, beforeDebit.available);
  assert.deepEqual(releaseDoesNotDebitInventory("debited"), { debitInventory: false, reason: "debited" });

  const restored = applyInventoryRestoreToHold(debited, 4);
  assert.equal(pageStockTotals(10, [restored], afterHour).available, 6);

  const cancelled = { ...paid, releasedAt: afterHour, releaseReason: "cancelled", heldUntilDebit: false };
  assert.equal(pageStockTotals(10, [cancelled], afterHour).available, 10);

  const oldPaidOrders: typeof unpaid[] = [];
  assert.deepEqual(oldPaidOrders.map((row) => markHoldUntilDebit(row)), []);
});

test("chave desligada não reserva e não muda o preço", () => {
  const product = { price: "80", promoPrice: "50", showPageStock: false as const };
  assert.equal(unitPriceForOrderLine(product, 1, 0), 50);
  assert.equal(pageStockPromoApplies(product, 0), true);
  assert.deepEqual(quantitiesToReserve([
    { productId: "p1", quantity: 2, showPageStock: false },
    { productId: "p2", quantity: 1, showPageStock: true },
    { productId: "p2", quantity: 3, showPageStock: true },
  ]), [{ productId: "p2", quantity: 4 }]);
  assert.deepEqual(publicPageStockPayload(null), { showPageStock: false });
  const payload = publicPageStockPayload({ available: 2, reserved: 1 });
  assert.deepEqual(payload, { showPageStock: true, available: 2, reserved: 1 });
  assert.equal("orderId" in payload, false);
  assert.equal("clientName" in payload, false);
});
