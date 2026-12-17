import assert from "node:assert/strict";
import test from "node:test";

import { isOrderProductBlocked } from "./product-purchase";
import {
  activeReservationOrderCount,
  applyInventoryDebitToHold,
  applyInventoryRestoreToHold,
  debitQuantitiesForReservations,
  resizeReservationToQuantity,
  customerIdentityKeys,
  customerMayReserve,
  isPageStockReservationActive,
  markHoldUntilDebit,
  cappedUnpaidReservation,
  isPlausibleEmail,
  isPlausiblePhone,
  mainOrderLineQuantity,
  orderLinePrices,
  pageStockConsumedAvailable,
  pageStockUndoMoveItem,
  pageStockRunningTake,
  restoreItemForReservation,
  pageStockFree,
  promoAvailable,
  pageStockAllowsPurchase,
  pageStockPromoApplies,
  pageStockTotals,
  showPageStockLineQuantity,
  unpaidHoldCeiling,
  paymentAfterReservationExpiry,
  publicPageStockPayload,
  quantitiesToReserve,
  releaseDoesNotDebitInventory,
  reservationExpiresAt,
  sentPriceMatchesLine,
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
  assert.deepEqual(live, { available: 3, reserved: 3 });

  const over = pageStockTotals(1, [{ quantity: 4, expiresAt, releasedAt: null }], now);
  assert.deepEqual(over, { available: 1, reserved: 4 });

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
  const whileHeld = pageStockTotals(1, [{ quantity: 1, heldUntilDebit: true, expiresAt, releasedAt: null }], new Date(created.getTime() + 1000));
  assert.equal(whileHeld.available, 0);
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

test("reserva só o disponível e o excedente sai no preço regular", () => {
  assert.equal(pageStockAllowsPurchase(0), true);
  const mixed = orderLinePrices({
    quantity: 100,
    available: 1,
    showPageStock: true,
    promoUnit: 80,
    regularUnit: 100,
    reserve: true,
  });
  assert.equal(mixed.reservedQuantity, 1);
  assert.deepEqual(mixed.slices, [
    { quantity: 1, unitPrice: 80 },
    { quantity: 99, unitPrice: 100 },
  ]);
  assert.equal(unitPriceForOrderLine({
    price: "100",
    promoPrice: "80",
    showPageStock: true,
  }, 100, 1), mixed.compareUnit);
  assert.equal(sentPriceMatchesLine(mixed.compareUnit, mixed.compareUnit, true), true);
  assert.equal(sentPriceMatchesLine(80, mixed.compareUnit, true), false);
});

test("segunda linha segue o disponível consumido mesmo quando a reserva é zero", () => {
  const product = { price: "100", promoPrice: "80", showPageStock: true as const };
  assert.equal(pageStockConsumedAvailable(product, 6, 10), 6);
  assert.equal(cappedUnpaidReservation({
    requested: 6,
    available: 10,
    free: 10,
    unpaidReserved: 0,
    reservedThisOrder: 0,
    reservedThisProduct: 0,
    identityOk: false,
    cpfActiveOrders: 3,
    ipActiveOrders: 3,
  }), 0);
  let left = 10;
  const first = unitPriceForOrderLine(product, 6, left);
  left -= pageStockConsumedAvailable(product, 6, left);
  const second = unitPriceForOrderLine(product, 6, left);
  assert.equal(first, 80);
  assert.equal(left, 4);
  assert.ok(second > 80 && second < 100);
});

test("edição não recoloca a fatia regular no preço promocional", () => {
  const product = { price: "100", promoPrice: "80", showPageStock: true as const };
  let left = 1;
  const promoSlice = unitPriceForOrderLine(product, 1, left);
  left -= pageStockConsumedAvailable(product, 1, left);
  const regularSlice = unitPriceForOrderLine(product, 99, left);
  assert.equal(promoSlice, 80);
  assert.equal(regularSlice, 100);
  assert.equal(unitPriceForOrderLine(product, 99, null), 80);
});

test("segunda linha sem promo não segura o disponível inteiro de novo", () => {
  const product = { price: "100", promoPrice: null, showPageStock: true as const };
  let left = 4;
  const first = pageStockRunningTake(product, 4, left);
  assert.equal(first, 4);
  left -= first;
  assert.equal(pageStockRunningTake(product, 4, left), 0);
  assert.equal(unitPriceForOrderLine({ ...product, promoPrice: "80" }, 4, left), 100);
});

test("reserva no id antigo do recadastro fecha junto com o id do catálogo", () => {
  const tirz = {
    productId: "catalog-tirz",
    quantity: 2,
    sourceProductId: "catalog-tirz",
    fallbackProductId: "old-tirz",
  };
  const onlyOld = debitQuantitiesForReservations([{ productId: "old-tirz" }], [tirz]);
  assert.equal(onlyOld.get("old-tirz"), 2);
  assert.equal(onlyOld.get("catalog-tirz"), undefined);

  const both = debitQuantitiesForReservations(
    [{ productId: "old-tirz" }, { productId: "catalog-tirz" }],
    [tirz],
  );
  assert.equal(both.get("old-tirz"), 2);
  assert.equal(both.get("catalog-tirz"), 2);

  const other = debitQuantitiesForReservations(
    [{ productId: "old-tirz" }, { productId: "outro" }],
    [tirz],
  );
  assert.equal(other.get("outro"), undefined);

  const restored = restoreItemForReservation(tirz, [
    { productId: "old-tirz", settledQuantity: 2, releaseReason: "debited" },
  ], ["old-tirz"]);
  assert.equal(restored.fallbackProductId, "old-tirz");
  assert.equal(restored.sourceProductId, "catalog-tirz");
});

test("desfazer a baixa do recadastro reabre a reserva no id antigo", () => {
  const expiresAt = reservationExpiresAt(created);
  const now = new Date(created.getTime() + 1000);
  const open = {
    productId: "old-tirz",
    quantity: 2,
    settledQuantity: 0,
    heldUntilDebit: true,
    expiresAt,
    releasedAt: null as Date | null,
    releaseReason: null as string | null,
  };
  const debitItem = {
    productId: "catalog-tirz",
    quantity: 2,
    sourceProductId: "catalog-tirz",
    fallbackProductId: "old-tirz",
  };
  const debitQty = debitQuantitiesForReservations([open], [debitItem]);
  const closed = applyInventoryDebitToHold(open, debitQty.get("old-tirz") ?? 0, now);
  assert.equal(closed.settledQuantity, 2);
  assert.equal(closed.releaseReason, "debited");

  const movementOnly = debitQuantitiesForReservations(
    [closed],
    [{ productId: "catalog-tirz", quantity: 2 }],
  );
  assert.equal(movementOnly.get("old-tirz"), undefined);

  const undoItem = pageStockUndoMoveItem({
    movementProductId: "catalog-tirz",
    quantity: 2,
    lines: [{ productId: "catalog-tirz", fallbackProductId: "old-tirz" }],
  });
  assert.equal(undoItem.productId, "catalog-tirz");
  assert.equal(undoItem.sourceProductId, "catalog-tirz");
  assert.equal(undoItem.fallbackProductId, "old-tirz");
  const undoQty = debitQuantitiesForReservations([closed], [undoItem]);
  const reopened = applyInventoryRestoreToHold(closed, undoQty.get("old-tirz") ?? 0);
  assert.equal(reopened.settledQuantity, 0);
  assert.equal(reopened.releaseReason, null);
  assert.equal(reopened.heldUntilDebit, true);
  assert.equal(isPageStockReservationActive(reopened, new Date(expiresAt.getTime() + 1000)), true);
});

test("desfazer baixa no id órfão devolve a única reserva liquidada", () => {
  const rows = [{ productId: "catalog-1", settledQuantity: 2, releaseReason: "debited" }];
  const item = restoreItemForReservation(
    { productId: "orphan-9", quantity: 2, sourceProductId: undefined as string | undefined },
    rows,
    ["catalog-1"],
  );
  assert.equal(item.sourceProductId, "catalog-1");
  const otherLine = restoreItemForReservation(
    { productId: "catalog-2", quantity: 1, sourceProductId: undefined as string | undefined },
    rows,
    ["catalog-1", "catalog-2"],
  );
  assert.equal(otherLine.sourceProductId, undefined);
  const ambiguous = restoreItemForReservation(
    { productId: "orphan-9", quantity: 2, sourceProductId: undefined as string | undefined },
    [
      { productId: "catalog-1", settledQuantity: 2, releaseReason: "debited" },
      { productId: "catalog-2", settledQuantity: 1, releaseReason: "debited" },
    ],
    ["catalog-1", "catalog-2"],
  );
  assert.equal(ambiguous.sourceProductId, undefined);
  const assigned = debitQuantitiesForReservations(
    [{ productId: "catalog-1" }],
    [item],
  );
  assert.equal(assigned.get("catalog-1"), 2);
});

test("o teto de um produto não come a reserva do seguinte", () => {
  const first = cappedUnpaidReservation({
    requested: 10,
    available: 8,
    free: 8,
    unpaidReserved: 0,
    reservedThisOrder: 0,
    reservedThisProduct: 0,
    identityOk: true,
    cpfActiveOrders: 0,
    ipActiveOrders: 0,
  });
  assert.equal(first, 4);
  const second = cappedUnpaidReservation({
    requested: 10,
    available: 10,
    free: 10,
    unpaidReserved: 0,
    reservedThisOrder: first,
    reservedThisProduct: 0,
    identityOk: true,
    cpfActiveOrders: 0,
    ipActiveOrders: 0,
  });
  assert.equal(second, 1);
});

test("livre 1 não reserva não pago e a promo continua", () => {
  const product = { price: "100", promoPrice: "80", showPageStock: true as const, promoEndsAt: null };
  assert.equal(pageStockFree(1, 0), 1);
  assert.equal(unpaidHoldCeiling(1), 0);
  assert.equal(promoAvailable(1, 0), 1);
  assert.equal(cappedUnpaidReservation({
    requested: 50,
    available: promoAvailable(1, 0),
    free: 1,
    unpaidReserved: 0,
    reservedThisOrder: 0,
    reservedThisProduct: 0,
    identityOk: true,
    cpfActiveOrders: 0,
    ipActiveOrders: 0,
  }), 0);
  assert.equal(pageStockPromoApplies(product, promoAvailable(1, 0)), true);
  assert.equal(unitPriceForOrderLine(product, 1, promoAvailable(1, 0)), 80);
});

test("físico 10 com 5 pagos sem baixa deixa a promo para o comprador real", () => {
  const product = { price: "100", promoPrice: "80", showPageStock: true as const, promoEndsAt: null };
  const expiresAt = reservationExpiresAt(created);
  const now = new Date(created.getTime() + 1000);
  const paid = { quantity: 5, heldUntilDebit: true, expiresAt, releasedAt: null };
  const totals = pageStockTotals(10, [paid], now);
  assert.equal(pageStockFree(10, 5), 5);
  assert.equal(unpaidHoldCeiling(5), 2);
  assert.equal(totals.available, 5);
  let unpaid = 0;
  const taken: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const available = promoAvailable(pageStockFree(10, 5), unpaid);
    const qty = cappedUnpaidReservation({
      requested: 50,
      available,
      free: pageStockFree(10, 5),
      unpaidReserved: unpaid,
      reservedThisOrder: 0,
    reservedThisProduct: 0,
      identityOk: true,
      cpfActiveOrders: 0,
      ipActiveOrders: 0,
    });
    taken.push(qty);
    unpaid += qty;
  }
  assert.deepEqual(taken, [2, 0, 0, 0]);
  const left = promoAvailable(pageStockFree(10, 5), unpaid);
  assert.equal(left, 3);
  assert.equal(pageStockPromoApplies(product, left), true);
  assert.equal(unitPriceForOrderLine(product, 1, left), 80);
});

