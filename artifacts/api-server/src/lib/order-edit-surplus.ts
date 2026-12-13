import { customerUsersTable, db, ordersTable } from "@workspace/db";
import { eq, or, sql } from "drizzle-orm";
import {
  digitsOnlyDocument,
  isUsableCustomerDocument,
  normalizeCustomerEmail,
} from "./claim-guest-orders-policy";
import {
  planOrderEditSurplusDisposition,
  roundOrderMoney,
  surplusOrderPatch,
  type OrderEditSurplusDisposition,
} from "./order-edit-surplus-policy";
import { applyStoreCredit, type StoreCreditTx } from "./store-credits";

export type OrderEditWalletCreditResult = {
  credited: number;
  skipped: string | null;
  balance: number | null;
  userId: string | null;
};

function documentDigitsSql(column: typeof customerUsersTable.document) {
  return sql<string>`REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(${column}, ''), '.', ''), '-', ''), '/', ''), ' ', ''), '\t', '')`;
}

export async function resolveCustomerUserIdForOrder(order: {
  userId?: string | null;
  clientEmail?: string | null;
  clientDocument?: string | null;
}, tx?: StoreCreditTx): Promise<string | null> {
  const existing = String(order.userId || "").trim();
  if (existing) return existing;

  const email = normalizeCustomerEmail(order.clientEmail);
  const document = isUsableCustomerDocument(order.clientDocument)
    ? digitsOnlyDocument(order.clientDocument)
    : "";

  const matchers = [];
  if (email) matchers.push(eq(customerUsersTable.email, email));
  if (document) matchers.push(sql`${documentDigitsSql(customerUsersTable.document)} = ${document}`);
  if (matchers.length === 0) return null;

  const reader = tx ?? db;
  const rows = await reader
    .select({ id: customerUsersTable.id, email: customerUsersTable.email })
    .from(customerUsersTable)
    .where(or(...matchers))
    .limit(5);

  if (rows.length === 0) return null;
  if (email) {
    const byEmail = rows.find((row: { id: string; email: string | null }) => normalizeCustomerEmail(row.email) === email);
    if (byEmail) return byEmail.id;
  }
  return rows[0]?.id ?? null;
}

export async function creditOrderEditSurplus(order: {
  id: string;
  userId?: string | null;
  clientEmail?: string | null;
  clientDocument?: string | null;
  total?: string | number | null;
  paidAmount?: string | number | null;
  storeCreditFromEdit?: string | number | null;
  storeCreditWithheldFromEdit?: string | number | null;
  storeCreditUsed?: string | number | null;
  subtotal?: string | number | null;
  shippingCost?: string | number | null;
  insuranceAmount?: string | number | null;
  discountAmount?: string | number | null;
  skipWallet?: boolean;
  status?: string | null;
  /** Plano já fechado na edição travada. Sem ele, a cobertura usa o pedido gravado (claim). */
  plan?: OrderEditSurplusDisposition;
  tx?: StoreCreditTx;
}): Promise<OrderEditWalletCreditResult> {
  const status = String(order.status || "").trim().toLowerCase();
  if (status === "cancelled" || status === "canceled" || status === "cancelado") {
    return { credited: 0, skipped: "cancelled", balance: null, userId: null };
  }

  const currentUsed = roundOrderMoney(order.storeCreditUsed);
  const plan = order.plan ?? planOrderEditSurplusDisposition({
    newTotal: roundOrderMoney(order.total),
    paidAmount: order.paidAmount,
    storeCreditUsed: order.storeCreditUsed,
    storeCreditFromEdit: order.storeCreditFromEdit,
    storeCreditWithheldFromEdit: order.storeCreditWithheldFromEdit,
    subtotal: order.subtotal,
    shippingCost: order.shippingCost,
    insuranceAmount: order.insuranceAmount,
    discountAmount: order.discountAmount,
    status: order.status,
    total: order.total,
    legacyCoveredTotal: order.total,
    skipWallet: order.skipWallet === true,
  });
  const patchPreview = surplusOrderPatch({
    plan,
    credited: plan.walletCredit,
    storeCreditFromEdit: roundOrderMoney(order.storeCreditFromEdit),
    storeCreditWithheldFromEdit: roundOrderMoney(order.storeCreditWithheldFromEdit),
    storeCreditUsed: currentUsed,
    skipWallet: order.skipWallet === true,
  });
  if (plan.walletCredit <= 0 && patchPreview.storeCreditWithheldFromEdit == null && patchPreview.storeCreditUsed == null) {
    return { credited: 0, skipped: "no_surplus", balance: null, userId: String(order.userId || "").trim() || null };
  }

  const userId = plan.walletCredit > 0.01
    ? await resolveCustomerUserIdForOrder(order, order.tx)
    : String(order.userId || "").trim() || null;
  if (plan.walletCredit > 0.01 && !userId) {
    return { credited: 0, skipped: "no_account", balance: null, userId: null };
  }

  let credited = 0;
  let balance: number | null = null;
  if (plan.walletCredit > 0.01 && userId) {
    const result = await applyStoreCredit({
      userId,
      amount: plan.walletCredit,
      type: "order_edit_surplus",
      orderId: order.id,
      note: `Sobra da edicao do pedido ${order.id}`,
      accumulate: true,
    }, order.tx);
    credited = Math.abs(result.applied);
    balance = result.balance;
  }

  const appliedPatch = surplusOrderPatch({
    plan,
    credited,
    storeCreditFromEdit: roundOrderMoney(order.storeCreditFromEdit),
    storeCreditWithheldFromEdit: roundOrderMoney(order.storeCreditWithheldFromEdit),
    storeCreditUsed: currentUsed,
    skipWallet: order.skipWallet === true,
  });
  const orderPatch: Partial<typeof ordersTable.$inferInsert> = { updatedAt: new Date() };
  if (appliedPatch.storeCreditUsed != null) orderPatch.storeCreditUsed = appliedPatch.storeCreditUsed.toFixed(2);
  if (appliedPatch.storeCreditWithheldFromEdit != null) {
    orderPatch.storeCreditWithheldFromEdit = appliedPatch.storeCreditWithheldFromEdit.toFixed(2);
  }
  if (appliedPatch.storeCreditFromEdit != null) orderPatch.storeCreditFromEdit = appliedPatch.storeCreditFromEdit.toFixed(2);
  if (!order.userId && userId) orderPatch.userId = userId;
  if (Object.keys(orderPatch).length > 1) {
    const writer = order.tx ?? db;
    await writer.update(ordersTable).set(orderPatch).where(eq(ordersTable.id, order.id));
  }

  if (order.skipWallet) {
    return { credited: 0, skipped: "admin_skipped", balance: null, userId };
  }
  return {
    credited,
    skipped: credited === 0 ? "zero_applied" : null,
    balance,
    userId,
  };
}
