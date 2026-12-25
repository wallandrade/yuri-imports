import crypto from "crypto";
import { pool } from "@workspace/db";
import { isMissingSchemaError } from "./admin-user-access";
import {
  decideStatementMatchWithDeposits,
  depositOfLineOnOtherOrder,
  planLineTwins,
  type StoredLineForTwin,
} from "./group-statement-deposits";
import {
  acquireStatementLineLock,
  applyGroupStatementDeposits,
  loadAppliedDepositsByAmount,
  releaseStatementLineLock,
} from "./group-statement-deposits-store";
import { mysqlAffectedRows } from "./mysql-affected-rows";
import { loadExternalProofOrder } from "./ka-proof-orders";
import { recordOrderActivity } from "./order-activity";
import { isR2Configured, putR2ObjectPrivate } from "./r2";
import { phoneDigits } from "./whatsapp-group-moderation";
import {
  PROOF_GROUP_SOURCE,
  proofGroupChatId,
  proofGroupConfig,
  proofStatementMatchedMessage,
  proofStatementNotFoundMessage,
  proofStatementReviewMessage,
  type ProofGroupConfig,
  isKaOrderRef,
  storeOfOrderRef,
} from "./whatsapp-proof-group";
import { sendZapiMessage } from "./zapi-client";
import {
  decideStatementMatch,
  detectStatementBank,
  parseStatementCsv,
  readStatementInbound,
  resolveStatementSender,
  statementCoversDay,
  statementLineDay,
  statementMatchWindow,
  storeDayOf,
  type ParsedStatementCsv,
  type StatementCompetitor,
  type StatementCreditLine,
  type StatementLineCandidate,
  type StatementReviewReason,
} from "./whatsapp-statement";
import { mysqlRows } from "./mysql-rows";

/**
 * Lado com banco dos extratos do grupo interno (v2 dos comprovantes).
 *
 * - Ingestão: extrato (PDF/CSV) que o Wallace manda no grupo é baixado na
 *   hora, guardado (R2 privado, quando configurado) e registrado em
 *   whatsapp_bank_statements; os créditos Pix do CSV viram linhas em
 *   whatsapp_bank_statement_lines, deduplicadas e ACUMULATIVAS (nada é
 *   apagado; extrato repetido ou sobreposto não duplica linha).
 * - Casamento: cada comprovante pendente ganha uma linha em
 *   whatsapp_proof_statement_checks. Casa ("matched") só com UMA linha
 *   livre de valor exato na janela, pagador com o nome do cliente do
 *   pedido e nenhum outro comprovante em aberto disputando. A linha fica
 *   reservada em whatsapp_statement_line_claims (uma linha = um pedido).
 *   Qualquer dúvida vira "needs_review" (conferência manual, sem ✅).
 *   O resultado é anotado no hold e na atividade — NUNCA marca pago.
 * - Varredura: `sweepAwaitingStatementChecks` re-conferiu os pendentes
 *   "aguardando extrato" contra a base acumulada. Roda na chegada de
 *   extrato novo e de hora em hora (whatsapp-statement-job.ts).
 *
 * Tabelas das migrations scripts/migrations/2026-12-19-comprovantes-extratos.sql
 * e 2026-12-20-extrato-linha-unica.sql (sem a tabela de claims, nada casa).
 * Sem as tabelas, tudo aqui vira no-op com um aviso no log: o fluxo da v1
 * (comprovante segurado aguardando o Wallace) segue intacto.
 */

export const STATEMENT_FILE_MAX_BYTES = 25 * 1024 * 1024;
const STATEMENT_DOWNLOAD_TIMEOUT_MS = 30000;

let statementTablesWarned = false;

function warnStatementTablesMissing(): void {
  if (statementTablesWarned) return;
  statementTablesWarned = true;
  console.warn("[WhatsApp extratos] tabelas de extrato ausentes (migrations 2026-12-19 / 2026-12-20); a conferência com extrato ficou de fora");
}

function statementLog(event: Record<string, unknown>): void {
  console.log("[WhatsApp extratos]", JSON.stringify(event));
}

/** Aceita o resultado inteiro do mysql2 ([linhas, campos]) ou só as linhas. */
function asRows(value: unknown): Array<Record<string, unknown>> {
  return mysqlRows(value);
}

/** Coluna DATE do MySQL → "YYYY-MM-DD" (o driver pode devolver Date à meia-noite local ou string). */
function dateOnly(value: unknown): string | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? storeDayOf(value.toISOString()) : null;
  const text = String(value ?? "").trim();
  const match = text.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1]! : storeDayOf(text);
}

function toIso(value: unknown): string | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (value == null) return null;
  const parsed = new Date(String(value));
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

async function downloadStatementFile(url: string): Promise<Buffer> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STATEMENT_DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`media_http_${response.status}`);
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > STATEMENT_FILE_MAX_BYTES) throw new Error("media_too_large");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > STATEMENT_FILE_MAX_BYTES) throw new Error("media_too_large");
    if (buffer.length === 0) throw new Error("media_empty");
    return buffer;
  } finally {
    clearTimeout(timeout);
  }
}

