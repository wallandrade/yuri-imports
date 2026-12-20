import crypto from "crypto";
import { pool } from "@workspace/db";
import { isMissingSchemaError } from "./admin-user-access";
import { recordOrderActivity } from "./order-activity";
import { isR2Configured, putR2ObjectPrivate } from "./r2";
import { phoneDigits, phonesMatch } from "./whatsapp-group-moderation";
import {
  PROOF_GROUP_SOURCE,
  proofGroupChatId,
  proofGroupConfig,
  proofStatementMatchedMessage,
  type ProofGroupConfig,
} from "./whatsapp-proof-group";
import { sendZapiMessage } from "./zapi-client";
import {
  detectStatementBank,
  matchStatementLine,
  parseStatementCsv,
  readStatementInbound,
  statementMatchWindow,
  type StatementCreditLine,
  type StatementLineCandidate,
} from "./whatsapp-statement";

/**
 * Lado com banco dos extratos do grupo interno (v2 dos comprovantes).
 *
 * - Ingestão: extrato (PDF/CSV) que o Wallace manda no grupo é baixado na
 *   hora, guardado (R2 privado, quando configurado) e registrado em
 *   whatsapp_bank_statements; os créditos Pix do CSV viram linhas em
 *   whatsapp_bank_statement_lines, deduplicadas e ACUMULATIVAS (nada é
 *   apagado; extrato repetido ou sobreposto não duplica linha).
 * - Casamento: cada comprovante pendente ganha uma linha em
 *   whatsapp_proof_statement_checks. Casa quando o Pix aparece na base
 *   (ID da transação, ou valor exato + janela de data). O resultado é
 *   anotado no hold do pedido e na atividade — NUNCA marca pago sozinho.
 * - Varredura: `sweepAwaitingStatementChecks` re-conferiu os pendentes
 *   "aguardando extrato" contra a base acumulada. Roda na chegada de
 *   extrato novo e de hora em hora (whatsapp-statement-job.ts).
 *
 * Tabelas da migration scripts/migrations/2026-12-19-comprovantes-extratos.sql.
 * Sem as tabelas, tudo aqui vira no-op com um aviso no log: o fluxo da v1
 * (comprovante segurado aguardando o Wallace) segue intacto.
 */

export const STATEMENT_FILE_MAX_BYTES = 25 * 1024 * 1024;
const STATEMENT_DOWNLOAD_TIMEOUT_MS = 30000;

let statementTablesWarned = false;

function warnStatementTablesMissing(): void {
  if (statementTablesWarned) return;
  statementTablesWarned = true;
  console.warn("[WhatsApp extratos] tabelas de extrato ausentes (migration 2026-12-19); a conferência com extrato ficou de fora");
}

function statementLog(event: Record<string, unknown>): void {
  console.log("[WhatsApp extratos]", JSON.stringify(event));
}

function asRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value as Array<Record<string, unknown>> : [];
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

async function insertStatementLines(statementId: string, lines: StatementCreditLine[]): Promise<number> {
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
  // só vale do número do Wallace (PROOF_STATEMENT_SENDERS).
  if (!config.statementSenders.some((phone) => phonesMatch(phone, inbound.senderPhone))) {
    statementLog({ result: "statement_sender_not_allowed", sender: phoneDigits(inbound.senderPhone) });
    return { handled: false, skipped: true, reason: "statement_sender_not_allowed" };
  }

  let file: Buffer;
  try {
    file = await downloadStatementFile(inbound.fileUrl);
  } catch (err) {
    statementLog({
      result: "statement_download_failed",
      sender: phoneDigits(inbound.senderPhone),
      messageId: inbound.messageId,
      error: err instanceof Error ? err.message : "unknown",
    });
    return { handled: true, ok: false, reason: "statement_download_failed" };
  }
  const sha256 = crypto.createHash("sha256").update(file).digest("hex");

  try {
    const existingId = await findStatementBySha(sha256);
    if (existingId) {
      statementLog({ result: "statement_file_duplicate", sha256, statementId: existingId });
      // Mesmo arquivo de novo: nada a inserir, mas a varredura é barata e
      // pode destravar pendentes se algo mudou.
      await sweepAwaitingStatementChecks(50).catch(() => undefined);
      return { handled: true, ok: true, reason: "statement_file_duplicate", linesInserted: 0 };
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
        phoneDigits(inbound.senderPhone),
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
      sender: phoneDigits(inbound.senderPhone),
      messageId: inbound.messageId,
    });

    // Extrato novo pode cobrir comprovantes que estavam aguardando.
    const sweep = await sweepAwaitingStatementChecks(50).catch(() => ({ checked: 0, matched: 0 }));
    if (sweep.matched > 0) {
      statementLog({ result: "statement_sweep_after_ingest", ...sweep });
    }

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
  totalCents: number;
  createdAt: string | null;
};

