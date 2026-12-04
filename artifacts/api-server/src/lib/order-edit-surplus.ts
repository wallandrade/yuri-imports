import { customerUsersTable, db, ordersTable } from "@workspace/db";
import { eq, or, sql, type SQL } from "drizzle-orm";
import {
  digitsOnlyDocument,
  isUsableCustomerDocument,
  normalizeCustomerEmail,
} from "./claim-guest-orders-policy";
import { orderEditCreditIncrementSql, roundOrderMoney } from "./order-edit-surplus-policy";
import {
  executeClaimOnStore,
  executeOrderEditOnStore,
  type OrderEditLockedRow,
  type OrderEditStore,
  type OrderEditWalletWriteResult,
} from "./order-edit-surplus-write";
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

type UserLookup = Pick<typeof db, "select">;

export async function resolveCustomerUserIdForOrder(order: {
  userId?: string | null;
  clientEmail?: string | null;
  clientDocument?: string | null;
}, lookup: UserLookup = db): Promise<string | null> {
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

  const rows = await lookup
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

function mapLockedOrder(row: typeof ordersTable.$inferSelect): OrderEditLockedRow {
  return {
    id: row.id,
    userId: row.userId ?? null,
    status: row.status,
    total: roundOrderMoney(row.total),
    paidAmount: row.paidAmount == null ? null : roundOrderMoney(row.paidAmount),
    discountAmount: roundOrderMoney(row.discountAmount),
    storeCreditFromEdit: roundOrderMoney(row.storeCreditFromEdit),
    storeCreditWithheldFromEdit: roundOrderMoney(row.storeCreditWithheldFromEdit),
    editDiscountGranted: roundOrderMoney(row.editDiscountGranted),
    clientEmail: row.clientEmail,
    clientDocument: row.clientDocument,
    chargeBase: roundOrderMoney(row.subtotal) + roundOrderMoney(row.shippingCost) + roundOrderMoney(row.insuranceAmount),
  };
}

function drizzleOrderStore(tx: Parameters<Parameters<typeof db.transaction>[0]>[0]): OrderEditStore {
  return {
    async lock(orderId) {
      const [row] = await tx.select().from(ordersTable).where(eq(ordersTable.id, orderId)).for("update").limit(1);
      return row ? mapLockedOrder(row) : null;
    },
    async write(orderId, update) {
      const values: Record<string, unknown> = { ...update.values, updatedAt: new Date() };
      if (Math.abs(update.withholdDelta) > 0.001) {
        values.storeCreditWithheldFromEdit = sql.raw(
          orderEditCreditIncrementSql("store_credit_withheld_from_edit", update.withholdDelta),
        );
      }
      if (Math.abs(update.fromEditDelta) > 0.001) {
        values.storeCreditFromEdit = sql.raw(
          orderEditCreditIncrementSql("store_credit_from_edit", update.fromEditDelta),
        );
      }
      if (Math.abs(update.grantDelta) > 0.001) {
        values.editDiscountGranted = sql.raw(
          orderEditCreditIncrementSql("edit_discount_granted", update.grantDelta),
        );
      }
      if (update.userId) values.userId = update.userId;
      await tx.update(ordersTable).set(values).where(eq(ordersTable.id, orderId));
    },
    async savepoint(name) {
      if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error("Savepoint inválido.");
      await tx.execute(sql.raw(`SAVEPOINT ${name}`));
    },
    async rollbackSavepoint(name) {
      if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error("Savepoint inválido.");
      await tx.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${name}`));
    },
    async releaseSavepoint(name) {
      if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error("Savepoint inválido.");
      await tx.execute(sql.raw(`RELEASE SAVEPOINT ${name}`));
    },
  };
}

function toWalletResult(result: OrderEditWalletWriteResult): OrderEditWalletCreditResult {
  return {
    credited: result.credited,
    withheld: result.withheld,
    skipped: result.skipped,
    balance: result.balance,
    userId: result.userId,
  };
}

export async function creditOrderEditSurplus(order: {
  id: string;
  userId?: string | null;
  clientEmail?: string | null;
  clientDocument?: string | null;
  status?: string | null;
}): Promise<OrderEditWalletCreditResult> {
  const result = await db.transaction(async (tx) => executeClaimOnStore({
    orderId: order.id,
    store: drizzleOrderStore(tx),
    resolveUserId: (row) => resolveCustomerUserIdForOrder({
      userId: row.userId || order.userId,
      clientEmail: order.clientEmail ?? row.clientEmail,
      clientDocument: order.clientDocument ?? row.clientDocument,
    }, tx),
    credit: async ({ userId, amount, orderId, note }) => {
      const applied = await applyStoreCredit({
        userId,
        amount,
        type: "order_edit_surplus",
        orderId,
        note,
        accumulate: true,
        tx,
      });
      return { applied: applied.applied, balance: applied.balance };
    },
  }));
  if (!result.found) return { credited: 0, withheld: 0, skipped: "no_surplus", balance: null, userId: null };
  return toWalletResult(result);
}

export async function saveOrderEditAtomically(input: {
  orderId: string;
  where: SQL | undefined;
  patch: Partial<typeof ordersTable.$inferInsert>;
  chargeBase: number;
  nextDiscountAmount: number | null;
  skipWallet: boolean;
  clientEmail?: string | null;
  clientDocument?: string | null;
}): Promise<OrderEditWalletWriteResult> {
  return db.transaction(async (tx) => {
    if (!input.where) {
      return {
        found: false,
        previousTotal: 0,
        previousStatus: "",
        newStatus: "",
        credited: 0,
        withheld: 0,
        released: 0,
        skipped: null,
        balance: null,
        userId: null,
      };
    }
    const [locked] = await tx.select().from(ordersTable).where(input.where).for("update").limit(1);
    if (!locked) {
      return {
        found: false,
        previousTotal: 0,
        previousStatus: "",
        newStatus: "",
        credited: 0,
        withheld: 0,
        released: 0,
        skipped: null,
        balance: null,
        userId: null,
      };
    }
    const store = drizzleOrderStore(tx);
    const scoped: OrderEditStore = {
      ...store,
      lock: async () => mapLockedOrder(locked),
    };
    return executeOrderEditOnStore({
      orderId: input.orderId,
      store: scoped,
      patch: input.patch,
      chargeBase: input.chargeBase,
      nextDiscountAmount: input.nextDiscountAmount,
      skipWallet: input.skipWallet,
      clientEmail: input.clientEmail,
      clientDocument: input.clientDocument,
      resolveUserId: (row) => resolveCustomerUserIdForOrder(row, tx),
      credit: async ({ userId, amount, orderId, note }) => {
        const applied = await applyStoreCredit({
          userId,
          amount,
          type: "order_edit_surplus",
          orderId,
          note,
          accumulate: true,
          tx,
        });
        return { applied: applied.applied, balance: applied.balance };
      },
    });
  });
}