function decodeStatementText(buffer: Buffer): string {
  const utf8 = buffer.toString("utf8");
  // CSV de banco BR costuma vir em latin1; se o utf8 encheu de caractere
  // inválido, tenta latin1 pra não perder pagador/descrição.
  if (utf8.includes("\uFFFD")) {
    return new TextDecoder("iso-8859-1").decode(buffer);
  }
  return utf8;
}

// ---------------------------------------------------------------------------
// Ingestão de extrato
// ---------------------------------------------------------------------------

export type StatementIngestResult = {
  handled: boolean;
  ok?: boolean;
  skipped?: boolean;
  reason?: string;
  bank?: string | null;
  linesInserted?: number;
};

async function findStatementBySha(sha256: string): Promise<string | null> {
  const [rows] = await pool.query(
    `SELECT id FROM whatsapp_bank_statements WHERE file_sha256 = ? LIMIT 1`,
    [sha256],
  );
  const list = asRows(rows);
  return list[0] ? String(list[0].id || "") || null : null;
}

/** Linhas já guardadas que podem ser o mesmo Pix das novas (mesmo valor, dias das novas). */
async function loadStoredLinesForTwins(
  runQuery: (sql: string, params?: unknown[]) => Promise<unknown>,
  lines: StatementCreditLine[],
): Promise<StoredLineForTwin[]> {
  const amounts = [...new Set(lines.map((line) => line.amountCents).filter((cents) => cents > 0))];
  const days = lines.map((line) => line.postedDate).filter(Boolean).sort();
  if (amounts.length === 0 || days.length === 0) return [];
  const stored: StoredLineForTwin[] = [];
  for (let i = 0; i < amounts.length; i += 200) {
    const result = await runQuery(
      `SELECT dedupe_key, amount_cents, posted_date, payer_name
       FROM whatsapp_bank_statement_lines
       WHERE amount_cents IN (?) AND posted_date BETWEEN ? AND ?
       LIMIT 5000`,
      [amounts.slice(i, i + 200), days[0], days[days.length - 1]],
    );
    for (const row of asRows(result)) {
      stored.push({
        dedupeKey: String(row.dedupe_key || ""),
        amountCents: Number(row.amount_cents || 0),
        postedDate: dateOnly(row.posted_date),
        payerName: row.payer_name == null ? null : String(row.payer_name),
      });
    }
  }
  return stored;
}

/**
 * Guarda as linhas sem duplicar o mesmo Pix entre origens (CSV do grupo ×
 * Banco MCP): sob o lock "um Pix, um pedido", a linha nova que já existe
 * pela outra origem fica de fora (planLineTwins). Sem lock: com
 * requireLock devolve null (quem chama tenta de novo depois); sem, guarda
 * tudo como antes e registra no log (o extrato do grupo não se perde).
 */
export async function insertStatementLinesGuarded(
  statementId: string,
  lines: StatementCreditLine[],
  options: { requireLock?: boolean } = {},
): Promise<{ inserted: number; twins: number } | null> {
  if (lines.length === 0) return { inserted: 0, twins: 0 };
  const conn = await pool.getConnection();
  let locked = false;
  try {
    locked = await acquireStatementLineLock(conn);
    if (!locked) {
      statementLog({ result: "statement_lines_twin_check_lock_busy", statementId, required: Boolean(options.requireLock) });
      if (options.requireLock) return null;
      return { inserted: await insertStatementLinesRaw(statementId, lines), twins: 0 };
    }
    const stored = await loadStoredLinesForTwins((sql, params) => conn.query(sql, params), lines);
    const plan = planLineTwins(lines, stored);
    const inserted = await insertStatementLinesRaw(statementId, plan.insert);
    if (plan.twins.length > 0) {
      statementLog({ result: "statement_lines_twins_skipped", statementId, twins: plan.twins.length });
    }
    return { inserted, twins: plan.twins.length };
  } finally {
    if (locked) await releaseStatementLineLock(conn);
    conn.release();
  }
}

async function insertStatementLines(statementId: string, lines: StatementCreditLine[]): Promise<number> {
  const result = await insertStatementLinesGuarded(statementId, lines);
  return result?.inserted ?? 0;
}

