import { and, eq, gte, isNotNull, isNull, lte, ne, or } from "drizzle-orm";
import { db, ordersTable } from "@workspace/db";
import { reconcileBankStatement } from "./bank-statement-reconcile";
import { isMissingSchemaError } from "./admin-user-access";
import { mysqlAffectedRows } from "./mysql-affected-rows";
import { recordOrderActivity } from "./order-activity";
import {
  GROUP_DEPOSIT_UNDONE_STATUS,
  GROUP_DEPOSIT_WINDOW_DAYS,
  groupLinesToCredits,
  isGroupStatementFitid,
  isManualInterDepositOrder,
  pickConfirmed100,
  splitCreditsAlreadyApplied,
  type AppliedDeposit,
} from "./group-statement-deposits";
import type { ParsedStatementCsv } from "./whatsapp-statement";

/**
 * Lado com banco do "extrato do grupo → Depósito confirmado 100%".
 *
 * Roda quando um extrato CSV chega no grupo (novo ou reenviado). Faz o
 * mesmo que Conciliação → Analisar → "Aplicar só 100%": grava
 * bank_deposit_* = confirmed_100 nos pedidos da Yuri cujo Pix apareceu no
 * extrato com o nome do cliente (ou CPF/CNPJ). Pedidos da Ka não estão
 * neste banco e ficam de fora. NUNCA marca pago, nunca solta pendência.
 * Pedido que já tem depósito (ok/confirmed_100) não é tocado; pedido em que
 * o admin desfez um depósito do grupo não é vinculado de novo sozinho.
 */