test("chave desligada usa a quantidade da main, e 200 com a chave ligada passa", () => {
  // Oracle da main em POST /api/orders: Number(item.quantity) || 0, e <= 0 sai da linha.
  const samples = [200, 1.5, 10000, 1000000, 0, "abc", "200"];
  for (const sample of samples) {
    const mainQty = Number(sample) || 0;
    const mainResult = mainQty <= 0 ? null : mainQty;
    assert.equal(mainOrderLineQuantity(sample), mainResult);
  }
  assert.equal(mainOrderLineQuantity(10000), 10000);
  assert.equal(showPageStockLineQuantity(200).ok, true);
  assert.equal(showPageStockLineQuantity(10000).ok, false);
  assert.equal(showPageStockLineQuantity(1.5).ok, false);
});

test("cinco CPFs diferentes no mesmo IP: só os três primeiros reservam", () => {
  let ipOrders = 0;
  const reserved: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const qty = cappedUnpaidReservation({
      requested: 2,
      available: 10,
      free: 10,
      unpaidReserved: 0,
      reservedThisOrder: 0,
    reservedThisProduct: 0,
      identityOk: true,
      cpfActiveOrders: 0,
      ipActiveOrders: ipOrders,
    });
    reserved.push(qty);
    if (qty > 0) ipOrders += 1;
  }
  assert.deepEqual(reserved, [2, 2, 2, 0, 0]);
  assert.equal(unpaidHoldCeiling(10), 5);
  assert.equal(cappedUnpaidReservation({
    requested: 50,
    available: 10,
    free: 10,
    unpaidReserved: 0,
    reservedThisOrder: 0,
    reservedThisProduct: 0,
    identityOk: true,
    cpfActiveOrders: 0,
    ipActiveOrders: 0,
  }), 5);
  assert.equal(cappedUnpaidReservation({
    requested: 50,
    available: 10,
    free: 10,
    unpaidReserved: 0,
    reservedThisOrder: 0,
    reservedThisProduct: 0,
    identityOk: false,
    cpfActiveOrders: 0,
    ipActiveOrders: 0,
  }), 0);
  assert.equal(isPlausiblePhone("11988887777"), true);
  assert.equal(isPlausibleEmail("a@loja.test"), true);
  assert.equal(isPlausibleEmail("sem-arroba"), false);
});

