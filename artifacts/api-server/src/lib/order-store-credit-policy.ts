import {
  amountStillToCollect,
  coverageInputFromOrderRow,
  creditAlreadyNettedFromTotal,
  grossOrderPrice,
  hasEditDifferenceMarker,
  roundOrderMoney,
  type OrderCoverageRow,
  type OrderCoverInput,
} from "./order-edit-surplus-policy";

const PAID_STATUSES = new Set(["paid", "completed"]);
const CANCELLED_STATUSES = new Set(["cancelled", "canceled", "cancelado"]);

export function isOrderOpenForStoreCredit(status: string | null | undefined): boolean {
  const value = String(status || "").trim().toLowerCase();
  if (!value) return false;
  if (PAID_STATUSES.has(value) || CANCELLED_STATUSES.has(value)) return false;
  return true;
}

export function remainingOrderPayable(input: OrderCoverInput): number {
  const status = String(input.status || "").trim().toLowerCase();
  if (CANCELLED_STATUSES.has(status)) return 0;
  const hasCoverage = roundOrderMoney(input.paidAmount) > 0
    || roundOrderMoney(input.storeCreditUsed) > 0
    || roundOrderMoney(input.storeCreditFromEdit) > 0
    || roundOrderMoney(input.storeCreditWithheldFromEdit) > 0;
  if (creditAlreadyNettedFromTotal(input) || hasCoverage) return amountStillToCollect(input);
  if (PAID_STATUSES.has(status)) return 0;
  if (!isOrderOpenForStoreCredit(status)) return 0;
  const total = roundOrderMoney(input.total);
  const paid = roundOrderMoney(input.paidAmount);
  const remaining = roundOrderMoney(Math.max(0, total - paid));
  return remaining > 0.01 ? remaining : 0;
}

export function storeCreditAmountToApply(remaining: number, availableBalance: number): number {
  const toApply = roundOrderMoney(Math.min(
    Math.max(0, roundOrderMoney(remaining)),
    Math.max(0, roundOrderMoney(availableBalance)),
  ));
  return toApply > 0.01 ? toApply : 0;
}

export function nextTotalsAfterStoreCreditApply(input: {
  remaining: number;
  availableBalance: number;
  currentTotal: number;
  currentStoreCreditUsed: number;
  affiliateCreditUsed?: number | null;
  currentPaymentMethod?: string | null;
  currentStatus: string;
  paidAmount?: number | null;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
  subtotal?: number | null;
  shippingCost?: number | null;
  insuranceAmount?: number | null;
  discountAmount?: number | null;
}): {
  toApply: number;
  nextTotal: number;
  nextPaidAmount: number;
  nextStoreCreditUsed: number;
  nextStatus: string;
  nextPaymentMethod: string;
  fullyCovered: boolean;
  remainingAfter: number;
} {
  const toApply = storeCreditAmountToApply(input.remaining, input.availableBalance);
  const currentTotal = roundOrderMoney(input.currentTotal);
  const paid = roundOrderMoney(input.paidAmount);
  const nextStoreCreditUsed = roundOrderMoney(roundOrderMoney(input.currentStoreCreditUsed) + toApply);
  const affiliate = roundOrderMoney(input.affiliateCreditUsed);
  const currentMethod = String(input.currentPaymentMethod || "pix").trim() || "pix";
  const currentStatus = String(input.currentStatus || "").trim().toLowerCase();
  const priceParts = {
    subtotal: input.subtotal,
    shippingCost: input.shippingCost,
    insuranceAmount: input.insuranceAmount,
    discountAmount: input.discountAmount,
  };
  const netted = creditAlreadyNettedFromTotal({
    status: input.currentStatus,
    paidAmount: input.paidAmount,
    storeCreditUsed: input.currentStoreCreditUsed,
    total: input.currentTotal,
    ...priceParts,
  });
  const payingDifference = !netted && (paid > 0 || roundOrderMoney(input.currentStoreCreditUsed) > 0);

  if (payingDifference) {
    const nextTotal = currentTotal;
    const nextPaidAmount = paid;
    const balanceAfter = amountStillToCollect({
      status: input.currentStatus,
      total: nextTotal,
      paidAmount: nextPaidAmount,
      storeCreditFromEdit: input.storeCreditFromEdit,
      storeCreditWithheldFromEdit: input.storeCreditWithheldFromEdit,
      storeCreditUsed: nextStoreCreditUsed,
      subtotal: input.subtotal,
      shippingCost: input.shippingCost,
      insuranceAmount: input.insuranceAmount,
      discountAmount: input.discountAmount,
    });
    const fullyCovered = toApply > 0 && balanceAfter <= 0;
    let nextStatus = input.currentStatus;
    if (fullyCovered && currentStatus !== "completed") nextStatus = "paid";
    return {
      toApply,
      nextTotal,
      nextPaidAmount,
      nextStoreCreditUsed,
      nextStatus,
      nextPaymentMethod: currentMethod,
      fullyCovered,
      remainingAfter: fullyCovered ? 0 : balanceAfter,
    };
  }

  const reducedTotal = roundOrderMoney(Math.max(0, currentTotal - toApply));
  const fullyCovered = toApply > 0 && reducedTotal <= 0.01;
  const grossBefore = grossOrderPrice({ total: currentTotal, ...priceParts });
  const nextTotal = fullyCovered ? (netted ? grossBefore : currentTotal) : reducedTotal;
  let nextPaymentMethod = currentMethod;
  if (fullyCovered) {
    nextPaymentMethod = affiliate > 0.01 ? "affiliate_credit" : "store_credit";
  }
  return {
    toApply,
    nextTotal,
    nextPaidAmount: paid,
    nextStoreCreditUsed,
    nextStatus: fullyCovered ? "paid" : input.currentStatus,
    nextPaymentMethod,
    fullyCovered,
    remainingAfter: fullyCovered ? 0 : nextTotal,
  };
}