async function insertStatementLinesRaw(statementId: string, lines: StatementCreditLine[]): Promise<number> {
  let inserted = 0;
  for (const line of lines) {
    const postedAt = line.postedAt.length > 10 ? line.postedAt.replace("T", " ") : null;
    const [result] = await pool.query(
      `INSERT IGNORE INTO whatsapp_bank_statement_lines
        (id, statement_id, dedupe_key, posted_at, posted_date, amount, amount_cents, payer_name, description, transaction_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomBytes(16).toString("hex"),
        statementId,
        line.dedupeKey.slice(0, 255),
        postedAt,
        line.postedDate,
        line.amount,
        line.amountCents,
        line.payerName,
        line.description,
        line.transactionId,
      ],
    );
    const affected = Number((result as { affectedRows?: number })?.affectedRows || 0);
    if (affected > 0) inserted += 1;
  }
  return inserted;
}

/**
 * Mesmo arquivo de extrato chegou de novo: troca as linhas que o leitor
 * antigo gerou pelas do leitor atual. Só mexe em linhas DESTE extrato que
 * nenhum comprovante usou (sem claim) e que o leitor atual não gera mais
 * (ex.: linha sem nome do pagador e com a data no lugar da descrição).
 * Linha já usada por comprovante nunca é apagada. Leitura sem nenhuma
 * linha não apaga nada.
 */
async function refreshStatementLines(
  statementId: string,
  parsed: ParsedStatementCsv,
): Promise<{ inserted: number; removed: number }> {
  if (parsed.lines.length === 0) return { inserted: 0, removed: 0 };
  const keep = new Set(parsed.lines.map((line) => line.dedupeKey.slice(0, 255)));
  const [rows] = await pool.query(
    `SELECT l.id AS id, l.dedupe_key AS dedupe_key
     FROM whatsapp_bank_statement_lines l
     LEFT JOIN whatsapp_statement_line_claims c ON c.statement_line_id = l.id
     WHERE l.statement_id = ? AND c.statement_line_id IS NULL`,
    [statementId],
  );
  const stale = asRows(rows)
    .filter((row) => !keep.has(String(row.dedupe_key || "")))
    .map((row) => String(row.id || ""))
    .filter(Boolean);
  let removed = 0;
  for (let i = 0; i < stale.length; i += 100) {
    const chunk = stale.slice(i, i + 100);
    const [result] = await pool.query(
      `DELETE FROM whatsapp_bank_statement_lines
       WHERE statement_id = ? AND id IN (?)
         AND NOT EXISTS (
           SELECT 1 FROM whatsapp_statement_line_claims c
           WHERE c.statement_line_id = whatsapp_bank_statement_lines.id
         )`,
      [statementId, chunk],
    );
    removed += mysqlAffectedRows(result);
  }
  const inserted = await insertStatementLines(statementId, parsed.lines);
  await pool.query(
    `UPDATE whatsapp_bank_statements
     SET parsed = 1,
         line_count = (SELECT COUNT(*) FROM whatsapp_bank_statement_lines WHERE statement_id = ?),
         period_start = COALESCE(?, period_start),
         period_end = COALESCE(?, period_end)
     WHERE id = ?`,
    [statementId, parsed.periodStart, parsed.periodEnd, statementId],
  );
  return { inserted, removed };
}

/**
 * Trata um extrato que chegou no grupo interno. Guarda o arquivo e as
 * linhas, e já re-conferiu os comprovantes que aguardavam extrato.
 */
export async function handleStatementInbound(
  body: unknown,
  config: ProofGroupConfig | null = proofGroupConfig(),
): Promise<StatementIngestResult> {
  if (!config) return { handled: false, skipped: true, reason: "not_configured" };
  if (config.statementSenders.length === 0) {
    return { handled: false, skipped: true, reason: "statement_senders_not_configured" };
  }
  const inbound = readStatementInbound(body);
  if (!inbound || inbound.groupId !== config.groupId) {
    return { handled: false, skipped: true, reason: "not_statement_group" };
  }
  // readStatementInbound não confere remetente; a trava é aqui: extrato
  // só vale do número do Wallace (PROOF_STATEMENT_SENDERS). Com LID numa
  // mensagem fromMe, o remetente efetivo é o número conectado (se estiver
  // na lista) — ver resolveStatementSender.
  const sender = resolveStatementSender(config, inbound);
  if (!sender) {
    statementLog({ result: "statement_sender_not_allowed", sender: phoneDigits(inbound.senderPhone) });
    return { handled: false, skipped: true, reason: "statement_sender_not_allowed" };
  }

  let file: Buffer;
  try {
    file = await downloadStatementFile(inbound.fileUrl);
  } catch (err) {
    statementLog({
      result: "statement_download_failed",
      sender: phoneDigits(sender),
      messageId: inbound.messageId,
      error: err instanceof Error ? err.message : "unknown",
    });
    return { handled: true, ok: false, reason: "statement_download_failed" };
  }
  const sha256 = crypto.createHash("sha256").update(file).digest("hex");

  try {
    const existingId = await findStatementBySha(sha256);
    if (existingId) {
      // Mesmo arquivo de novo: relê o CSV com o leitor atual. Se o leitor
      // melhorou (ex.: passou a achar o nome do pagador), as linhas desse
      // extrato são atualizadas; senão, nada muda. A varredura é barata e
      // pode destravar pendentes.
      const reparsed = inbound.kind === "csv"
        ? parseStatementCsv(decodeStatementText(file), inbound.fileName)
        : null;
      const refreshed = reparsed ? await refreshStatementLines(existingId, reparsed) : null;
      statementLog({
        result: "statement_file_duplicate",
        sha256,
        statementId: existingId,
        ...(refreshed ? { linesInserted: refreshed.inserted, linesRemoved: refreshed.removed } : {}),
      });
      await sweepAwaitingStatementChecks(50).catch(() => undefined);
      // Reenvio também concilia: pedido criado depois do primeiro envio, ou
      // depósito desfeito no admin, pode ganhar o "Depósito confirmado 100%".
      await applyGroupStatementDeposits(reparsed);
      return { handled: true, ok: true, reason: "statement_file_duplicate", linesInserted: refreshed?.inserted ?? 0 };
    }

    const parsed = inbound.kind === "csv"
      ? parseStatementCsv(decodeStatementText(file), inbound.fileName)
      : null;
    const bank = parsed?.bank ?? detectStatementBank(inbound.fileName);

    let storageRef: string | null = null;
    if (isR2Configured()) {
      const extension = inbound.kind === "pdf" ? "pdf" : "csv";
      const key = `uploads/payment-proofs/statements/${sha256}.${extension}`;
      try {
        await putR2ObjectPrivate(key, file);
        storageRef = `r2:${key}`;
      } catch (err) {
        statementLog({
          result: "statement_storage_failed",
          sha256,
          error: err instanceof Error ? err.message.slice(0, 160) : "unknown",
        });
      }
    }

    const statementId = crypto.randomBytes(16).toString("hex");
    await pool.query(
      `INSERT INTO whatsapp_bank_statements
        (id, source, sender_phone, sender_name, file_name, mime_type, file_sha256, storage_ref, bank, parsed, line_count, period_start, period_end)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        statementId,
        PROOF_GROUP_SOURCE,
        phoneDigits(sender),
        inbound.senderName || null,
        inbound.fileName || null,
        inbound.mimeType || null,
        sha256,
        storageRef,
        bank,
        parsed ? 1 : 0,
        0,
        parsed?.periodStart ?? null,
        parsed?.periodEnd ?? null,
      ],
    );

    let linesInserted = 0;
    if (parsed && parsed.lines.length > 0) {
      linesInserted = await insertStatementLines(statementId, parsed.lines);
      await pool.query(
        `UPDATE whatsapp_bank_statements SET line_count = ? WHERE id = ?`,
        [linesInserted, statementId],
      );
    }

    statementLog({
      result: parsed ? "statement_ingested" : "statement_stored_unparsed",
      statementId,
      sha256,
      bank,
      kind: inbound.kind,
      fileName: inbound.fileName || null,
      linesFound: parsed?.lines.length ?? 0,
      linesInserted,
      linesSkipped: parsed?.skipped ?? 0,
      sender: phoneDigits(sender),
      messageId: inbound.messageId,
    });

    // Extrato novo pode cobrir comprovantes que estavam aguardando.
    const sweep = await sweepAwaitingStatementChecks(50).catch(() => ({ checked: 0, matched: 0 }));
    if (sweep.matched > 0) {
      statementLog({ result: "statement_sweep_after_ingest", ...sweep });
    }

    // Mesmo que "Aplicar só 100%" da Conciliação: grava Depósito confirmado
    // 100% nos pedidos da Yuri com nome igual no extrato. Não marca pago.
    await applyGroupStatementDeposits(parsed);

    return { handled: true, ok: true, reason: parsed ? "statement_ingested" : "statement_stored_unparsed", bank, linesInserted };
  } catch (err) {
    if (isMissingSchemaError(err)) {
      warnStatementTablesMissing();
      return { handled: true, ok: false, reason: "statement_tables_missing" };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Casamento comprovante × extrato
// ---------------------------------------------------------------------------

type ProofCheckRow = {
  id: string;
  orderId: string;
  orderNumber: number | null;
  proofSha256: string;
  status: string;
  createdAt: string | null;
};

type OrderForStatement = {
  id: string;
  /** Status do pedido (na Ka, o do retrato salvo quando o comprovante chegou). */
  status: string;
  totalCents: number;
  createdAt: string | null;
  customerName: string | null;
};

async function loadOrderForStatement(orderId: string): Promise<OrderForStatement | null> {
  // Pedido da Ka: vem do retrato salvo quando o comprovante chegou.
  if (isKaOrderRef(orderId)) {
    const external = await loadExternalProofOrder(orderId);
    if (!external) return null;
    return {
      id: external.orderRef,
      status: external.status,
      totalCents: external.totalCents,
      createdAt: external.createdAt,
      customerName: external.clientName,
    };
  }
  const [rows] = await pool.query(
    `SELECT id, status, total, created_at, client_name FROM orders WHERE id = ? LIMIT 1`,
    [orderId],
  );
  const row = asRows(rows)[0];
  if (!row) return null;
  const total = Number(row.total);
  return {
    id: String(row.id || ""),
    status: String(row.status || ""),
    totalCents: Number.isFinite(total) ? Math.round(total * 100) : 0,
    createdAt: toIso(row.created_at),
    customerName: row.client_name == null ? null : String(row.client_name),
  };
}

/**
 * Linhas de crédito com o valor do pedido, com a marca de "já usada" por
 * outro comprovante (whatsapp_statement_line_claims, migration 2026-12-20).
 * Sem a tabela de claims, a consulta falha como schema ausente e o
 * casamento fica desligado — nunca casa sem a trava de linha única.
 */
async function loadCandidateLines(amountCents: number): Promise<StatementLineCandidate[]> {
  if (!(amountCents > 0)) return [];
  const [rows] = await pool.query(
    `SELECT l.id AS line_id, l.statement_id AS statement_id, l.posted_at AS posted_at,
            l.posted_date AS posted_date, l.amount_cents AS amount_cents,
            l.transaction_id AS transaction_id, l.payer_name AS payer_name, l.dedupe_key AS dedupe_key,
            s.bank AS bank, c.statement_line_id AS claimed_line
     FROM whatsapp_bank_statement_lines l
     JOIN whatsapp_bank_statements s ON s.id = l.statement_id
     LEFT JOIN whatsapp_statement_line_claims c ON c.statement_line_id = l.id
     WHERE l.amount_cents = ?
     ORDER BY l.posted_date ASC
     LIMIT 200`,
    [amountCents],
  );
  return asRows(rows).map((row) => {
    const postedDate = dateOnly(row.posted_date);
    // Sem hora no extrato (ex.: Inter), a linha vale do começo do dia do banco (Brasília).
    const postedAt = toIso(row.posted_at) || (postedDate ? `${postedDate}T00:00:00-03:00` : "");
    return {
      id: String(row.line_id || "") || null,
      statementId: String(row.statement_id || "") || null,
      bank: row.bank == null ? null : String(row.bank),
      postedAt,
      postedDate,
      amountCents: Number(row.amount_cents || 0),
      transactionId: row.transaction_id == null ? null : String(row.transaction_id),
      payerName: row.payer_name == null ? null : String(row.payer_name),
      claimed: row.claimed_line != null,
      dedupeKey: row.dedupe_key == null ? null : String(row.dedupe_key),
    };
  });
}

/**
 * Outros comprovantes ainda em aberto (aguardando extrato ou em
 * conferência manual) de pedidos com o mesmo valor: podem disputar a
 * mesma linha do extrato.
 */
async function loadCompetitors(check: ProofCheckRow, amountCents: number): Promise<StatementCompetitor[]> {
  const [rows] = await pool.query(
    `SELECT c.created_at AS check_created_at, o.created_at AS order_created_at, o.client_name AS client_name
     FROM whatsapp_proof_statement_checks c
     JOIN orders o ON o.id = c.order_id
     WHERE c.status IN ('awaiting_statement', 'needs_review')
       AND c.id <> ?
       AND c.order_id <> ?
       AND ROUND(o.total * 100) = ?
     LIMIT 200`,
    [check.id, check.orderId, amountCents],
  );
  const competitorRows = [...asRows(rows), ...(await loadKaCompetitorRows(check, amountCents))];
  const competitors: StatementCompetitor[] = [];
  for (const row of competitorRows) {
    const orderCreatedAt = toIso(row.order_created_at);
    const checkCreatedAt = toIso(row.check_created_at) || orderCreatedAt;
    if (!orderCreatedAt && !checkCreatedAt) continue;
    const window = statementMatchWindow(orderCreatedAt || checkCreatedAt!, checkCreatedAt || orderCreatedAt!);
    competitors.push({
      windowStart: window.windowStart,
      windowEnd: window.windowEnd,
      customerName: row.client_name == null ? null : String(row.client_name),
    });
  }
  return competitors;
}

/** Concorrentes da Ka (mesma regra, retrato salvo no lugar de orders). Sem a tabela, nenhum. */
async function loadKaCompetitorRows(check: ProofCheckRow, amountCents: number): Promise<Array<Record<string, unknown>>> {
  try {
    const [rows] = await pool.query(
      `SELECT c.created_at AS check_created_at, x.order_created_at AS order_created_at, x.client_name AS client_name
       FROM whatsapp_proof_statement_checks c
       JOIN whatsapp_proof_external_orders x ON x.order_ref = c.order_id
       WHERE c.status IN ('awaiting_statement', 'needs_review')
         AND c.id <> ?
         AND c.order_id <> ?
         AND ROUND(x.total * 100) = ?
       LIMIT 200`,
      [check.id, check.orderId, amountCents],
    );
    return asRows(rows);
  } catch (err) {
    if (isMissingSchemaError(err)) return [];
    throw err;
  }
}

/** Atividade do pedido só existe na Yuri; pedido da Ka ("ka:<id>") fica com a nota na pendência. */
async function recordStatementActivity(input: Parameters<typeof recordOrderActivity>[0]): Promise<void> {
  if (isKaOrderRef(input.orderId)) return;
  await recordOrderActivity(input).catch(() => undefined);
}

async function appendHoldStatementNote(orderId: string, note: string): Promise<void> {
  try {
    await pool.query(
      `UPDATE order_payment_holds
       SET message = LEFT(CONCAT(COALESCE(message, ''), ' ', ?), 2000)
       WHERE order_id = ? AND status = 'held'`,
      [note, orderId],
    );
  } catch (err) {
    if (isMissingSchemaError(err)) return;
    throw err;
  }
}

function formatBrDay(day: string | null): string {
  const match = String(day || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : "data não informada";
}

function formatBrl(amountCents: number): string {
  return `R$ ${(amountCents / 100).toFixed(2).replace(".", ",")}`;
}

function isDuplicateKeyError(err: unknown): boolean {
  const record = err as { code?: string; message?: string };
  return record?.code === "ER_DUP_ENTRY" || /duplicate entry/i.test(String(record?.message || ""));
}

/**
 * Reserva a linha do extrato pra este comprovante e marca o check como
 * "matched", numa transação: o check precisa ainda estar aguardando
 * (FOR UPDATE) e a linha não pode ter claim (PRIMARY KEY em
 * statement_line_id). Dois comprovantes nunca levam a mesma linha, nem
 * com chegada simultânea. Devolve false se perdeu a disputa.
 */
async function claimLineAndMarkMatched(check: ProofCheckRow, line: StatementLineCandidate, detail: string): Promise<boolean> {
  if (!line.id) return false;
  const conn = await pool.getConnection();
  // Mesmo lock do "Depósito confirmado 100%" do extrato do grupo: com ele na
  // mão, nenhum dos dois lados grava a mesma linha pra pedidos diferentes.
  let locked = false;
  try {
    locked = await acquireStatementLineLock(conn);
    if (!locked) return false;
    await conn.beginTransaction();
    const [rows] = await conn.query(
      `SELECT status FROM whatsapp_proof_statement_checks WHERE id = ? FOR UPDATE`,
      [check.id],
    );
    const current = asRows(rows)[0];
    if (!current || String(current.status || "") !== "awaiting_statement") {
      await conn.rollback();
      return false;
    }
    // O Pix desta linha já virou depósito de OUTRO pedido? Então não reserva
    // (a próxima varredura passa o comprovante pra conferência manual).
    const deposits = await loadAppliedDepositsByAmount((sql, params) => conn.query(sql, params), line.amountCents);
    if (depositOfLineOnOtherOrder(line, check.orderId, deposits)) {
      await conn.rollback();
      statementLog({ result: "proof_statement_line_is_other_order_deposit", orderId: check.orderId, lineId: line.id });
      return false;
    }
    try {
      await conn.query(
        `INSERT INTO whatsapp_statement_line_claims (statement_line_id, check_id, order_id)
         VALUES (?, ?, ?)`,
        [line.id, check.id, check.orderId],
      );
    } catch (err) {
      await conn.rollback();
      if (isDuplicateKeyError(err)) return false;
      throw err;
    }
    await conn.query(
      `UPDATE whatsapp_proof_statement_checks
       SET status = 'matched', statement_id = ?, statement_line_id = ?, bank = ?, detail = ?
       WHERE id = ? AND status = 'awaiting_statement'`,
      [line.statementId ?? null, line.id, line.bank ?? null, detail.slice(0, 512), check.id],
    );
    await conn.commit();
    return true;
  } catch (err) {
    await conn.rollback().catch(() => undefined);
    throw err;
  } finally {
    if (locked) await releaseStatementLineLock(conn);
    conn.release();
  }
}

/** Passa o check pra conferência manual (uma vez só, sem reservar linha). */
async function markNeedsReview(check: ProofCheckRow, detail: string): Promise<boolean> {
  const [result] = await pool.query(
    `UPDATE whatsapp_proof_statement_checks
     SET status = 'needs_review', detail = ?
     WHERE id = ? AND status = 'awaiting_statement'`,
    [detail.slice(0, 512), check.id],
  );
  return mysqlAffectedRows(result) > 0;
}

export const REVIEW_REASON_TEXT: Record<StatementReviewReason, string> = {
  multiple_lines: "há mais de um Pix desse valor com o nome do cliente no mesmo dia",
  payer_missing: "o extrato não traz o nome do pagador",
  payer_mismatch: "nenhum Pix desse valor no extrato tem o nome do cliente do pedido",
  competing_order: "outro pedido do mesmo valor e mesmo nome também aguarda esse Pix",
  not_in_statement: "o extrato que cobre o dia do comprovante não tem Pix livre desse valor",
  deposit_other_order: "o Pix com o nome do cliente já está como depósito confirmado de outro pedido (mesmo comprovante em dois pedidos?)",
};

const NOT_FOUND_NOTICE_MAX_AGE_MS = 3 * 86_400_000;

function isRecentProof(createdAt: string | null, now = Date.now()): boolean {
  const at = Date.parse(String(createdAt || ""));
  return Number.isFinite(at) && now - at <= NOT_FOUND_NOTICE_MAX_AGE_MS;
}

/** Pedido já pago de fato: o comprovante do grupo só precisa bater com o extrato pra sair da tela. */
const PAID_ORDER_STATUSES = new Set(["paid", "completed"]);

/**
 * Algum extrato lido (CSV) chegou DEPOIS deste comprovante e cobre o dia
 * dele. Só aí "não achei o Pix" vira conferência manual; antes disso o
 * comprovante segue aguardando, sem card no admin.
 */
async function statementCoversProof(check: ProofCheckRow): Promise<boolean> {
  const proofDay = storeDayOf(check.createdAt);
  if (!proofDay) return false;
  const [rows] = await pool.query(
    `SELECT s.period_start AS period_start, s.period_end AS period_end
     FROM whatsapp_bank_statements s
     WHERE s.parsed = 1
       AND s.period_start IS NOT NULL
       AND s.period_end IS NOT NULL
       AND s.created_at >= (SELECT c.created_at FROM whatsapp_proof_statement_checks c WHERE c.id = ?)
     ORDER BY s.created_at DESC
     LIMIT 50`,
    [check.id],
  );
  return asRows(rows).some((row) =>
    statementCoversDay({ periodStart: dateOnly(row.period_start), periodEnd: dateOnly(row.period_end) }, proofDay));
}

/**
 * Fecha, sem marcar nada como pago, o aviso de comprovante do grupo de um
 * pedido que já estava pago e cujo Pix o extrato confirmou. Só mexe em
 * pendência do grupo (source whatsapp_group) que não é comprovante repetido.
 */
async function closeConfirmedPaidProofHold(orderId: string): Promise<number> {
  try {
    const [result] = await pool.query(
      `UPDATE order_payment_holds
       SET status = 'released', released_at = CURRENT_TIMESTAMP, released_by = ?
       WHERE order_id = ? AND status = 'held' AND source = ? AND other_order_id IS NULL`,
      ["extrato (pedido já pago)", orderId, PROOF_GROUP_SOURCE],
    );
    return mysqlAffectedRows(result);
  } catch (err) {
    if (isMissingSchemaError(err)) return 0;
    throw err;
  }
}

async function sendGroupNotice(message: string, event: Record<string, unknown>): Promise<void> {
  const config = proofGroupConfig();
  if (!config?.replyEnabled) return;
  const destination = proofGroupChatId(config);
  const sent = await sendZapiMessage({
    instance: "main",
    phone: destination,
    kind: "text",
    message,
  }).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : "send_threw" }));
  statementLog({
    ...event,
    sent: sent.ok,
    destination,
    ...(sent.ok ? {} : { error: sent.error ?? "unknown" }),
  });
}