test("acima de 3 reservas do mesmo cliente o pedido segue sem reserva", () => {
  const keys = customerIdentityKeys({ document: "123.456.789-00", phone: "(11) 98888-7777", email: "A@Loja.test" });
  const rows = [1, 2, 3].map((n) => ({ orderId: `o${n}`, keys }));
  assert.equal(activeReservationOrderCount(rows, keys), 3);
  assert.equal(customerMayReserve(3), false);
  assert.equal(customerMayReserve(2), true);
  assert.equal(customerIdentityKeys({ document: "", phone: "", email: "" }).length, 0);
  assert.equal(activeReservationOrderCount(rows, customerIdentityKeys({ email: "outro@loja.test" })), 0);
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

test("desfazer baixa não vira reserva sem prazo e id órfão não solta outra linha", () => {
  const expiresAt = reservationExpiresAt(created);
  const now = new Date(created.getTime() + 1000);
  const unpaid = applyInventoryDebitToHold({
    quantity: 2,
    settledQuantity: 0,
    heldUntilDebit: false,
    expiresAt,
    releasedAt: null,
    releaseReason: null,
  }, 2, now);
  const restoredUnpaid = applyInventoryRestoreToHold(unpaid, 2);
  assert.equal(restoredUnpaid.heldUntilDebit, false);
  assert.equal(isPageStockReservationActive(restoredUnpaid, new Date(expiresAt.getTime() + 1000)), false);

  const cancelled = applyInventoryRestoreToHold({
    quantity: 2,
    settledQuantity: 2,
    heldUntilDebit: false,
    expiresAt,
    releasedAt: now,
    releaseReason: "cancelled",
  }, 2);
  assert.equal(cancelled.heldUntilDebit, false);
  assert.equal(cancelled.releasedAt, now);

  const assigned = debitQuantitiesForReservations(
    [{ productId: "catalog-1" }],
    [{ productId: "orphan-9", quantity: 2 }],
  );
  assert.equal(assigned.get("catalog-1"), undefined);
  const sameProduct = debitQuantitiesForReservations(
    [{ productId: "catalog-1" }],
    [{ productId: "orphan-9", quantity: 2, sourceProductId: "catalog-1" }],
  );
  assert.equal(sameProduct.get("catalog-1"), 2);
  const otherProduct = debitQuantitiesForReservations(
    [{ productId: "catalog-1" }, { productId: "catalog-2" }],
    [{ productId: "orphan-9", quantity: 2, sourceProductId: "catalog-2" }],
  );
  assert.equal(otherProduct.get("catalog-1"), undefined);
  assert.equal(otherProduct.get("catalog-2"), 2);

  const shrunk = resizeReservationToQuantity({
    quantity: 4,
    settledQuantity: 0,
    heldUntilDebit: true,
    expiresAt,
    releasedAt: null,
    releaseReason: null,
  }, 1, now);
  assert.equal(shrunk.quantity, 1);
  assert.equal(pageStockTotals(10, [shrunk], now).reserved, 1);
});
