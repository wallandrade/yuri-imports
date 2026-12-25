import crypto from "crypto";
import { pool } from "@workspace/db";

import { isMissingSchemaError } from "./admin-user-access";
import { bancoMcpPoster, BancoMcpError, type BancoMcpPost } from "./banco-mcp-client";
import {
  BANCO_MCP_BANK_LABEL,
  BANCO_MCP_STATEMENT_SOURCE,
  bancoMcpAccounts,
  bancoMcpCoveredUntil,
  bancoMcpLinesFromTransactions,
  bancoMcpParsedStatement,
  bancoMcpReadWindow,
  bancoMcpResult,
  bancoMcpResults,
  bancoMcpTotalPages,
  FORCE_SYNC_PAUSE_MS,
  forceSyncDecision,
  forceSyncStatusNeedsUser,
  pickInterAccount,
  type BancoMcpConfig,
} from "./banco-mcp-pix";
import { applyGroupStatementDeposits } from "./group-statement-deposits-store";
import { insertStatementLinesGuarded, sweepAwaitingStatementChecks } from "./whatsapp-statement-store";
import { mysqlRows } from "./mysql-rows";

/**
 * Lado com rede e banco de dados da leitura de Pix pelo Banco MCP.
 *
 * Cada rodada: lê os Pix recebidos dos últimos dias na conta Inter, guarda
 * os novos como linhas de extrato (sem duplicar o mesmo Pix que já veio
 * pelo CSV do grupo), re-confere os comprovantes que aguardavam extrato e
 * grava "Depósito confirmado 100%" onde bater (nome igual ou CPF/CNPJ do
 * pedido). NUNCA marca pago, nunca solta pendência.
 */

const MAX_PAGES = 10;
const PAGE_SIZE = 500;

function syncLog(event: Record<string, unknown>): void {
  console.log("[Banco MCP][Pix]", JSON.stringify(event));
}

/** Aceita o resultado inteiro do mysql2 ([linhas, campos]) ou só as linhas. */
function asRows(value: unknown): Array<Record<string, unknown>> {
  return mysqlRows(value);
}

type Target = { accountId: string; itemId: string | null };
let cachedTarget: Target | null = null;
let lastForceSyncAt = 0;
let lastForceSyncSlot: string | null = null;
let forceSyncPausedUntil = 0;

async function resolveTarget(post: BancoMcpPost, config: BancoMcpConfig): Promise<Target | null> {
  if (cachedTarget && (!config.accountId || cachedTarget.accountId === config.accountId)) return cachedTarget;
  const body = await post("/accounts/list", { type: "BANK" });
  const accounts = bancoMcpAccounts(body);
  const accountId = pickInterAccount(accounts, config.accountId);
  if (!accountId) {
    syncLog({ result: "account_not_chosen", accounts: accounts.length, fixed: Boolean(config.accountId) });
    return null;
  }
  const row = bancoMcpResults(body)
    .map((raw) => (raw && typeof raw === "object" ? raw as Record<string, unknown> : {}))
    .find((raw) => String(raw.account_id || raw.id || "") === accountId);
  const itemId = String(row?.item_id || bancoMcpResult(body)?.item_id || "").trim() || null;
  cachedTarget = { accountId, itemId };
  return cachedTarget;
}

type ItemStatus = { status: string | null; lastUpdatedAt: string | null };

async function readItemStatus(post: BancoMcpPost, itemId: string | null): Promise<ItemStatus | null> {
  if (!itemId) return null;
  try {
    const result = bancoMcpResult(await post("/connections/status", { item: itemId }));
    return {
      status: result?.status == null ? null : String(result.status),
      lastUpdatedAt: result?.lastUpdatedAt == null ? null : String(result.lastUpdatedAt),
    };
  } catch (err) {
    syncLog({ result: "item_status_failed", ...errorInfo(err) });
    return null;
  }
}

/**
 * Pede ao Inter (pelo Banco MCP) uma busca nova dos lançamentos só nas horas
 * marcadas de Brasília (BANCO_MCP_FORCE_SYNC_HOURS, padrão 10h, 13h, 16h e
 * 19h), uma vez em cada, e pula se o Banco MCP já atualizou há menos de 1h30.
 * Não espera: a próxima rodada lê. Se o pedido for recusado, ou a conexão com
 * o Inter passar a pedir ação sua, para de pedir por 2 h e deixa no log.
 */