async function loadOrderForStatement(orderId: string): Promise<OrderForStatement | null> {
  const [rows] = await pool.query(
    `SELECT id, total, created_at FROM orders WHERE id = ? LIMIT 1`,
    [orderId],
  );
  const row = asRows(rows)[0];
  if (!row) return null;
  const total = Number(row.total);
  return {
    id: String(row.id || ""),
    totalCents: Number.isFinite(total) ? Math.round(total * 100) : 0,
    createdAt: toIso(row.created_at),
  };
}

async function loadCandidateLines(input: { amountCents: number; transactionId?: string | null }): Promise<StatementLineCandidate[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (input.transactionId) {
    clauses.push("l.transaction_id = ?");
    params.push(input.transactionId);
  }
  if (input.amountCents > 0) {
    clauses.push("l.amount_cents = ?");
    params.push(input.amountCents);
  }
  if (clauses.length === 0) return [];
  const [rows] = await pool.query(
    `SELECT l.id AS line_id, l.statement_id AS statement_id, l.posted_at AS posted_at,
            l.posted_date AS posted_date, l.amount_cents AS amount_cents,
            l.transaction_id AS transaction_id, l.payer_name AS payer_name,
            s.bank AS bank
     FROM whatsapp_bank_statement_lines l
     JOIN whatsapp_bank_statements s ON s.id = l.statement_id
     WHERE ${clauses.join(" OR ")}
     ORDER BY l.posted_date ASC
     LIMIT 200`,
    params,
  );
  return asRows(rows).map((row) => {
    const postedAt = toIso(row.posted_at) || String(row.posted_date || "");
    return {
      id: String(row.line_id || "") || null,
      statementId: String(row.statement_id || "") || null,
      bank: row.bank == null ? null : String(row.bank),
      postedAt,
      amountCents: Number(row.amount_cents || 0),
      transactionId: row.transaction_id == null ? null : String(row.transaction_id),
      payerName: row.payer_name == null ? null : String(row.payer_name),
    };
  });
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

function formatBrl(amountCents: number): string {
  return `R$ ${(amountCents / 100).toFixed(2).replace(".", ",")}`;
}

/**
 * Tenta casar um check pendente com a base de extratos. Se casar, atualiza
 * o check, anota no hold e na atividade do pedido. Nunca marca pago.
 * Retorna true se casou nesta tentativa.
 */
async function attemptStatementMatch(check: ProofCheckRow): Promise<boolean> {
  const order = await loadOrderForStatement(check.orderId);
  if (!order || !order.createdAt) return false;
  const lines = await loadCandidateLines({ amountCents: order.totalCents });
  if (lines.length === 0) return false;
  const window = statementMatchWindow(order.createdAt, check.createdAt || order.createdAt);
  const match = matchStatementLine(
    { amountCents: order.totalCents, windowStart: window.windowStart, windowEnd: window.windowEnd },
    lines,
  );
  if (!match) return false;

  const postedDate = match.line.postedAt.slice(0, 10);
  const detail = `Pix de ${formatBrl(order.totalCents)} localizado no extrato${match.line.bank ? ` (${match.line.bank})` : ""} em ${postedDate} — pronto pra aprovação do Wallace.`;
  await pool.query(
    `UPDATE whatsapp_proof_statement_checks
     SET status = 'matched', statement_id = ?, statement_line_id = ?, bank = ?, detail = ?
     WHERE id = ?`,
    [match.line.statementId ?? null, match.line.id ?? null, match.line.bank ?? null, detail, check.id],
  );
  await appendHoldStatementNote(check.orderId, `Extrato: ${detail}`);
  await recordOrderActivity({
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
    bank: match.line.bank,
    kind: match.kind,
    lineId: match.line.id,
  });
  // Etapa 2 no grupo (só com a flag de respostas ligada): esta função só
  // roda pra check pendente, então o aviso sai uma única vez, na transição
  // pra "matched" — vale pra chegada do comprovante, pra chegada de extrato
  // novo e pra varredura horária. Falha no envio não desfaz o casamento.
  // A mensagem confirma a conferência com o extrato, nunca o pagamento.
  const config = proofGroupConfig();
  if (config?.replyEnabled) {
    const destination = proofGroupChatId(config);
    const sent = await sendZapiMessage({
      instance: "main",
      phone: destination,
      kind: "text",
      message: proofStatementMatchedMessage(check.orderNumber),
    }).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : "send_threw" }));
    statementLog({
      result: "group_reply_statement_matched",
      orderNumber: check.orderNumber,
      sent: sent.ok,
      destination,
      ...(sent.ok ? {} : { error: sent.error ?? "unknown" }),
    });
  }
  return true;
}

/**
 * Registra a conferência de extrato de um comprovante recém-segurado e já
 * tenta o casamento com a base acumulada. Chamado pelo handler da v1 só
 * no caminho "pendente de aprovação". Falha aqui nunca derruba o fluxo do
 * comprovante: sem as tabelas, é no-op com um aviso no log.
 */
export async function registerProofStatementCheck(input: {
  orderId: string;
  orderNumber: number | null;
  proofSha256: string;
}): Promise<{ status: "matched" | "awaiting_statement" | "unavailable" }> {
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
    const matched = await attemptStatementMatch(check);
    if (!matched) {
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
      if (await attemptStatementMatch(check)) matched += 1;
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
