import {
  isCancelledOrderStatus,
  orderEditWalletSkipReason,
  planClaimGuestOrderSurplus,
  planOrderEditMoney,
  roundOrderMoney,
  type OrderEditMoneyState,
} from "./order-edit-surplus-policy";

export type OrderEditLockedRow = OrderEditMoneyState & {
  id: string;
  userId: string | null;
  clientEmail?: string | null;
  clientDocument?: string | null;
  chargeBase?: number;
};

export type OrderEditWrite = {
  values: Record<string, unknown>;
  withholdDelta: number;
  fromEditDelta: number;
  grantDelta: number;
  userId?: string | null;
};

export interface OrderEditStore {
  lock(orderId: string): Promise<OrderEditLockedRow | null>;
  write(orderId: string, update: OrderEditWrite): Promise<void>;
  savepoint(name: string): Promise<void>;
  rollbackSavepoint(name: string): Promise<void>;
  releaseSavepoint(name: string): Promise<void>;
}

export type OrderEditWalletWriteResult = {
  found: boolean;
  previousTotal: number;
  previousStatus: string;
  newStatus: string;
  credited: number;
  withheld: number;
  released: number;
  skipped: string | null;
  balance: number | null;
  userId: string | null;
};

const WALLET_SAVEPOINT = "order_edit_wallet";