function moneyToCents(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function depositLog(event: Record<string, unknown>): void {
  console.log("[WhatsApp extratos][depósitos]", JSON.stringify(event));
}

export async function loadAppliedDeposits(): Promise<AppliedDeposit[]> {
  const rows = await db
    .select({
      orderId: ordersTable.id,
      orderNumber: ordersTable.orderNumber,
      createdAt: ordersTable.createdAt,
      fitid: ordersTable.bankDepositFitid,
      amount: ordersTable.bankDepositAmount,
      postedAt: ordersTable.bankDepositPostedAt,
      payerName: ordersTable.bankDepositPayerName,
    })
    .from(ordersTable)
    .where(
      and(
        isNotNull(ordersTable.bankDepositFitid),
        or(
          eq(ordersTable.bankDepositMatchStatus, "ok"),
          eq(ordersTable.bankDepositMatchStatus, "confirmed_100"),
        ),
      ),
    );
  return rows.map((row) => ({
    orderId: row.orderId,
    orderNumber: row.orderNumber ?? null,
    createdAt: row.createdAt?.toISOString?.() ?? null,
    fitid: String(row.fitid || "").trim(),
    amountCents: row.amount == null ? null : moneyToCents(row.amount),
    postedAt: row.postedAt ?? null,
    payerName: row.payerName ?? null,
  }));
}

export type GroupDepositResult = {
  credits: number;
  skippedAlreadyApplied: number;
  confirmed100: number;
  applied: number;
};

/**
 * Concilia as linhas do extrato CSV com os pedidos manuais da Yuri e grava
 * só os 100%. Nunca lança: erro vira log (o extrato já foi guardado).
 */
export async function applyGroupStatementDeposits(parsed: ParsedStatementCsv | null): Promise<GroupDepositResult | null> {
  if (!parsed || parsed.lines.length === 0) return null;
  try {
    const credits = groupLinesToCredits(parsed.lines);
    if (credits.length === 0) return null;
    const days = credits.map((credit) => credit.postedAt).sort();
    const startYmd = parsed.periodStart || days[0]!;
    const endYmd = parsed.periodEnd || days[days.length - 1]!;
    // Mesmo recorte do OFX: pedidos de 2 dias antes até o fim + janela + 1.
    const rangeStart = new Date(`${addDaysYmd(startYmd, -2)}T00:00:00.000Z`);
    const rangeEnd = new Date(`${addDaysYmd(endYmd, GROUP_DEPOSIT_WINDOW_DAYS + 1)}T23:59:59.999Z`);

    const rows = await db
      .select({
        id: ordersTable.id,
        orderNumber: ordersTable.orderNumber,
        clientName: ordersTable.clientName,
        clientDocument: ordersTable.clientDocument,
        total: ordersTable.total,
        createdAt: ordersTable.createdAt,
        status: ordersTable.status,
        paymentMethod: ordersTable.paymentMethod,
        transactionId: ordersTable.transactionId,
        bankDepositMatchStatus: ordersTable.bankDepositMatchStatus,
        bankDepositFitid: ordersTable.bankDepositFitid,
      })
      .from(ordersTable)
      .where(
        and(
          gte(ordersTable.createdAt, rangeStart),
          lte(ordersTable.createdAt, rangeEnd),
          ne(ordersTable.status, "cancelled"),
        ),
      );

    const orders = rows
      .filter((row) => isManualInterDepositOrder({ paymentMethod: row.paymentMethod, transactionId: row.transactionId }))
      // Depósito do grupo desfeito no admin (fica o FITID "wa-csv:" com outro
      // status): o grupo não vincula esse pedido de novo sozinho.
      .filter((row) => row.bankDepositMatchStatus !== GROUP_DEPOSIT_UNDONE_STATUS)
      .filter((row) => !(isGroupStatementFitid(row.bankDepositFitid)
        && row.bankDepositMatchStatus !== "ok" && row.bankDepositMatchStatus !== "confirmed_100"))
      .map((row) => ({
        id: row.id,
        orderNumber: row.orderNumber ?? null,
        clientName: row.clientName,
        clientDocument: row.clientDocument,
        totalCents: moneyToCents(row.total),
        createdAt: row.createdAt?.toISOString?.() ?? new Date().toISOString(),
        status: row.status,
        bankDepositMatchStatus: row.bankDepositMatchStatus,
        bankDepositFitid: row.bankDepositFitid,
      }));

    const applied = await loadAppliedDeposits();
    const { fresh, usedFitids } = splitCreditsAlreadyApplied(credits, applied, "group");
    const report = reconcileBankStatement({
      credits: fresh,
      orders,
      dateWindowDays: GROUP_DEPOSIT_WINDOW_DAYS,
      usedFitids,
    });
    const confirmed = pickConfirmed100(report);

    let appliedCount = 0;
    for (const match of confirmed) {
      const order = orders.find((o) => o.id === match.orderId);
      if (!order || order.totalCents !== Math.round(match.creditAmount * 100)) continue;

      const dup = await db
        .select({ id: ordersTable.id })
        .from(ordersTable)
        .where(
          and(
            eq(ordersTable.bankDepositFitid, match.creditFitid),
            or(
              eq(ordersTable.bankDepositMatchStatus, "ok"),
              eq(ordersTable.bankDepositMatchStatus, "confirmed_100"),
            ),
            ne(ordersTable.id, match.orderId),
          ),
        )
        .limit(1);
      if (dup[0]) continue;

      const now = new Date();
      // Só grava em pedido sem depósito (ou marcado "não encontrado" por um OFX antigo).
      const result = await db
        .update(ordersTable)
        .set({
          bankDepositMatchStatus: "confirmed_100",
          bankDepositFitid: match.creditFitid,
          bankDepositAmount: String(Math.round(match.creditAmount * 100) / 100),
          bankDepositPayerName: match.creditName ? match.creditName.slice(0, 255) : null,
          bankDepositPostedAt: match.creditPostedAt.slice(0, 10) || null,
          bankDepositMatchedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(ordersTable.id, match.orderId),
            or(isNull(ordersTable.bankDepositMatchStatus), eq(ordersTable.bankDepositMatchStatus, "not_found")),
          ),
        );
      if (mysqlAffectedRows(result) === 0) continue;
      appliedCount += 1;
      await recordOrderActivity({
        orderId: match.orderId,
        type: "status",
        label: "Depósito confirmado 100% (extrato do grupo)",
        actorType: "webhook",
        actorName: "Extrato (grupo)",
        detail: `Pix de R$ ${match.creditAmount.toFixed(2).replace(".", ",")} em ${match.creditPostedAt}, pagador ${match.creditName || "sem nome"}. Não altera o status de pagamento.`,
      }).catch(() => undefined);
    }

    const outcome: GroupDepositResult = {
      credits: credits.length,
      skippedAlreadyApplied: credits.length - fresh.length,
      confirmed100: confirmed.length,
      applied: appliedCount,
    };
    depositLog({ result: "group_statement_deposits", ...outcome });
    return outcome;
  } catch (err) {
    if (isMissingSchemaError(err)) return null;
    depositLog({
      result: "group_statement_deposits_failed",
      error: err instanceof Error ? err.message.slice(0, 160) : "unknown",
    });
    return null;
  }
}