/**
 * Um único resultado depois do débito.
 * Com o marcador, status, quitação e o que falta saem da cobertura do pedido.
 * Sem o marcador, fica o que nextTotals já calculava.
 */
export function storeCreditOutcomeAfterDebit(input: {
  before: OrderCoverageRow;
  next: {
    toApply: number;
    nextTotal: number;
    nextPaidAmount: number;
    nextStoreCreditUsed: number;
    nextStatus: string;
    nextPaymentMethod: string;
    fullyCovered: boolean;
    remainingAfter: number;
  };
}): {
  toApply: number;
  nextTotal: number;
  nextPaidAmount: number;
  nextStoreCreditUsed: number;
  nextStatus: string;
  nextPaymentMethod: string;
  fullyCovered: boolean;
  remainingAfter: number;
  clearMarker: boolean;
} {
  if (!hasEditDifferenceMarker(input.before.editDifferenceOpen)) {
    return {
      ...input.next,
      clearMarker: input.next.toApply > 0.01 && (input.next.fullyCovered || input.next.remainingAfter <= 0.01),
    };
  }
  const after = coverageInputFromOrderRow({
    ...input.before,
    editDifferenceOpen: true,
    storeCreditUsed: input.next.nextStoreCreditUsed,
    paidAmount: input.next.nextPaidAmount,
    total: input.next.nextTotal,
  });
  const remainingAfter = amountStillToCollect(after);
  const fullyCovered = input.next.toApply > 0.01 && remainingAfter <= 0.01;
  const current = String(input.before.status || "").trim().toLowerCase();
  const nextStatus = fullyCovered
    ? (current === "completed" ? "completed" : "paid")
    : (current === "completed" ? "completed" : "awaiting_payment");
  return {
    ...input.next,
    nextStatus,
    fullyCovered,
    remainingAfter,
    clearMarker: fullyCovered,
  };
}

/** Cada abate relê o que ainda falta. Duas chamadas não debitam a mesma diferença. */
export function applySerializedAbatements(input: {
  times: number;
  wallet: number;
  row: {
    status?: string | null;
    total?: number | null;
    paidAmount?: number | null;
    storeCreditFromEdit?: number | null;
    storeCreditWithheldFromEdit?: number | null;
    storeCreditUsed?: number | null;
    subtotal?: number | null;
    shippingCost?: number | null;
    insuranceAmount?: number | null;
    discountAmount?: number | null;
    editDifferenceOpen?: boolean | number | string | null;
    surplusPendingReturn?: number | string | null;
    shopeeReturnedAmount?: number | string | null;
    shopeeWalletCreditedAt?: Date | string | null;
    shopeeSurplusQueuedAt?: Date | string | null;
  };
}): { debited: number; storeCreditUsed: number; wallet: number } {
  let row = { ...input.row };
  let wallet = roundOrderMoney(input.wallet);
  let debited = 0;
  for (let i = 0; i < input.times; i += 1) {
    const remaining = remainingOrderPayable(row);
    const priced = nextTotalsAfterStoreCreditApply({
      remaining,
      availableBalance: wallet,
      currentTotal: roundOrderMoney(row.total),
      currentStoreCreditUsed: roundOrderMoney(row.storeCreditUsed),
      currentStatus: String(row.status || ""),
      paidAmount: row.paidAmount,
      storeCreditFromEdit: row.storeCreditFromEdit,
      storeCreditWithheldFromEdit: row.storeCreditWithheldFromEdit,
      subtotal: row.subtotal,
      shippingCost: row.shippingCost,
      insuranceAmount: row.insuranceAmount,
      discountAmount: row.discountAmount,
    });
    const next = storeCreditOutcomeAfterDebit({ before: row, next: priced });
    wallet = roundOrderMoney(wallet - next.toApply);
    debited = roundOrderMoney(debited + next.toApply);
    row = {
      ...row,
      total: next.nextTotal,
      storeCreditUsed: next.nextStoreCreditUsed,
      status: next.nextStatus,
      editDifferenceOpen: next.clearMarker ? false : row.editDifferenceOpen,
    };
  }
  return { debited, storeCreditUsed: roundOrderMoney(row.storeCreditUsed), wallet };
}