function emptyResult(): OrderEditWalletWriteResult {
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

export async function executeOrderEditOnStore(input: {
  orderId: string;
  store: OrderEditStore;
  patch: Record<string, unknown>;
  chargeBase: number;
  /** null = manter o desconto que está no pedido travado. */
  nextDiscountAmount: number | null;
  skipWallet: boolean;
  clientEmail?: string | null;
  clientDocument?: string | null;
  resolveUserId: (row: OrderEditLockedRow) => Promise<string | null>;
  credit: (args: { userId: string; amount: number; orderId: string; note: string }) => Promise<{ applied: number; balance: number }>;
}): Promise<OrderEditWalletWriteResult> {
  const row = await input.store.lock(input.orderId);
  if (!row) return emptyResult();
  if (isCancelledOrderStatus(row.status)) {
    return {
      found: true,
      previousTotal: roundOrderMoney(row.total),
      previousStatus: row.status,
      newStatus: row.status,
      credited: 0,
      withheld: 0,
      released: 0,
      skipped: "cancelled",
      balance: null,
      userId: row.userId,
    };
  }

  const nextDiscount = input.nextDiscountAmount == null
    ? roundOrderMoney(row.discountAmount)
    : roundOrderMoney(input.nextDiscountAmount);
  const plan = planOrderEditMoney(row, {
    chargeBase: input.chargeBase,
    nextDiscountAmount: nextDiscount,
    skipWallet: input.skipWallet,
  });

  const patch = { ...input.patch };
  delete patch.discountAmount;
  delete patch.total;
  delete patch.status;
  delete patch.paidAmount;
  delete patch.storeCreditWithheldFromEdit;
  delete patch.storeCreditFromEdit;
  delete patch.userId;

  const values: Record<string, unknown> = {
    ...patch,
    discountAmount: plan.nextDiscount.toFixed(2),
    total: plan.newTotal.toFixed(2),
    status: plan.newStatus,
  };
  if (plan.recordedPaid != null && row.paidAmount == null) {
    values.paidAmount = plan.recordedPaid.toFixed(2);
  }

  await input.store.write(input.orderId, {
    values,
    withholdDelta: plan.netWithheldDelta,
    fromEditDelta: 0,
    grantDelta: plan.grantDelta,
  });

  const base = {
    found: true,
    previousTotal: roundOrderMoney(row.total),
    previousStatus: row.status,
    newStatus: plan.newStatus,
    withheld: plan.withholdAdded,
    released: plan.releaseWithheld,
    balance: null as number | null,
    userId: row.userId,
  };

  if (plan.creditNow <= 0.01) {
    return {
      ...base,
      credited: 0,
      skipped: orderEditWalletSkipReason({
        discountPortion: plan.discountPortion,
        itemPortion: plan.itemPortion,
        surplus: plan.surplus,
        withholdAdded: plan.withholdAdded,
        skipWallet: input.skipWallet,
        credited: 0,
        creditFailed: false,
        noAccount: false,
        cancelled: plan.cancelled,
      }),
    };
  }

  const userId = await input.resolveUserId({
    ...row,
    clientEmail: input.clientEmail !== undefined ? input.clientEmail : row.clientEmail,
    clientDocument: input.clientDocument !== undefined ? input.clientDocument : row.clientDocument,
  });
  if (!userId) {
    return {
      ...base,
      credited: 0,
      userId: null,
      skipped: "no_account",
    };
  }

  await input.store.savepoint(WALLET_SAVEPOINT);
  try {
    const note = plan.discountPortion > 0
      ? `Sobra da edicao do pedido ${input.orderId} (reducao de itens)`
      : `Sobra da edicao do pedido ${input.orderId}`;
    const result = await input.credit({
      userId,
      amount: plan.creditNow,
      orderId: input.orderId,
      note,
    });
    const applied = roundOrderMoney(Math.abs(result.applied));
    if (applied > 0) {
      await input.store.write(input.orderId, {
        values: {},
        withholdDelta: 0,
        fromEditDelta: applied,
        grantDelta: 0,
        userId: row.userId ? null : userId,
      });
    }
    await input.store.releaseSavepoint(WALLET_SAVEPOINT);
    return {
      ...base,
      credited: applied,
      balance: result.balance,
      userId,
      skipped: applied > 0.01 ? null : "zero_applied",
    };
  } catch {
    await input.store.rollbackSavepoint(WALLET_SAVEPOINT);
    return {
      ...base,
      credited: 0,
      userId,
      skipped: "credit_error",
    };
  }
}

export async function executeClaimOnStore(input: {
  orderId: string;
  store: OrderEditStore;
  resolveUserId: (row: OrderEditLockedRow) => Promise<string | null>;
  credit: (args: { userId: string; amount: number; orderId: string; note: string }) => Promise<{ applied: number; balance: number }>;
}): Promise<OrderEditWalletWriteResult> {
  const row = await input.store.lock(input.orderId);
  if (!row) return emptyResult();
  const split = planClaimGuestOrderSurplus(row);
  const base = {
    found: true,
    previousTotal: roundOrderMoney(row.total),
    previousStatus: row.status,
    newStatus: row.status,
    withheld: 0,
    released: 0,
    balance: null as number | null,
    userId: row.userId,
  };
  if (split.withholdNow > 0.01) {
    await input.store.write(input.orderId, {
      values: {},
      withholdDelta: split.withholdNow,
      fromEditDelta: 0,
      grantDelta: 0,
    });
    base.withheld = split.withholdNow;
  }
  if (split.creditNow <= 0.01) {
    return {
      ...base,
      credited: 0,
      skipped: split.withholdNow > 0.01 ? "discount_withheld" : "no_surplus",
    };
  }
  const userId = await input.resolveUserId(row);
  if (!userId) {
    return { ...base, credited: 0, userId: null, skipped: "no_account" };
  }

  await input.store.savepoint(WALLET_SAVEPOINT);
  try {
    const result = await input.credit({
      userId,
      amount: split.creditNow,
      orderId: input.orderId,
      note: `Sobra da edicao do pedido ${input.orderId}`,
    });
    const applied = roundOrderMoney(Math.abs(result.applied));
    if (applied > 0) {
      await input.store.write(input.orderId, {
        values: {},
        withholdDelta: 0,
        fromEditDelta: applied,
        grantDelta: 0,
        userId: row.userId ? null : userId,
      });
    }
    await input.store.releaseSavepoint(WALLET_SAVEPOINT);
    return {
      ...base,
      credited: applied,
      balance: result.balance,
      userId,
      skipped: applied > 0.01 ? null : "zero_applied",
    };
  } catch {
    await input.store.rollbackSavepoint(WALLET_SAVEPOINT);
    return { ...base, credited: 0, userId, skipped: "credit_error" };
  }
}
