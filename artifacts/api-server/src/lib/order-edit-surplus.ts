import { customerUsersTable, db, ordersTable } from "@workspace/db";
import { eq, or, sql } from "drizzle-orm";
import {
  digitsOnlyDocument,
  isUsableCustomerDocument,
  normalizeCustomerEmail,
} from "./claim-guest-orders-policy";
import { orderEditCoverageAdjustment, roundOrderMoney } from "./order-edit-surplus-policy";
import { applyStoreCredit } from "./store-credits";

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
}): Promise<string | null> {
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

  const rows = await db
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
  skipWallet?: boolean;
  status?: string | null;
}): Promise<OrderEditWalletCreditResult> {
  const status = String(order.status || "").trim().toLowerCase();
  if (status === "cancelled" || status === "canceled" || status === "cancelado") {
    return { credited: 0, skipped: "cancelled", balance: null, userId: null };
  }

  const adjustment = orderEditCoverageAdjustment({
    newTotal: roundOrderMoney(order.total),
    paidAmount: roundOrderMoney(order.paidAmount),
    storeCreditUsed: roundOrderMoney(order.storeCreditUsed),
    storeCreditFromEdit: roundOrderMoney(order.storeCreditFromEdit),
    storeCreditWithheldFromEdit: roundOrderMoney(order.storeCreditWithheldFromEdit),
  });
  if (adjustment.creditReturned <= 0 && adjustment.paidSurplus <= 0) {
    return { credited: 0, skipped: "no_surplus", balance: null, userId: String(order.userId || "").trim() || null };
  }

  const userId = await resolveCustomerUserIdForOrder(order);
  const walletAmount = roundOrderMoney(
    adjustment.creditReturned + (order.skipWallet ? 0 : adjustment.paidSurplus),
  );
  if (walletAmount > 0.01 && !userId) {
    return { credited: 0, skipped: "no_account", balance: null, userId: null };
  }

  let credited = 0;
  let balance: number | null = null;
  if (walletAmount > 0.01 && userId) {
    const result = await applyStoreCredit({
      userId,
      amount: walletAmount,
      type: "order_edit_surplus",
      orderId: order.id,
      note: `Sobra da edicao do pedido ${order.id}`,
      accumulate: true,
    });
    credited = Math.abs(result.applied);
    balance = result.balance;
  }

  const orderPatch: Partial<typeof ordersTable.$inferInsert> = { updatedAt: new Date() };
  if (adjustment.creditReturned > 0.01 && userId) {
    orderPatch.storeCreditUsed = adjustment.nextStoreCreditUsed.toFixed(2);
  }
  if (adjustment.paidSurplus > 0.01) {
    if (order.skipWallet) {
      orderPatch.storeCreditWithheldFromEdit = roundOrderMoney(
        roundOrderMoney(order.storeCreditWithheldFromEdit) + adjustment.paidSurplus,
      ).toFixed(2);
    } else if (credited > 0) {
      const paidPart = roundOrderMoney(Math.max(0, credited - adjustment.creditReturned));
      orderPatch.storeCreditFromEdit = roundOrderMoney(
        roundOrderMoney(order.storeCreditFromEdit) + paidPart,
      ).toFixed(2);
    }
  }
  if (!order.userId && userId) orderPatch.userId = userId;
  if (Object.keys(orderPatch).length > 1) {
    await db.update(ordersTable).set(orderPatch).where(eq(ordersTable.id, order.id));
  }

  if (order.skipWallet && adjustment.creditReturned <= 0) {
    return { credited: 0, skipped: "admin_skipped", balance: null, userId: userId };
  }
  if (!userId && walletAmount <= 0) {
    return { credited: 0, skipped: "admin_skipped", balance: null, userId: null };
  }
  return {
    credited,
    skipped: credited === 0 && adjustment.paidSurplus > 0 && order.skipWallet ? "admin_skipped" : credited === 0 ? "zero_applied" : null,
    balance,
    userId,
  };
}