type AttemptResult = "matched" | "needs_review" | "none";

/**
 * Tenta decidir um check pendente contra a base de extratos. Casa só com
 * linha única e livre (ver decideStatementMatch); dúvida vira conferência
 * manual. Anota no hold e na atividade do pedido. Nunca marca pago.
 */
async function attemptStatementMatch(check: ProofCheckRow): Promise<AttemptResult> {
  const order = await loadOrderForStatement(check.orderId);
  if (!order || !order.createdAt) return "none";
  const lines = await loadCandidateLines(order.totalCents);
  let decision: ReturnType<typeof decideStatementMatch> = { kind: "none" };
  if (lines.length > 0) {
    const window = statementMatchWindow(order.createdAt, check.createdAt || order.createdAt);
    const competitors = await loadCompetitors(check, order.totalCents);
    // Linha cujo Pix já é depósito de outro pedido não dá ✅ (um Pix, um pedido).
    const deposits = await loadAppliedDepositsByAmount((sql, params) => pool.query(sql, params), order.totalCents);
    decision = decideStatementMatchWithDeposits(
      {
        amountCents: order.totalCents,
        windowStart: window.windowStart,
        windowEnd: window.windowEnd,
        customerName: order.customerName,
        proofAt: check.createdAt,
      },
      lines,
      competitors,
      check.orderId,
      deposits,
    );
  }
  if (decision.kind === "none") {
    // Sem Pix livre desse valor. Só vira conferência manual (e aparece no
    // admin) quando já chegou um extrato que cobre o dia do comprovante.
    if (!(order.totalCents > 0) || !(await statementCoversProof(check))) return "none";
    decision = { kind: "needs_review", reason: "not_in_statement", lineCount: 0 };
  }

  if (decision.kind === "needs_review") {
    const detail = decision.reason === "not_in_statement"
      ? `Pix de ${formatBrl(order.totalCents)} não apareceu no extrato. Precisa de conferência manual: ${REVIEW_REASON_TEXT[decision.reason]}.`
      : `Pix de ${formatBrl(order.totalCents)} no extrato, mas precisa de conferência manual: ${REVIEW_REASON_TEXT[decision.reason]}.`;
    if (!(await markNeedsReview(check, detail))) return "none";
    await appendHoldStatementNote(check.orderId, `Extrato: ${detail}`);
    await recordStatementActivity({
      orderId: check.orderId,
      type: "status",
      label: "Comprovante: extrato pede conferência manual",
      actorType: "webhook",
      actorName: "Extrato (grupo)",
      detail,
    }).catch(() => undefined);
    statementLog({
      result: "proof_statement_needs_review",
      orderId: check.orderId,
      orderNumber: check.orderNumber,
      reason: decision.reason,
      lineCount: decision.lineCount,
    });
    // Aviso no grupo uma vez só, na transição pra "needs_review". Sem ✅.
    // "Pix não apareceu" só avisa comprovante recente: na primeira leitura
    // depois desta regra, comprovantes antigos que ficaram aguardando não
    // enchem o grupo de avisos (o card no admin aparece do mesmo jeito).
    const store = storeOfOrderRef(check.orderId);
    const notFound = decision.reason === "not_in_statement";
    if (!notFound || isRecentProof(check.createdAt)) {
      const notice = notFound
        ? proofStatementNotFoundMessage(check.orderNumber, store)
        : proofStatementReviewMessage(check.orderNumber, store);
      await sendGroupNotice(notice, {
        result: "group_reply_statement_review",
        orderNumber: check.orderNumber,
      });
    }
    return "needs_review";
  }

  const line = decision.line;
  const postedDate = formatBrDay(statementLineDay(line));
  const detail = `Pix de ${formatBrl(order.totalCents)} localizado no extrato${line.bank ? ` (${line.bank})` : ""} em ${postedDate}, pagador com o nome do cliente — pronto pra aprovação do Wallace.`;
  if (!(await claimLineAndMarkMatched(check, line, detail))) {
    // Perdeu a disputa pela linha (outro comprovante levou antes) ou o
    // check já mudou: segue como está, a próxima varredura reavalia.
    statementLog({ result: "proof_statement_claim_lost", orderId: check.orderId, orderNumber: check.orderNumber, lineId: line.id });
    return "none";
  }
  await appendHoldStatementNote(check.orderId, `Extrato: ${detail}`);
  // Pedido que já estava pago: o extrato confirmou o Pix, então o aviso do
  // grupo sai da tela sozinho. Não marca nada como pago (já estava).
  if (PAID_ORDER_STATUSES.has(String(order.status || "").trim().toLowerCase())) {
    const closed = await closeConfirmedPaidProofHold(check.orderId);
    statementLog({ result: "proof_hold_closed_already_paid", orderId: check.orderId, orderNumber: check.orderNumber, closed });
  }
  await recordStatementActivity({
    orderId: check.orderId,
    type: "status",
    label: "Comprovante casou com o extrato",
    actorType: "webhook",
    actorName: "Extrato (grupo)",
    detail,
  }).catch(() => undefined);
  statementLog({
    result: "proof_statement_matched",
    orderId: check.orderId,
    orderNumber: check.orderNumber,
    bank: line.bank,
    lineId: line.id,
  });
  // Etapa 2 no grupo (só com a flag de respostas ligada): sai uma única
  // vez, na transição pra "matched" — e só pra linha única, livre e com o
  // nome do cliente. Falha no envio não desfaz o casamento. A mensagem
  // confirma a conferência com o extrato, nunca o pagamento.
  await sendGroupNotice(proofStatementMatchedMessage(check.orderNumber, storeOfOrderRef(check.orderId)), {
    result: "group_reply_statement_matched",
    orderNumber: check.orderNumber,
  });
  return "matched";
}

