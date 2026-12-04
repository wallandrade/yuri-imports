import { customerUsersTable, db, ordersTable } from "@workspace/db";
import { eq, or, sql } from "drizzle-orm";
import {
  digitsOnlyDocument,
  isUsableCustomerDocument,
  normalizeCustomerEmail,
} from "./claim-guest-orders-policy";
import { computeOrderEditSurplus, roundOrderMoney, splitOrderEditSurplus } from "./order-edit-surplus-policy";
import { applyStoreCredit } from "./store-credits";

export type OrderEditWalletCreditResult = {
  credited: number;
  withheld: number;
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
  /** Subtotal + frete + seguro depois da edição. Sem isso, não há desconto novo para reter. */
  chargeBase?: string | number | null;
  previousDiscountAmount?: string | number | null;
  nextDiscountAmount?: string | number | null;
  skipWallet?: boolean;
  status?: string | null;
}): Promise<OrderEditWalletCreditResult> {
  const knownUserId = String(order.userId || "").trim() || null;
  const status = String(order.status || "").trim().toLowerCase();
  if (status === "cancelled" || status === "canceled" || status === "cancelado") {
    return { credited: 0, withheld: 0, skipped: "cancelled", balance: null, userId: null };
  }

  const surplus = computeOrderEditSurplus({
    newTotal: roundOrderMoney(order.total),
    paidAmount: roundOrderMoney(order.paidAmount),
    storeCreditFromEdit: roundOrderMoney(order.storeCreditFromEdit),
    storeCreditWithheldFromEdit: roundOrderMoney(order.storeCreditWithheldFromEdit),
  });
  const split = splitOrderEditSurplus({
    surplus,
    chargeBase: order.chargeBase == null ? null : roundOrderMoney(order.chargeBase),
    previousDiscountAmount: order.previousDiscountAmount == null ? order.previousDiscountAmount : roundOrderMoney(order.previousDiscountAmount),
    nextDiscountAmount: order.nextDiscountAmount == null ? order.nextDiscountAmount : roundOrderMoney(order.nextDiscountAmount),
    skipWallet: order.skipWallet === true,
    hasCustomerAccount: true,
  });
  if (split.surplus <= 0) {
    return { credited: 0, withheld: 0, skipped: "no_surplus", balance: null, userId: knownUserId };
  }

  if (split.withholdNow > 0) {
    const nextWithheld = roundOrderMoney(roundOrderMoney(order.storeCreditWithheldFromEdit) + split.withholdNow);
    await db.update(ordersTable).set({
      storeCreditWithheldFromEdit: nextWithheld.toFixed(2),
      updatedAt: new Date(),
    }).where(eq(ordersTable.id, order.id));
  }

  if (split.creditNow <= 0) {
    return {
      credited: 0,
      withheld: split.withholdNow,
      skipped: split.withholdNow > 0 ? "admin_skipped" : "no_surplus",
      balance: null,
      userId: knownUserId,
    };
  }

  const userId = await resolveCustomerUserIdForOrder(order);
  if (!userId) {
    return { credited: 0, withheld: split.withholdNow, skipped: "no_account", balance: null, userId: null };
  }

  let result: Awaited<ReturnType<typeof applyStoreCredit>>;
  try {
    result = await applyStoreCredit({
      userId,
      amount: split.creditNow,
      type: "order_edit_surplus",
      orderId: order.id,
      note: split.discountPortion > 0
        ? `Sobra da edicao do pedido ${order.id} (reducao de itens)`
        : `Sobra da edicao do pedido ${order.id}`,
      accumulate: true,
    });
  } catch {
    console.warn("[order-edit-surplus] wallet credit failed", order.id);
    return {
      credited: 0,
      withheld: split.withholdNow,
      skipped: "credit_error",
      balance: null,
      userId,
    };
  }

  const nextFromEdit = roundOrderMoney(roundOrderMoney(order.storeCreditFromEdit) + Math.abs(result.applied));
  const orderPatch: Partial<typeof ordersTable.$inferInsert> = {
    storeCreditFromEdit: nextFromEdit.toFixed(2),
    updatedAt: new Date(),
  };
  if (!order.userId) orderPatch.userId = userId;

  await db.update(ordersTable).set(orderPatch).where(eq(ordersTable.id, order.id));

  return {
    credited: Math.abs(result.applied),
    withheld: split.withholdNow,
    skipped: result.applied === 0 ? "zero_applied" : null,
    balance: result.balance,
    userId,
  };
}