async function maybeForceSync(post: BancoMcpPost, config: BancoMcpConfig, itemId: string | null, item: ItemStatus | null, now: Date): Promise<void> {
  if (item && forceSyncStatusNeedsUser(item.status) && lastForceSyncAt > 0 && now.getTime() >= forceSyncPausedUntil) {
    // A conexão travou depois de a loja já ter pedido buscas: pausa e avisa.
    forceSyncPausedUntil = now.getTime() + FORCE_SYNC_PAUSE_MS;
    syncLog({ result: "force_sync_paused", reason: "connection_needs_user", itemStatus: item.status, minutes: Math.round(FORCE_SYNC_PAUSE_MS / 60000) });
  }
  const { decision, slot } = forceSyncDecision({
    nowMs: now.getTime(),
    hours: config.forceSyncHours,
    itemId,
    itemStatus: item?.status ?? null,
    lastUpdatedAt: item?.lastUpdatedAt ?? null,
    lastRequestSlot: lastForceSyncSlot,
    pausedUntilMs: forceSyncPausedUntil,
  });
  if (decision === "recent_bank_update" && slot && lastForceSyncSlot !== slot) {
    // Banco MCP já atualizou há pouco: esta hora não gasta busca.
    lastForceSyncSlot = slot;
    syncLog({ result: "force_sync_skipped", reason: "recent_bank_update", slot });
    return;
  }
  if (decision !== "request" || !itemId || !item || !slot) return;
  lastForceSyncAt = now.getTime();
  lastForceSyncSlot = slot;
  const last = Date.parse(String(item.lastUpdatedAt || ""));
  const minutesSinceBank = Number.isFinite(last) ? Math.round((now.getTime() - last) / 60000) : null;
  try {
    await post("/connections/sync", { items: [itemId] });
    syncLog({ result: "force_sync_requested", slot, hours: config.forceSyncHours.join(","), minutesSinceBank, itemStatus: item.status });
  } catch (err) {
    forceSyncPausedUntil = now.getTime() + FORCE_SYNC_PAUSE_MS;
    syncLog({ result: "force_sync_failed", slot, ...errorInfo(err), pausedMinutes: Math.round(FORCE_SYNC_PAUSE_MS / 60000) });
  }
}

async function readTransactions(post: BancoMcpPost, accountId: string, window: { from: string; to: string }): Promise<unknown[]> {
  const all: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = await post("/transactions/list", {
      account_id: accountId,
      from: window.from,
      to: window.to,
      page,
      page_size: PAGE_SIZE,
      detail: "raw",
    });
    all.push(...bancoMcpResults(body));
    if (page >= bancoMcpTotalPages(body)) break;
  }
  return all;
}

function errorInfo(err: unknown): Record<string, unknown> {
  if (err instanceof BancoMcpError) {
    return { status: err.status, code: err.code, retryAfter: err.retryAfterSeconds, error: err.message };
  }
  return { error: err instanceof Error ? err.message.slice(0, 160) : "unknown" };
}