/**
 * Registra a conferência de extrato de um comprovante recém-segurado e já
 * tenta o casamento com a base acumulada. Chamado pelo handler da v1 no
 * caminho "pendente de aprovação" e no de pedido que não aguarda mais
 * pagamento (ex.: já pago). Nunca pra comprovante repetido. Falha aqui nunca derruba o fluxo do
 * comprovante: sem as tabelas, é no-op com um aviso no log.
 */
export async function registerProofStatementCheck(input: {
  orderId: string;
  orderNumber: number | null;
  proofSha256: string;
}): Promise<{ status: "matched" | "needs_review" | "awaiting_statement" | "unavailable" }> {
  try {
    const checkId = crypto.randomBytes(16).toString("hex");
    await pool.query(
      `INSERT INTO whatsapp_proof_statement_checks (id, order_id, order_number, proof_sha256, status)
       VALUES (?, ?, ?, ?, 'awaiting_statement')
       ON DUPLICATE KEY UPDATE order_number = VALUES(order_number)`,
      [checkId, input.orderId, input.orderNumber, input.proofSha256],
    );
    const [rows] = await pool.query(
      `SELECT id, order_id, order_number, proof_sha256, status, created_at
       FROM whatsapp_proof_statement_checks
       WHERE order_id = ? AND proof_sha256 = ?
       LIMIT 1`,
      [input.orderId, input.proofSha256],
    );
    const row = asRows(rows)[0];
    if (!row) return { status: "unavailable" };
    const check: ProofCheckRow = {
      id: String(row.id || ""),
      orderId: String(row.order_id || ""),
      orderNumber: row.order_number == null ? null : Number(row.order_number),
      proofSha256: String(row.proof_sha256 || ""),
      status: String(row.status || ""),
      createdAt: toIso(row.created_at),
    };
    if (check.status === "matched") return { status: "matched" };
    if (check.status === "needs_review") return { status: "needs_review" };
    const outcome = await attemptStatementMatch(check);
    if (outcome === "needs_review") return { status: "needs_review" };
    if (outcome !== "matched") {
      await appendHoldStatementNote(
        input.orderId,
        "Extrato: aguardando — o Pix ainda não apareceu nos extratos recebidos no grupo.",
      );
      return { status: "awaiting_statement" };
    }
    return { status: "matched" };
  } catch (err) {
    if (isMissingSchemaError(err)) {
      warnStatementTablesMissing();
      return { status: "unavailable" };
    }
    statementLog({
      result: "proof_statement_check_failed",
      orderId: input.orderId,
      error: err instanceof Error ? err.message.slice(0, 160) : "unknown",
    });
    return { status: "unavailable" };
  }
}

