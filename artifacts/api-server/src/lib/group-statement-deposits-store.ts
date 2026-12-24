import { and, eq, gte, isNotNull, isNull, lte, ne, or } from "drizzle-orm";
import { db, ordersTable, pool } from "@workspace/db";
import { reconcileBankStatement } from "./bank-statement-reconcile";
import { isMissingSchemaError } from "./admin-user-access";
import { mysqlAffectedRows } from "./mysql-affected-rows";
import { recordOrderActivity } from "./order-activity";
import {
  GROUP_DEPOSIT_UNDONE_STATUS,
  GROUP_DEPOSIT_WINDOW_DAYS,
  groupLinesToCredits,
  isGroupStatementFitid,
  groupStatementLineFitid,
  isBancoMcpFitid,
  isManualInterDepositOrder,
  pickConfirmed100,
  pickUniqueAmountMatches,
  planClaimedCredits,
  splitCreditsAlreadyApplied,
  type AppliedDeposit,
  type UniqueAmountOrder,
} from "./group-statement-deposits";
import { isPixChaveTransactionId, orderPixUniqueCents } from "./pix-chave";
import type { OfxCredit } from "./ofx-bank-statement";
import type { ParsedStatementCsv } from "./whatsapp-statement";
import { mysqlRows } from "./mysql-rows";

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

// ---------------------------------------------------------------------------
// Lock "um Pix, um pedido"
// ---------------------------------------------------------------------------

/**
 * Lock nomeado do MySQL que serializa as duas gravações que usam uma linha do
 * extrato: a reserva de comprovante (whatsapp_statement_line_claims) e o
 * "Depósito confirmado 100%" do extrato do grupo. Quem segura o lock relê o
 * estado do outro lado antes de gravar.
 */
export const STATEMENT_LINE_USE_LOCK = "yuri_statement_line_use";
const STATEMENT_LINE_LOCK_WAIT_SECONDS = 15;

type PoolConnection = Awaited<ReturnType<typeof pool.getConnection>>;
type RunQuery = (sql: string, params?: unknown[]) => Promise<unknown>;

/** Aceita o resultado inteiro do mysql2 ([linhas, campos]) ou só as linhas. */
function asRows(value: unknown): Array<Record<string, unknown>> {
  return mysqlRows(value);
}

export async function acquireStatementLineLock(conn: PoolConnection): Promise<boolean> {
  const [rows] = await conn.query(`SELECT GET_LOCK(?, ?) AS got`, [STATEMENT_LINE_USE_LOCK, STATEMENT_LINE_LOCK_WAIT_SECONDS]);
  const row = Array.isArray(rows) ? (rows as Array<Record<string, unknown>>)[0] : null;
  return Number(row?.got) === 1;
}

export async function releaseStatementLineLock(conn: PoolConnection): Promise<void> {
  await conn.query(`SELECT RELEASE_LOCK(?)`, [STATEMENT_LINE_USE_LOCK]).catch(() => undefined);
}

/**
 * Depósitos (ok/confirmed_100) de um valor exato, lidos em SQL cru pra poder
 * rodar na mesma conexão que segura o lock.
 */
export async function loadAppliedDepositsByAmount(runQuery: RunQuery, amountCents: number): Promise<AppliedDeposit[]> {
  if (!(amountCents > 0)) return [];
  const result = await runQuery(
    `SELECT id, order_number, created_at, bank_deposit_fitid, bank_deposit_amount,
            bank_deposit_posted_at, bank_deposit_payer_name
     FROM orders
     WHERE bank_deposit_fitid IS NOT NULL
       AND bank_deposit_match_status IN ('ok', 'confirmed_100')
       AND ROUND(bank_deposit_amount * 100) = ?
     LIMIT 500`,
    [amountCents],
  );
  return asRows(result).map((row) => {
    const created = row.created_at instanceof Date ? row.created_at : row.created_at ? new Date(String(row.created_at)) : null;
    return {
      orderId: String(row.id || ""),
      orderNumber: row.order_number == null ? null : Number(row.order_number),
      createdAt: created && Number.isFinite(created.getTime()) ? created.toISOString() : null,
      fitid: String(row.bank_deposit_fitid || "").trim(),
      amountCents: row.bank_deposit_amount == null ? null : moneyToCents(row.bank_deposit_amount),
      postedAt: row.bank_deposit_posted_at == null ? null : String(row.bank_deposit_posted_at).slice(0, 10),
      payerName: row.bank_deposit_payer_name == null ? null : String(row.bank_deposit_payer_name),
    };
  });
}

