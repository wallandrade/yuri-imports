import crypto from "crypto";
import {
  customerStoreCreditLedgerTable,
  customerStoreCreditsTable,
  db,
} from "@workspace/db";
import { eq, sql, desc, inArray } from "drizzle-orm";

export type StoreCreditType =
  | "insurance_cashback"
  | "order_apply"
  | "product_refund"
  | "admin_adjust"
  | "order_edit_surplus"
  | "shopee_route_credit";

function randomId(): string {
  return crypto.randomBytes(8).toString("hex");
}

function roundMoney(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

export async function getStoreCreditBalance(userId: string, tx?: StoreCreditTx): Promise<number> {
  if (!userId) return 0;
  const reader = tx ?? db;
  if (tx) {
    await tx.execute(sql`SELECT user_id FROM customer_store_credits WHERE user_id = ${userId} FOR UPDATE`);
  }
  const rows = await reader
    .select({ balance: customerStoreCreditsTable.balance })
    .from(customerStoreCreditsTable)
    .where(eq(customerStoreCreditsTable.userId, userId))
    .limit(1);
  const n = Number(rows[0]?.balance || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return roundMoney(n);
}

/** Trava o pedido antes da carteira. As duas rotas usam esta ordem. */
export async function lockOrderForWallet(tx: StoreCreditTx, orderId: string): Promise<void> {
  const id = String(orderId || "").trim();
  if (!id) return;
  await tx.execute(sql`SELECT id FROM orders WHERE id = ${id} FOR UPDATE`);
}

export async function getStoreCreditBalancesByUserIds(userIds: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const ids = Array.from(new Set(userIds.map((id) => String(id || "").trim()).filter(Boolean)));
  if (ids.length === 0) return map;
  const rows = await db
    .select({
      userId: customerStoreCreditsTable.userId,
      balance: customerStoreCreditsTable.balance,
    })
    .from(customerStoreCreditsTable)
    .where(inArray(customerStoreCreditsTable.userId, ids));
  for (const row of rows) {
    const n = Number(row.balance || 0);
    map.set(row.userId, Number.isFinite(n) && n > 0 ? roundMoney(n) : 0);
  }
  return map;
}

export async function listStoreCreditLedger(userId: string, limit = 30) {
  return db
    .select()
    .from(customerStoreCreditLedgerTable)
    .where(eq(customerStoreCreditLedgerTable.userId, userId))
    .orderBy(desc(customerStoreCreditLedgerTable.createdAt))
    .limit(Math.min(100, Math.max(1, limit)));
}

export async function listStoreCreditBalances(limit = 200) {
  return db
    .select()
    .from(customerStoreCreditsTable)
    .orderBy(desc(customerStoreCreditsTable.updatedAt))
    .limit(Math.min(500, Math.max(1, limit)));
}

export type StoreCreditTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type ApplyStoreCreditInput = {
  userId: string;
  amount: number;
  type: StoreCreditType;
  orderId?: string | null;
  note?: string | null;
  /** Soma no lancamento existente do mesmo type+orderId (edicao de pedido pode reduzir mais de uma vez). */
  accumulate?: boolean;
  /** Id estável. A Rota Shopee usa `shopee-route:${orderId}`. */
  id?: string | null;
};

/**
 * Credito (amount > 0) ou debito (amount < 0).
 * type+orderId unico: cashback/estorno/uso no mesmo pedido nao duplica.
 * Com tx, entra na transação de quem chamou. Sem tx, abre a própria.
 */
export async function applyStoreCredit(
  input: ApplyStoreCreditInput,
  tx?: StoreCreditTx,
): Promise<{ applied: number; balance: number; duplicate: boolean }> {
  const userId = String(input.userId || "").trim();
  const amount = roundMoney(input.amount);
  if (!userId || !Number.isFinite(amount) || amount === 0) {
    return { applied: 0, balance: await getStoreCreditBalance(userId, tx), duplicate: false };
  }
  if (tx) return applyStoreCreditOn(tx, userId, amount, input);
  return db.transaction((inner) => applyStoreCreditOn(inner, userId, amount, input));
}

async function applyStoreCreditOn(
  tx: StoreCreditTx,
  userId: string,
  amount: number,
  input: ApplyStoreCreditInput,
): Promise<{ applied: number; balance: number; duplicate: boolean }> {
    if (input.orderId) {
      const existing = await tx
        .select({ id: customerStoreCreditLedgerTable.id, amount: customerStoreCreditLedgerTable.amount })
        .from(customerStoreCreditLedgerTable)
        .where(sql`${customerStoreCreditLedgerTable.type} = ${input.type} AND ${customerStoreCreditLedgerTable.orderId} = ${input.orderId}`)
        .limit(1);
      if (existing[0] && !input.accumulate) {
        const bal = await tx
          .select({ balance: customerStoreCreditsTable.balance })
          .from(customerStoreCreditsTable)
          .where(eq(customerStoreCreditsTable.userId, userId))
          .limit(1);
        return {
          applied: Number(existing[0].amount || 0),
          balance: Number(bal[0]?.balance || 0),
          duplicate: true,
        };
      }
      if (existing[0] && input.accumulate) {
        await tx.execute(sql`SELECT user_id FROM customer_store_credits WHERE user_id = ${userId} FOR UPDATE`);
        const currentRows = await tx
          .select({ balance: customerStoreCreditsTable.balance })
          .from(customerStoreCreditsTable)
          .where(eq(customerStoreCreditsTable.userId, userId))
          .limit(1);
        const current = roundMoney(Number(currentRows[0]?.balance || 0));
        let next = roundMoney(current + amount);
        let applied = amount;
        if (amount < 0 && next < 0) {
          applied = roundMoney(-current);
          next = 0;
        }
        if (applied === 0) {
          return { applied: 0, balance: current, duplicate: false };
        }
        if (currentRows[0]) {
          await tx
            .update(customerStoreCreditsTable)
            .set({ balance: next.toFixed(2), updatedAt: new Date() })
            .where(eq(customerStoreCreditsTable.userId, userId));
        } else {
          await tx.insert(customerStoreCreditsTable).values({
            userId,
            balance: next.toFixed(2),
            updatedAt: new Date(),
          });
        }
        const ledgerTotal = roundMoney(Number(existing[0].amount || 0) + applied);
        await tx
          .update(customerStoreCreditLedgerTable)
          .set({
            amount: ledgerTotal.toFixed(2),
            note: input.note || null,
          })
          .where(eq(customerStoreCreditLedgerTable.id, existing[0].id));
        return { applied, balance: next, duplicate: false };
      }
    }

    await tx.execute(sql`SELECT user_id FROM customer_store_credits WHERE user_id = ${userId} FOR UPDATE`);
    const currentRows = await tx
      .select({ balance: customerStoreCreditsTable.balance })
      .from(customerStoreCreditsTable)
      .where(eq(customerStoreCreditsTable.userId, userId))
      .limit(1);

    const current = roundMoney(Number(currentRows[0]?.balance || 0));
    let next = roundMoney(current + amount);
    let applied = amount;
    if (amount < 0 && next < 0) {
      applied = roundMoney(-current);
      next = 0;
    }
    if (applied === 0) {
      return { applied: 0, balance: current, duplicate: false };
    }

    if (currentRows[0]) {
      await tx
        .update(customerStoreCreditsTable)
        .set({ balance: next.toFixed(2), updatedAt: new Date() })
        .where(eq(customerStoreCreditsTable.userId, userId));
    } else {
      await tx.insert(customerStoreCreditsTable).values({
        userId,
        balance: next.toFixed(2),
        updatedAt: new Date(),
      });
    }

    const ledgerId = String(input.id || "").trim();
    await tx.insert(customerStoreCreditLedgerTable).values({
      id: ledgerId && ledgerId.length <= 255 ? ledgerId : randomId(),
      userId,
      amount: applied.toFixed(2),
      type: input.type,
      orderId: input.orderId || null,
      note: input.note || null,
    });

    return { applied, balance: next, duplicate: false };
}

export async function applyStoreCreditToOrder(input: {
  userId: string;
  orderId: string;
  requestedAmount: number;
  accumulate?: boolean;
  tx?: StoreCreditTx;
}): Promise<number> {
  if (!input.userId || !input.orderId) return 0;
  if (!Number.isFinite(input.requestedAmount) || input.requestedAmount <= 0) return 0;
  const available = await getStoreCreditBalance(input.userId);
  const toApply = roundMoney(Math.min(available, input.requestedAmount));
  if (toApply <= 0) return 0;
  const result = await applyStoreCredit({
    userId: input.userId,
    amount: -toApply,
    type: "order_apply",
    orderId: input.orderId,
    note: `Uso no pedido ${input.orderId}`,
    accumulate: input.accumulate === true,
  }, input.tx);
  if (result.duplicate) return 0;
  return roundMoney(Math.abs(result.applied));
}