async function lastCoveredDay(): Promise<string | null> {
  const [rows] = await pool.query(
    `SELECT MAX(period_end) AS period_end FROM whatsapp_bank_statements WHERE source = ?`,
    [BANCO_MCP_STATEMENT_SOURCE],
  );
  const value = asRows(rows)[0]?.period_end;
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

export type BancoMcpSyncResult = {
  ok: boolean;
  reason?: string;
  /** Retry-After do Banco MCP numa recusa (segundos). */
  retryAfterSeconds?: number | null;
  transactions?: number;
  pixLines?: number;
  inserted?: number;
  twins?: number;
  coveredUntil?: string | null;
  depositsApplied?: number;
  proofsMatched?: number;
};

export async function runBancoMcpSync(
  config: BancoMcpConfig,
  options: { post?: BancoMcpPost; now?: Date } = {},
): Promise<BancoMcpSyncResult> {
  const post = options.post ?? bancoMcpPoster(config);
  const now = options.now ?? new Date();
  try {
    const target = await resolveTarget(post, config);
    if (!target) return { ok: false, reason: "account_not_chosen" };

    const item = await readItemStatus(post, target.itemId);
    await maybeForceSync(post, config, target.itemId, item, now);

    const window = bancoMcpReadWindow(now, config.lookbackDays);
    const rawList = await readTransactions(post, target.accountId, window);
    const { lines } = bancoMcpLinesFromTransactions(rawList);
    const coveredUntil = bancoMcpCoveredUntil(item);

    const previousCovered = await lastCoveredDay();
    const periodAdvanced = Boolean(coveredUntil && (!previousCovered || coveredUntil > previousCovered));

    // Uma "leitura" por rodada, no mesmo formato de um extrato do grupo: o
    // período coberto termina no último dia que o banco já fechou.
    const statementId = crypto.randomBytes(16).toString("hex");
    const sha = crypto.createHash("sha256").update(`banco-mcp:${now.toISOString()}:${statementId}`).digest("hex");
    await pool.query(
      `INSERT INTO whatsapp_bank_statements
        (id, source, sender_phone, sender_name, file_name, mime_type, file_sha256, storage_ref, bank, parsed, line_count, period_start, period_end)
       VALUES (?, ?, NULL, ?, ?, NULL, ?, NULL, ?, 1, 0, ?, ?)`,
      [statementId, BANCO_MCP_STATEMENT_SOURCE, "Banco MCP", "Pix lidos no Inter (Banco MCP)", sha, BANCO_MCP_BANK_LABEL, window.from, coveredUntil],
    );

    const stored = await insertStatementLinesGuarded(statementId, lines, { requireLock: true });
    if (!stored) {
      await pool.query(`DELETE FROM whatsapp_bank_statements WHERE id = ? AND line_count = 0`, [statementId]);
      return { ok: false, reason: "lock_busy" };
    }
    if (stored.inserted === 0 && !periodAdvanced) {
      // Nada novo: não guarda a leitura (a tabela não cresce a cada rodada).
      await pool.query(
        `DELETE FROM whatsapp_bank_statements
         WHERE id = ? AND NOT EXISTS (SELECT 1 FROM whatsapp_bank_statement_lines l WHERE l.statement_id = ?)`,
        [statementId, statementId],
      );
    } else {
      await pool.query(`UPDATE whatsapp_bank_statements SET line_count = ? WHERE id = ?`, [stored.inserted, statementId]);
    }

    let proofsMatched = 0;
    if (stored.inserted > 0 || periodAdvanced) {
      const sweep = await sweepAwaitingStatementChecks(50).catch(() => ({ checked: 0, matched: 0 }));
      proofsMatched = sweep.matched;
    }
    const deposits = lines.length > 0 ? await applyGroupStatementDeposits(bancoMcpParsedStatement(lines, window)) : null;

    const result: BancoMcpSyncResult = {
      ok: true,
      transactions: rawList.length,
      pixLines: lines.length,
      inserted: stored.inserted,
      twins: stored.twins,
      coveredUntil,
      depositsApplied: deposits?.applied ?? 0,
      proofsMatched,
    };
    if (stored.inserted > 0 || result.depositsApplied || proofsMatched || periodAdvanced) {
      syncLog({ result: "sync_done", ...result, itemStatus: item?.status ?? null });
    }
    return result;
  } catch (err) {
    if (isMissingSchemaError(err)) {
      syncLog({ result: "statement_tables_missing" });
      return { ok: false, reason: "statement_tables_missing" };
    }
    if (err instanceof BancoMcpError && (err.status === 401 || err.status === 403)) cachedTarget = null;
    syncLog({ result: "sync_failed", ...errorInfo(err) });
    return {
      ok: false,
      reason: err instanceof BancoMcpError ? `api_${err.status || err.code}` : "error",
      retryAfterSeconds: err instanceof BancoMcpError ? err.retryAfterSeconds : null,
    };
  }
}

/** Só pra testes. */
export function resetBancoMcpTargetCache(): void {
  cachedTarget = null;
  lastForceSyncAt = 0;
  lastForceSyncSlot = null;
  forceSyncPausedUntil = 0;
}
