// Cópia testada do restante a cobrar. O front não importa o api-server.
import {
  amountStillToCollect,
  creditAlreadyNettedFromTotal,
  roundOrderMoney,
} from "./order-money";

const PAID_STATUSES = new Set(["paid", "completed"]);
const CANCELLED_STATUSES = new Set(["cancelled", "canceled", "cancelado"]);

export function remainingOrderPayable(input: {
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
}): number {
  const status = String(input.status || "").trim().toLowerCase();
  if (CANCELLED_STATUSES.has(status)) return 0;
  const hasCoverage = roundOrderMoney(input.paidAmount) > 0
    || roundOrderMoney(input.storeCreditUsed) > 0
    || roundOrderMoney(input.storeCreditFromEdit) > 0
    || roundOrderMoney(input.storeCreditWithheldFromEdit) > 0;
  if (creditAlreadyNettedFromTotal(input) || hasCoverage) return amountStillToCollect(input);
  if (PAID_STATUSES.has(status)) return 0;
  const total = roundOrderMoney(input.total);
  const paid = roundOrderMoney(input.paidAmount);
  const remaining = roundOrderMoney(Math.max(0, total - paid));
  return remaining > 0.01 ? remaining : 0;
}
