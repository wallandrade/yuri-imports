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

function affectedRowsOf(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  const rows = header && typeof header === "object" && "affectedRows" in header
    ? Number((header as { affectedRows?: unknown }).affectedRows)
    : 0;
  return Number.isFinite(rows) ? rows : 0;
}

function firstSqlRow(result: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(result)) return undefined;
  const head = result[0];
  if (Array.isArray(head)) {
    const row = head[0];
    return row && typeof row === "object" ? row as Record<string, unknown> : undefined;
  }
  if (head && typeof head === "object" && !("affectedRows" in head)) {
    return head as Record<string, unknown>;
  }
  return undefined;
}

/** Saldo. Com tx, a própria leitura já trava a linha. */
export async function getStoreCreditBalance(userId: string, tx?: StoreCreditTx): Promise<number> {
  if (!userId) return 0;
  if (tx) {
    const result = await tx.execute(sql`SELECT balance FROM customer_store_credits WHERE user_id = ${userId} FOR UPDATE`);
    const n = Number(firstSqlRow(result)?.balance || 0);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return roundMoney(n);
  }
  const rows = await db
    .select({ balance: customerStoreCreditsTable.balance })
    .from(customerStoreCreditsTable)
    .where(eq(customerStoreCreditsTable.userId, userId))
    .limit(1);
  const n = Number(rows[0]?.balance || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return roundMoney(n);
}

/**
 * Soma no saldo atual. Débito só passa se o saldo cobre o valor.
 * Não grava um número calculado fora do banco.
 */
export function walletDeltaApplied(current: number, delta: number): { balance: number; applied: number } | null {
  const change = roundMoney(delta);
  const now = roundMoney(current);
  if (change === 0) return { balance: now, applied: 0 };
  if (change < 0 && now + 0.001 < roundMoney(-change)) return null;
  return { balance: roundMoney(now + change), applied: change };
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
        return {
          applied: Number(existing[0].amount || 0),
          balance: await getStoreCreditBalance(userId, tx),
          duplicate: true,
        };
      }
      if (existing[0] && input.accumulate) {
        const moved = await incrementWalletBalance(tx, userId, amount);
        if (moved.applied === 0) return { applied: 0, balance: moved.balance, duplicate: false };
        await tx.execute(sql`
          UPDATE customer_store_credit_ledger
          SET amount = amount + ${moved.applied.toFixed(2)}, note = ${input.note || null}
          WHERE id = ${existing[0].id}
        `);
        return { applied: moved.applied, balance: moved.balance, duplicate: false };
      }
    }

    const moved = await incrementWalletBalance(tx, userId, amount);
    if (moved.applied === 0) return { applied: 0, balance: moved.balance, duplicate: false };

    const ledgerId = String(input.id || "").trim();
    await tx.insert(customerStoreCreditLedgerTable).values({
      id: ledgerId && ledgerId.length <= 255 ? ledgerId : randomId(),
      userId,
      amount: moved.applied.toFixed(2),
      type: input.type,
      orderId: input.orderId || null,
      note: input.note || null,
    });

    return { applied: moved.applied, balance: moved.balance, duplicate: false };
}

async function incrementWalletBalance(
  tx: StoreCreditTx,
  userId: string,
  delta: number,
): Promise<{ applied: number; balance: number }> {
  const change = roundMoney(delta);
  const guard = change < 0 ? sql`AND balance >= ${roundMoney(-change).toFixed(2)}` : sql``;
  const updated = await tx.execute(sql`
    UPDATE customer_store_credits
    SET balance = balance + ${change.toFixed(2)}, updated_at = NOW()
    WHERE user_id = ${userId} ${guard}
  `);
  if (affectedRowsOf(updated) === 1) {
    return { applied: change, balance: await getStoreCreditBalance(userId, tx) };
  }
  if (change > 0) {
    try {
      await tx.insert(customerStoreCreditsTable).values({
        userId,
        balance: change.toFixed(2),
        updatedAt: new Date(),
      });
      return { applied: change, balance: change };
    } catch {
      const retry = await tx.execute(sql`
        UPDATE customer_store_credits
        SET balance = balance + ${change.toFixed(2)}, updated_at = NOW()
        WHERE user_id = ${userId}
      `);
      if (affectedRowsOf(retry) === 1) {
        return { applied: change, balance: await getStoreCreditBalance(userId, tx) };
      }
    }
  }
  return { applied: 0, balance: await getStoreCreditBalance(userId, tx) };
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
  const available = await getStoreCreditBalance(input.userId, input.tx);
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