/**
 * Varredura dos comprovantes "aguardando extrato" contra a base acumulada.
 * Roda na chegada de extrato novo e de hora em hora (job). Só atualiza o
 * estado da conferência — nunca confirma pagamento.
 */
export async function sweepAwaitingStatementChecks(limit = 50): Promise<{ checked: number; matched: number }> {
  const batch = Math.max(1, Math.min(200, Math.floor(limit) || 50));
  try {
    const [rows] = await pool.query(
      `SELECT id, order_id, order_number, proof_sha256, status, created_at
       FROM whatsapp_proof_statement_checks
       WHERE status = 'awaiting_statement'
       ORDER BY created_at ASC
       LIMIT ${batch}`,
    );
    const checks: ProofCheckRow[] = asRows(rows).map((row) => ({
      id: String(row.id || ""),
      orderId: String(row.order_id || ""),
      orderNumber: row.order_number == null ? null : Number(row.order_number),
      proofSha256: String(row.proof_sha256 || ""),
      status: String(row.status || ""),
      createdAt: toIso(row.created_at),
    }));
    let matched = 0;
    for (const check of checks) {
      if ((await attemptStatementMatch(check)) === "matched") matched += 1;
    }
    return { checked: checks.length, matched };
  } catch (err) {
    if (isMissingSchemaError(err)) {
      warnStatementTablesMissing();
      return { checked: 0, matched: 0 };
    }
    throw err;
  }
}