/**
 * Reservas de comprovante das linhas do CSV: FITID "wa-csv:" → pedido que
 * reservou (Yuri ou "ka:<id>"). Sem a tabela de claims, nenhuma reserva.
 */
async function loadClaimsByFitid(
  runQuery: RunQuery,
  lines: Array<{ dedupeKey: string; fitid: string }>,
): Promise<Map<string, string>> {
  const fitidByKey = new Map<string, string>();
  for (const line of lines) fitidByKey.set(line.dedupeKey.slice(0, 255), line.fitid);
  const keys = [...fitidByKey.keys()];
  const claims = new Map<string, string>();
  for (let i = 0; i < keys.length; i += 500) {
    const chunk = keys.slice(i, i + 500);
    try {
      const result = await runQuery(
        `SELECT l.dedupe_key AS dedupe_key, c.order_id AS order_id
         FROM whatsapp_statement_line_claims c
         JOIN whatsapp_bank_statement_lines l ON l.id = c.statement_line_id
         WHERE l.dedupe_key IN (?)`,
        [chunk],
      );
      for (const row of asRows(result)) {
        const fitid = fitidByKey.get(String(row.dedupe_key || ""));
        if (fitid) claims.set(fitid, String(row.order_id || ""));
      }
    } catch (err) {
      if (isMissingSchemaError(err)) return claims;
      throw err;
    }
  }
  return claims;
}

/**
 * Chaves (dedupe_key) das linhas que estão guardadas. Linha que ficou de
 * fora por ser o mesmo Pix de outra origem (CSV × Banco MCP) não está aqui:
 * quem cuida desse Pix é a linha da outra origem. Sem a tabela, null (usa tudo).
 */
async function loadStoredLineKeys(runQuery: RunQuery, keys: string[]): Promise<Set<string> | null> {
  const stored = new Set<string>();
  const unique = [...new Set(keys.map((key) => key.slice(0, 255)))];
  for (let i = 0; i < unique.length; i += 500) {
    try {
      const result = await runQuery(
        `SELECT dedupe_key FROM whatsapp_bank_statement_lines WHERE dedupe_key IN (?)`,
        [unique.slice(i, i + 500)],
      );
      for (const row of asRows(result)) stored.add(String(row.dedupe_key || ""));
    } catch (err) {
      if (isMissingSchemaError(err)) return null;
      throw err;
    }
  }
  return stored;
}

/** Quando cada linha guardada entrou (ms), por FITID. Sem a tabela, vazio. */
async function loadLineStoredAtByFitid(
  runQuery: RunQuery,
  lines: Array<{ dedupeKey: string; fitid: string }>,
): Promise<Map<string, number>> {
  const fitidByKey = new Map<string, string>();
  for (const line of lines) fitidByKey.set(line.dedupeKey.slice(0, 255), line.fitid);
  const keys = [...fitidByKey.keys()];
  const out = new Map<string, number>();
  for (let i = 0; i < keys.length; i += 500) {
    try {
      const result = await runQuery(
        `SELECT dedupe_key, created_at FROM whatsapp_bank_statement_lines WHERE dedupe_key IN (?)`,
        [keys.slice(i, i + 500)],
      );
      for (const row of asRows(result)) {
        const fitid = fitidByKey.get(String(row.dedupe_key || ""));
        const at = row.created_at instanceof Date ? row.created_at.getTime() : Date.parse(String(row.created_at || ""));
        if (fitid && Number.isFinite(at)) out.set(fitid, at);
      }
    } catch (err) {
      if (isMissingSchemaError(err)) return out;
      throw err;
    }
  }
  return out;
}

/**
 * Valores (centavos) dos pedidos da Ka que passaram pelo grupo de
 * comprovantes nos últimos dias. Um Pix com um desses valores nunca acha
 * pedido da Yuri só pelo valor. Sem a tabela, vazio.
 */
async function loadExternalOrderAmounts(runQuery: RunQuery, since: Date): Promise<Set<number>> {
  const out = new Set<number>();
  try {
    const result = await runQuery(
      `SELECT ROUND(total * 100) AS cents
       FROM whatsapp_proof_external_orders
       WHERE total IS NOT NULL AND COALESCE(order_created_at, created_at) >= ?`,
      [since],
    );
    for (const row of asRows(result)) {
      const cents = Number(row.cents);
      if (Number.isFinite(cents) && cents > 0) out.add(cents);
    }
  } catch (err) {
    if (!isMissingSchemaError(err)) throw err;
  }
  return out;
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
  /** Linhas reservadas por comprovante de pedido da Ka: nunca viram depósito aqui. */
  skippedClaimedElsewhere: number;
  /** Linhas reservadas por comprovante de um pedido da Yuri: só podem ir pra esse pedido. */
  claimedByYuriOrder: number;
  confirmed100: number;
  /** Dos 100%, os achados só pelo valor com centavos (Pix pela chave da loja). */
  confirmedByUniqueAmount: number;
  applied: number;
};

