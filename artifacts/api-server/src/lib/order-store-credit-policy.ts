import { openEditBalance, roundOrderMoney } from "./order-edit-surplus-policy";

const PAID_STATUSES = new Set(["paid", "completed"]);
const CANCELLED_STATUSES = new Set(["cancelled", "canceled", "cancelado"]);

export function isOrderOpenForStoreCredit(status: string | null | undefined): boolean {
  const value = String(status || "").trim().toLowerCase();
  if (!value) return false;
  if (PAID_STATUSES.has(value) || CANCELLED_STATUSES.has(value)) return false;
  return true;
}

export function remainingOrderPayable(input: {
  status?: string | null;
  total?: number | null;
  paidAmount?: number | null;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
}): number {
  const status = String(input.status || "").trim().toLowerCase();
  if (CANCELLED_STATUSES.has(status)) return 0;
  const due = openEditBalance(input);
  if (PAID_STATUSES.has(status)) return due;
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
}): {
  toApply: number;
  nextTotal: number;
  nextStoreCreditUsed: number;
  nextStatus: string;
  nextPaymentMethod: string;
  fullyCovered: boolean;
} {
  const toApply = storeCreditAmountToApply(input.remaining, input.availableBalance);
  const reducedTotal = roundOrderMoney(Math.max(0, roundOrderMoney(input.currentTotal) - toApply));
  const nextStoreCreditUsed = roundOrderMoney(roundOrderMoney(input.currentStoreCreditUsed) + toApply);
  const fullyCovered = toApply > 0 && reducedTotal <= 0.01;
  const nextTotal = fullyCovered ? roundOrderMoney(input.currentTotal) : reducedTotal;
  const affiliate = roundOrderMoney(input.affiliateCreditUsed);
  const currentMethod = String(input.currentPaymentMethod || "pix").trim() || "pix";
  let nextPaymentMethod = currentMethod;
  if (fullyCovered) {
    nextPaymentMethod = affiliate > 0.01 ? "affiliate_credit" : "store_credit";
  }
  const currentStatus = String(input.currentStatus || "").trim().toLowerCase();
  const balanceAfter = openEditBalance({ total: nextTotal, paidAmount: input.paidAmount });
  let nextStatus = input.currentStatus;
  if (fullyCovered) nextStatus = "paid";
  else if (roundOrderMoney(input.paidAmount) > 0 && balanceAfter <= 0 && currentStatus === "awaiting_payment") {
    nextStatus = "paid";
  }
  return {
    toApply,
    nextTotal,
    nextStoreCreditUsed,
    nextStatus,
    nextPaymentMethod,
    fullyCovered,
  };
}
