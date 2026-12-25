import { and, gte, lte, ne } from "drizzle-orm";
import { db, ordersTable, pool } from "@workspace/db";
import { isMissingSchemaError } from "./admin-user-access";
import { isManualInterDepositOrder } from "./group-statement-deposits";
import { loadAppliedDeposits } from "./group-statement-deposits-store";
import { mysqlRows } from "./mysql-rows";
import { isPixChaveTransactionId } from "./pix-chave";
import {
  buildPixReconciliation,
  type PixReconHold,
  type PixReconLine,
  type PixReconOrder,
  type PixReconProofCheck,
  type PixReconResult,
} from "./pix-reconciliation";
import type { StatementReviewReason } from "./whatsapp-statement";
import { REVIEW_REASON_TEXT } from "./whatsapp-statement-store";

/**
 * Lado com banco da aba Conciliação PIX. SÓ SELECT: não grava nada, não
 * pega o lock "um Pix, um pedido" (não reserva nem vincula linha). CPF do
 * pagador não é lido (a tabela de linhas nem guarda).
 */

/** Pedidos de até N dias antes do período também contam (Pix do período pode ser deles). */
const LOOKBACK_DAYS = 5;
const LINES_LIMIT = 5000;

function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Início do dia em Brasília (UTC−3, sem horário de verão desde 2019). */
function spDayStart(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000-03:00`);
}

function spDayEnd(ymd: string): Date {
  return new Date(`${ymd}T23:59:59.999-03:00`);
}

function moneyToCents(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

async function selectRows(sql: string, params: unknown[]): Promise<Array<Record<string, unknown>> | null> {
  try {
    return mysqlRows(await pool.query(sql, params));
  } catch (err) {
    if (isMissingSchemaError(err)) return null;
    throw err;
  }
}

async function selectInChunks(
  sqlWithIn: string,
  ids: string[],
  extraParams: unknown[] = [],
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await selectRows(sqlWithIn, [ids.slice(i, i + 500), ...extraParams]);
    if (rows == null) return out;
    out.push(...rows);
  }
  return out;
}

/** Motivo da conferência em revisão, pelo texto gravado em detail. */
export function reviewReasonFromDetail(detail: string | null | undefined): StatementReviewReason | null {
  const text = String(detail || "");
  if (!text) return null;
  for (const [reason, phrase] of Object.entries(REVIEW_REASON_TEXT) as Array<[StatementReviewReason, string]>) {
    if (text.includes(phrase)) return reason;
  }
  if (/não apareceu no extrato/i.test(text)) return "not_in_statement";
  return null;
}

export type PixReconciliationResponse = PixReconResult & {
  fromYmd: string;
  toYmd: string;
  /** Pix mais novo guardado (dia e hora do banco) e quando a loja guardou a última linha. */
  coverage: { lastPixDate: string | null; lastPixTime: string | null; lastStoredAt: string | null };
  linesTruncated: boolean;
};

export async function loadPixReconciliation(fromYmd: string, toYmd: string): Promise<PixReconciliationResponse> {
  const ordersFrom = spDayStart(addDaysYmd(fromYmd, -LOOKBACK_DAYS));
  const ordersTo = spDayEnd(toYmd);

  const rows = await db
    .select({
      id: ordersTable.id,
      orderNumber: ordersTable.orderNumber,
      clientName: ordersTable.clientName,
      total: ordersTable.total,
      createdAt: ordersTable.createdAt,
      status: ordersTable.status,
      paymentMethod: ordersTable.paymentMethod,
      transactionId: ordersTable.transactionId,
      bankDepositMatchStatus: ordersTable.bankDepositMatchStatus,
      bankDepositFitid: ordersTable.bankDepositFitid,
      bankDepositAmount: ordersTable.bankDepositAmount,
      bankDepositPayerName: ordersTable.bankDepositPayerName,
      bankDepositPostedAt: ordersTable.bankDepositPostedAt,
    })
    .from(ordersTable)
    .where(and(gte(ordersTable.createdAt, ordersFrom), lte(ordersTable.createdAt, ordersTo), ne(ordersTable.status, "cancelled")));

  const orders: PixReconOrder[] = rows
    .filter((row) => isManualInterDepositOrder({ paymentMethod: row.paymentMethod, transactionId: row.transactionId }))
    .map((row) => ({
      id: row.id,
      orderNumber: row.orderNumber ?? null,
      clientName: row.clientName || "",
      totalCents: moneyToCents(row.total) ?? 0,
      createdAt: row.createdAt?.toISOString?.() ?? new Date(0).toISOString(),
      paymentStatus: String(row.status || ""),
      bankDepositMatchStatus: row.bankDepositMatchStatus ?? null,
      bankDepositFitid: row.bankDepositFitid ? String(row.bankDepositFitid).trim() : null,
      bankDepositAmountCents: moneyToCents(row.bankDepositAmount),
      bankDepositPayerName: row.bankDepositPayerName ?? null,
      bankDepositPostedAt: row.bankDepositPostedAt ?? null,
      isPixChave: isPixChaveTransactionId(row.transactionId),
    }));

  const lineRows = (await selectRows(
    `SELECT id, dedupe_key, DATE_FORMAT(posted_date, '%Y-%m-%d') AS posted_ymd,
            DATE_FORMAT(posted_at, '%H:%i') AS posted_hm, amount_cents, payer_name
     FROM whatsapp_bank_statement_lines
     WHERE posted_date BETWEEN ? AND ? AND amount_cents > 0
     ORDER BY posted_date DESC, posted_at DESC
     LIMIT ${LINES_LIMIT}`,
    [addDaysYmd(fromYmd, -LOOKBACK_DAYS), addDaysYmd(toYmd, LOOKBACK_DAYS)],
  )) ?? [];
  const lines: PixReconLine[] = lineRows.map((row) => ({
    id: String(row.id || ""),
    dedupeKey: String(row.dedupe_key || ""),
    postedDate: String(row.posted_ymd || ""),
    postedTime: row.posted_hm ? String(row.posted_hm) : null,
    amountCents: Number(row.amount_cents) || 0,
    payerName: row.payer_name == null ? null : String(row.payer_name),
  }));

  const claimByLineId = new Map<string, string>();
  for (const row of await selectInChunks(
    `SELECT statement_line_id, order_id FROM whatsapp_statement_line_claims WHERE statement_line_id IN (?)`,
    lines.map((line) => line.id),
  )) {
    claimByLineId.set(String(row.statement_line_id || ""), String(row.order_id || ""));
  }

  const kaAmountsCents = new Set<number>();
  for (const row of (await selectRows(
    `SELECT ROUND(total * 100) AS cents FROM whatsapp_proof_external_orders
     WHERE total IS NOT NULL AND COALESCE(order_created_at, created_at) >= ?`,
    [spDayStart(addDaysYmd(fromYmd, -LOOKBACK_DAYS - 2))],
  )) ?? []) {
    const cents = Number(row.cents);
    if (Number.isFinite(cents) && cents > 0) kaAmountsCents.add(cents);
  }

  const orderIds = orders.map((order) => order.id);
  const proofCheckByOrderId = new Map<string, PixReconProofCheck>();
  for (const row of await selectInChunks(
    `SELECT order_id, status, detail FROM whatsapp_proof_statement_checks
     WHERE order_id IN (?) ORDER BY updated_at ASC, created_at ASC`,
    orderIds,
  )) {
    // A mais nova fica por último e vale.
    proofCheckByOrderId.set(String(row.order_id || ""), {
      status: String(row.status || ""),
      reason: reviewReasonFromDetail(row.detail == null ? null : String(row.detail)),
    });
  }

  const holdsByOrderId = new Map<string, PixReconHold[]>();
  for (const row of await selectInChunks(
    `SELECT order_id, source, other_order_id, other_order_number FROM order_payment_holds
     WHERE order_id IN (?) AND status = 'held'`,
    orderIds,
  )) {
    const id = String(row.order_id || "");
    const list = holdsByOrderId.get(id) ?? [];
    list.push({
      source: String(row.source || ""),
      otherOrderId: row.other_order_id == null ? null : String(row.other_order_id),
      otherOrderNumber: row.other_order_number == null ? null : String(row.other_order_number),
    });
    holdsByOrderId.set(id, list);
  }

  const applied = await loadAppliedDeposits();

  const result = buildPixReconciliation({
    fromYmd,
    toYmd,
    orders,
    lines,
    applied,
    claimByLineId,
    kaAmountsCents,
    proofCheckByOrderId,
    holdsByOrderId,
  });

  const coverageRow = ((await selectRows(
    `SELECT DATE_FORMAT(MAX(posted_date), '%Y-%m-%d') AS last_ymd, MAX(created_at) AS last_stored
     FROM whatsapp_bank_statement_lines`,
    [],
  )) ?? [])[0];
  let lastPixTime: string | null = null;
  const lastPixDate = coverageRow?.last_ymd ? String(coverageRow.last_ymd) : null;
  if (lastPixDate) {
    const timeRow = ((await selectRows(
      `SELECT DATE_FORMAT(MAX(posted_at), '%H:%i') AS last_hm FROM whatsapp_bank_statement_lines WHERE posted_date = ?`,
      [lastPixDate],
    )) ?? [])[0];
    lastPixTime = timeRow?.last_hm ? String(timeRow.last_hm) : null;
  }
  const storedRaw = coverageRow?.last_stored;
  const stored = storedRaw instanceof Date ? storedRaw : storedRaw ? new Date(String(storedRaw)) : null;

  return {
    ...result,
    fromYmd,
    toYmd,
    coverage: {
      lastPixDate,
      lastPixTime,
      lastStoredAt: stored && Number.isFinite(stored.getTime()) ? stored.toISOString() : null,
    },
    linesTruncated: lineRows.length >= LINES_LIMIT,
  };
}