type ReconcileOrder = Parameters<typeof reconcileBankStatement>[0]["orders"][number];

/**
 * Concilia as linhas do extrato CSV com os pedidos manuais da Yuri e grava
 * só os 100%. Tudo sob o lock "um Pix, um pedido": linha reservada por
 * comprovante de outro pedido (Yuri ou Ka) nunca vira depósito. Nunca lança:
 * erro vira log (o extrato já foi guardado).
 */
export async function applyGroupStatementDeposits(parsed: ParsedStatementCsv | null): Promise<GroupDepositResult | null> {
  if (!parsed || parsed.lines.length === 0) return null;
  let conn: PoolConnection | null = null;
  let locked = false;
  try {
    if (groupLinesToCredits(parsed.lines).length === 0) return null;

    conn = await pool.getConnection();
    locked = await acquireStatementLineLock(conn);
    if (!locked) {
      depositLog({ result: "group_statement_deposits_lock_busy" });
      return null;
    }
    const lockConn = conn;
    const runQuery: RunQuery = (sql, params) => lockConn.query(sql, params);

    // Só as linhas guardadas: a que ficou de fora por ser o mesmo Pix de
    // outra origem (CSV × Banco MCP) é tratada pela linha guardada.
    const storedKeys = await loadStoredLineKeys(runQuery, parsed.lines.map((line) => line.dedupeKey));
    const storedLines = storedKeys
      ? parsed.lines.filter((line) => storedKeys.has(line.dedupeKey.slice(0, 255)))
      : parsed.lines;
    const credits = groupLinesToCredits(storedLines);
    if (credits.length === 0) {
      depositLog({ result: "group_statement_deposits_no_stored_lines", lines: parsed.lines.length });
      return null;
    }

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
        pixUniqueCents: ordersTable.pixUniqueCents,
      })
      .from(ordersTable)
      .where(
        and(
          gte(ordersTable.createdAt, rangeStart),
          lte(ordersTable.createdAt, rangeEnd),
          ne(ordersTable.status, "cancelled"),
        ),
      );

    const candidateRows = rows
      .filter((row) => isManualInterDepositOrder({ paymentMethod: row.paymentMethod, transactionId: row.transactionId }))
      // Depósito do grupo desfeito no admin (fica o FITID "wa-csv:" com outro
      // status): o grupo não vincula esse pedido de novo sozinho.
      .filter((row) => row.bankDepositMatchStatus !== GROUP_DEPOSIT_UNDONE_STATUS)
      .filter((row) => !(isGroupStatementFitid(row.bankDepositFitid)
        && row.bankDepositMatchStatus !== "ok" && row.bankDepositMatchStatus !== "confirmed_100"));
    const orders: ReconcileOrder[] = candidateRows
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

    // Lido com o lock na mão: depósitos já gravados e reservas de comprovante.
    const applied = await loadAppliedDeposits();
    const { fresh, usedFitids } = splitCreditsAlreadyApplied(credits, applied, "group");
    const claimByFitid = await loadClaimsByFitid(
      runQuery,
      storedLines.map((line) => ({ dedupeKey: line.dedupeKey, fitid: groupStatementLineFitid(line.dedupeKey) })),
    );
    const plan = planClaimedCredits(fresh, claimByFitid);

    // Linhas livres: a conciliação normal. Linha reservada por comprovante de
    // um pedido da Yuri: só concilia contra esse pedido. Linha reservada pela
    // Ka: fica de fora.
    const report = reconcileBankStatement({
      credits: plan.free,
      orders,
      dateWindowDays: GROUP_DEPOSIT_WINDOW_DAYS,
      usedFitids,
    });
    const confirmed = pickConfirmed100(report);
    const takenOrders = new Set(confirmed.map((match) => match.orderId));
    for (const owned of plan.ownedByYuriOrder) {
      const owner = orders.find((o) => o.id === owned.orderId);
      if (!owner || takenOrders.has(owner.id)) continue;
      const single = pickConfirmed100(reconcileBankStatement({
        credits: [owned.credit] as OfxCredit[],
        orders: [owner],
        dateWindowDays: GROUP_DEPOSIT_WINDOW_DAYS,
        usedFitids,
      }));
      if (single[0]) {
        confirmed.push(single[0]);
        takenOrders.add(owner.id);
      }
    }

    // Pix pela chave da loja: valor com centavos únicos acha o pedido mesmo
    // quando nome/CPF do pagador não batem. Só crédito livre (não reservado
    // por comprovante), linha guardada há 20 min, e nenhum pedido da Ka com
    // o mesmo valor.
    const byUniqueAmount = new Set<string>();
    const uniqueOrders: UniqueAmountOrder[] = candidateRows.map((row) => ({
      id: row.id,
      orderNumber: row.orderNumber ?? null,
      clientName: row.clientName,
      totalCents: moneyToCents(row.total),
      createdAt: row.createdAt?.toISOString?.() ?? new Date().toISOString(),
      status: row.status,
      bankDepositMatchStatus: row.bankDepositMatchStatus,
      bankDepositFitid: row.bankDepositFitid,
      pixUniqueCents: isPixChaveTransactionId(row.transactionId) ? (orderPixUniqueCents(row) || null) : null,
    }));
    if (uniqueOrders.some((order) => order.pixUniqueCents != null)) {
      const confirmedFitids = new Set(confirmed.map((match) => match.creditFitid));
      const freeLeft = plan.free.filter((credit) => !confirmedFitids.has(credit.fitid));
      if (freeLeft.length > 0) {
        const storedAt = await loadLineStoredAtByFitid(
          runQuery,
          storedLines.map((line) => ({ dedupeKey: line.dedupeKey, fitid: groupStatementLineFitid(line.dedupeKey) })),
        );
        const external = await loadExternalOrderAmounts(runQuery, new Date(rangeStart.getTime() - 2 * 24 * 60 * 60 * 1000));
        const valueMatches = pickUniqueAmountMatches({
          // Todos os créditos livres contam pra ver se o valor se repete no lote.
          credits: plan.free,
          orders: uniqueOrders,
          takenOrderIds: takenOrders,
          takenFitids: new Set([...usedFitids, ...confirmedFitids]),
          lineStoredAtMsByFitid: storedAt,
          externalAmountsCents: external,
          nowMs: Date.now(),
        });
        for (const match of valueMatches) {
          confirmed.push(match);
          takenOrders.add(match.orderId);
          byUniqueAmount.add(match.creditFitid);
        }
      }
    }

    let appliedCount = 0;
    for (const match of confirmed) {
      const order = orders.find((o) => o.id === match.orderId);
      if (!order || order.totalCents !== Math.round(match.creditAmount * 100)) continue;
      const claimOwner = claimByFitid.get(match.creditFitid);
      if (claimOwner && claimOwner !== match.orderId) continue;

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
      const fromBancoMcp = isBancoMcpFitid(match.creditFitid);
      const viaUniqueAmount = byUniqueAmount.has(match.creditFitid);
      await recordOrderActivity({
        orderId: match.orderId,
        type: "status",
        label: viaUniqueAmount
          ? (fromBancoMcp
            ? "Depósito confirmado 100% pelo valor com centavos (Pix lido no Inter pelo Banco MCP)"
            : "Depósito confirmado 100% pelo valor com centavos (extrato do grupo)")
          : fromBancoMcp
            ? "Depósito confirmado 100% (Pix lido no Inter pelo Banco MCP)"
            : "Depósito confirmado 100% (extrato do grupo)",
        actorType: "webhook",
        actorName: fromBancoMcp ? "Banco MCP" : "Extrato (grupo)",
        detail: `Pix de R$ ${match.creditAmount.toFixed(2).replace(".", ",")} em ${match.creditPostedAt}, pagador ${match.creditName || "sem nome"}. Não altera o status de pagamento.`,
      }).catch(() => undefined);
    }

    const outcome: GroupDepositResult = {
      credits: credits.length,
      skippedAlreadyApplied: credits.length - fresh.length,
      skippedClaimedElsewhere: plan.ownedElsewhere.length,
      claimedByYuriOrder: plan.ownedByYuriOrder.length,
      confirmed100: confirmed.length,
      confirmedByUniqueAmount: byUniqueAmount.size,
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
  } finally {
    if (conn) {
      if (locked) await releaseStatementLineLock(conn);
      conn.release();
    }
  }
}
