import crypto from "crypto";

import { BANCO_MCP_LINE_PREFIX } from "./group-statement-deposits";
import { extractPayerFromDescription, type ParsedStatementCsv, type StatementCreditLine } from "./whatsapp-statement";

/**
 * Pix recebidos lidos direto da conta Inter (PF) pelo Banco MCP (mcp.ai,
 * Open Finance via Pluggy). Só a parte sem banco de dados e sem rede.
 *
 * Os Pix viram linhas do mesmo formato do extrato CSV do grupo e seguem o
 * MESMO caminho: conferência dos comprovantes (✅ / card de PIX segurado) e
 * "Depósito confirmado 100%" (com o CPF do pagador valendo 100% quando bate
 * com o CPF do pedido). NUNCA marca pedido como pago.
 *
 * Desligado sem BANCO_MCP_API_KEY (ou com BANCO_MCP_PIX=0).
 */

export const BANCO_MCP_API_BASE = "https://api.mcp.ai/api/openfinance";
export const BANCO_MCP_STATEMENT_SOURCE = "banco_mcp";
export const BANCO_MCP_BANK_LABEL = "inter_banco_mcp";

// Leitura a cada 1 min (o Pix leva ~3 min pra aparecer no Banco MCP). Cada
// leitura faz 3–4 chamadas; o limite do Banco MCP é 2 chamadas/s.
const MIN_INTERVAL_MS = 60 * 1000;
const DEFAULT_INTERVAL_MS = 60 * 1000;

export type BancoMcpConfig = {
  apiKey: string;
  /** Conta (account_id) fixa; sem ela, a conta BANK do Inter é achada sozinha. */
  accountId: string | null;
  intervalMs: number;
  lookbackDays: number;
  /** Pede atualização ao banco quando a última leitura passou disso (minutos). 0 = nunca pede (padrão). */
  forceSyncMinutes: number;
  /** Segredo do aviso (webhook) do Banco MCP. Sem ele, o endereço do aviso responde 404. */
  webhookSecret: string | null;
};

function intEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (raw === undefined || raw === "" || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * Pedido de busca nova ao Inter (pelo Banco MCP). DESLIGADO por padrão.
 *
 * O Open Finance deixa o banco ser buscado só umas 240 vezes por mês para os
 * lançamentos (por CPF e banco), contando as buscas automáticas do próprio
 * Banco MCP. Cada pedido da loja gasta uma. Quando a cota acaba, os Pix novos
 * param de aparecer até o mês seguinte. Por isso a loja só lê o que o Banco MCP
 * já tem (essa leitura não gasta a cota) e não pede busca nova.
 *
 * Para ligar de novo: BANCO_MCP_FORCE_SYNC_MINUTES com 180 ou mais (no máximo
 * 8 por dia). Valores menores viram 180; 0 ou vazio = nunca pede.
 */
export const DEFAULT_FORCE_SYNC_MINUTES = 0;
export const MIN_FORCE_SYNC_MINUTES = 180;

export function forceSyncMinutesFromEnv(raw: string | undefined): number {
  const value = intEnv(raw, DEFAULT_FORCE_SYNC_MINUTES, 0, 24 * 60);
  if (value === 0) return 0;
  return Math.max(MIN_FORCE_SYNC_MINUTES, value);
}

/** Pausa dos pedidos de busca nova depois de uma recusa ou de a conexão travar. */
export const FORCE_SYNC_PAUSE_MS = 2 * 60 * 60 * 1000;

/** Estados da conexão com o Inter em que a loja para de pedir busca nova (precisa de você). */
const FORCE_SYNC_STOP_STATUSES = new Set(["LOGIN_ERROR", "WAITING_USER_INPUT", "OUTDATED", "WAITING_USER_ACTION"]);

export type ForceSyncDecision =
  | "request"
  | "off"
  | "no_item"
  | "updating"
  | "paused"
  | "connection_needs_user"
  | "recent_bank_update"
  | "recent_request";

/**
 * Decide se esta rodada pede busca nova ao Inter. Pede só quando: está
 * ligado, a conexão está boa (não está atualizando nem pedindo ação sua),
 * não está em pausa, a última atualização do banco passou do prazo e o
 * último pedido da loja também.
 */
export function forceSyncDecision(input: {
  nowMs: number;
  forceSyncMinutes: number;
  itemId: string | null;
  itemStatus: string | null;
  lastUpdatedAt: string | null;
  lastRequestAtMs: number;
  pausedUntilMs: number;
}): ForceSyncDecision {
  if (input.forceSyncMinutes <= 0) return "off";
  if (!input.itemId) return "no_item";
  const status = String(input.itemStatus || "").toUpperCase();
  if (status === "UPDATING") return "updating";
  if (FORCE_SYNC_STOP_STATUSES.has(status)) return "connection_needs_user";
  if (input.nowMs < input.pausedUntilMs) return "paused";
  const gap = input.forceSyncMinutes * 60_000;
  const last = Date.parse(String(input.lastUpdatedAt || ""));
  if (Number.isFinite(last) && input.nowMs - last < gap) return "recent_bank_update";
  if (input.lastRequestAtMs > 0 && input.nowMs - input.lastRequestAtMs < gap) return "recent_request";
  return "request";
}

/** A conexão travou (pede ação sua): para de pedir busca nova por um tempo. */
export function forceSyncStatusNeedsUser(status: string | null | undefined): boolean {
  return FORCE_SYNC_STOP_STATUSES.has(String(status || "").toUpperCase());
}

export function bancoMcpConfig(env: NodeJS.ProcessEnv = process.env): BancoMcpConfig | null {
  const off = String(env.BANCO_MCP_PIX ?? "1").trim().toLowerCase();
  if (off === "0" || off === "false" || off === "off") return null;
  const apiKey = String(env.BANCO_MCP_API_KEY || "").trim();
  if (!apiKey) return null;
  const accountId = String(env.BANCO_MCP_ACCOUNT_ID || "").trim();
  const webhookSecret = String(env.BANCO_MCP_WEBHOOK_SECRET || "").trim();
  return {
    apiKey,
    accountId: /^[0-9a-f-]{16,64}$/i.test(accountId) ? accountId : null,
    intervalMs: intEnv(env.BANCO_MCP_SYNC_INTERVAL_MS, DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS, 24 * 60 * 60 * 1000),
    lookbackDays: intEnv(env.BANCO_MCP_LOOKBACK_DAYS, 3, 1, 10),
    forceSyncMinutes: forceSyncMinutesFromEnv(env.BANCO_MCP_FORCE_SYNC_MINUTES),
    webhookSecret: webhookSecret.length >= 16 ? webhookSecret : null,
  };
}

/**
 * Pausa depois de uma leitura recusada: limite de chamadas (429) espera o
 * Retry-After (no mínimo 2 min); plano sem crédito/acesso (402) espera 1 h.
 * Qualquer outro motivo não pausa (a próxima rodada tenta de novo).
 */
export function bancoMcpBackoffMs(reason: string | null | undefined, retryAfterSeconds?: number | null): number {
  if (reason === "api_429") {
    const retry = Number(retryAfterSeconds);
    return Math.max(2 * 60 * 1000, Number.isFinite(retry) && retry > 0 ? Math.min(retry, 3600) * 1000 : 0);
  }
  if (reason === "api_402") return 60 * 60 * 1000;
  return 0;
}

// ---------------------------------------------------------------------------
// Datas no fuso da loja (dia do banco)
// ---------------------------------------------------------------------------

const SP_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function saoPauloDay(at: Date | string | number): string | null {
  const date = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  return SP_DAY.format(date);
}

export function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Janela de leitura: dos últimos N dias até hoje (dia de São Paulo). */
export function bancoMcpReadWindow(now: Date, lookbackDays: number): { from: string; to: string } {
  const today = saoPauloDay(now)!;
  return { from: addDaysYmd(today, -Math.max(1, lookbackDays)), to: today };
}

/**
 * Último dia que a leitura cobre por inteiro: o dia de São Paulo que já
 * tinha acabado 30 min antes da última atualização da conexão com o banco.
 * Só esse dia conta como "o extrato cobre" pra dizer que um comprovante não
 * tem Pix (not_in_statement) — o Pix de hoje pode ainda não ter chegado.
 * Conexão sem atualização boa (status diferente de UPDATED) não cobre nada.
 */
export function bancoMcpCoveredUntil(item: { status?: string | null; lastUpdatedAt?: string | null } | null): string | null {
  if (!item || String(item.status || "").toUpperCase() !== "UPDATED") return null;
  const at = Date.parse(String(item.lastUpdatedAt || ""));
  if (!Number.isFinite(at)) return null;
  const day = saoPauloDay(at - 30 * 60 * 1000);
  return day ? addDaysYmd(day, -1) : null;
}

// ---------------------------------------------------------------------------
// Transações → linhas do extrato
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Corpo da resposta da API: { ok, tool, result: {...} } ou já o resultado. */
export function bancoMcpResult(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  const result = asRecord(root.result);
  return result ?? root;
}

export function bancoMcpResults(body: unknown): unknown[] {
  const result = bancoMcpResult(body);
  const list = result?.results;
  return Array.isArray(list) ? list : [];
}

export function bancoMcpTotalPages(body: unknown): number {
  const n = Number(bancoMcpResult(body)?.totalPages);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

/** CPF/CNPJ do pagador, só dígitos (11 ou 14). Aceita { type, value } ou texto. */
export function payerDocumentDigits(raw: unknown): string | null {
  const record = asRecord(raw);
  const value = record ? record.value : raw;
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length === 11 || digits.length === 14 ? digits : null;
}

function cleanName(value: unknown): string | null {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 255) : null;
}

export type BancoMcpSkipReason = "not_credit" | "not_pix" | "not_posted" | "no_amount" | "no_date" | "no_id";

/**
 * Uma transação crua da Pluggy (detail "raw") vira linha do extrato quando
 * é Pix RECEBIDO e já lançado: type CREDIT, operationType/paymentMethod PIX
 * (ou descrição "Pix recebido"), status POSTED e valor > 0.
 * dedupe_key "bmcp:" + id do banco (providerId), que não muda numa
 * reconexão; sem ele, o id da Pluggy.
 */
export function bancoMcpTransactionToLine(raw: unknown): StatementCreditLine | { skip: BancoMcpSkipReason } {
  const tx = asRecord(raw);
  if (!tx) return { skip: "no_id" };
  if (String(tx.type || "").toUpperCase() !== "CREDIT") return { skip: "not_credit" };
  const payment = asRecord(tx.paymentData);
  const description = cleanName(tx.description) ?? cleanName(tx.descriptionRaw);
  const isPix = String(tx.operationType || "").toUpperCase() === "PIX"
    || String(payment?.paymentMethod || "").toUpperCase() === "PIX"
    || /^pix recebido/i.test(description || "");
  if (!isPix) return { skip: "not_pix" };
  const status = String(tx.status || "POSTED").toUpperCase();
  if (status !== "POSTED") return { skip: "not_posted" };
  const amount = Number(tx.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { skip: "no_amount" };
  const amountCents = Math.round(amount * 100);
  const at = Date.parse(String(tx.date || ""));
  if (!Number.isFinite(at)) return { skip: "no_date" };
  const postedAt = new Date(at).toISOString();
  const postedDate = saoPauloDay(at)!;
  const bankId = String(tx.providerId || "").trim() || String(tx.id || "").trim();
  if (!bankId) return { skip: "no_id" };

  const payer = asRecord(payment?.payer);
  const payerName = cleanName(payer?.name) ?? extractPayerFromDescription(description);
  return {
    postedAt,
    postedDate,
    amount: amountCents / 100,
    amountCents,
    payerName,
    description,
    transactionId: null,
    payerDocument: payerDocumentDigits(payer?.documentNumber),
    dedupeKey: `${BANCO_MCP_LINE_PREFIX}${crypto.createHash("sha256").update(bankId).digest("hex").slice(0, 48)}`,
  };
}

export function bancoMcpLinesFromTransactions(rawList: unknown[]): { lines: StatementCreditLine[]; skipped: number } {
  const lines: StatementCreditLine[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const raw of rawList) {
    const line = bancoMcpTransactionToLine(raw);
    if ("skip" in line) {
      skipped += 1;
      continue;
    }
    if (seen.has(line.dedupeKey)) continue;
    seen.add(line.dedupeKey);
    lines.push(line);
  }
  return { lines, skipped };
}

/** As linhas lidas no formato do extrato do grupo (período = janela lida). */
export function bancoMcpParsedStatement(lines: StatementCreditLine[], window: { from: string; to: string }): ParsedStatementCsv {
  return { lines, skipped: 0, bank: BANCO_MCP_BANK_LABEL, periodStart: window.from, periodEnd: window.to };
}

// ---------------------------------------------------------------------------
// Escolha da conta
// ---------------------------------------------------------------------------

export type BancoMcpAccount = { accountId: string; bank: string | null; type: string | null };

export function bancoMcpAccounts(body: unknown): BancoMcpAccount[] {
  return bancoMcpResults(body)
    .map((raw) => asRecord(raw))
    .filter((row): row is Record<string, unknown> => Boolean(row))
    .map((row) => ({
      accountId: String(row.account_id || row.id || "").trim(),
      bank: row.bank == null ? (bancoMcpResult(body)?.bank == null ? null : String(bancoMcpResult(body)?.bank)) : String(row.bank),
      type: row.type == null ? null : String(row.type).toUpperCase(),
    }))
    .filter((account) => account.accountId);
}

/** A conta BANK do Inter. Mais de uma candidata sem BANCO_MCP_ACCOUNT_ID: não escolhe (null). */
export function pickInterAccount(accounts: BancoMcpAccount[], fixedId: string | null): string | null {
  if (fixedId) return accounts.some((account) => account.accountId === fixedId) ? fixedId : null;
  const bankAccounts = accounts.filter((account) => !account.type || account.type === "BANK");
  const inter = bankAccounts.filter((account) => /inter/i.test(account.bank || ""));
  if (inter.length === 1) return inter[0]!.accountId;
  if (inter.length === 0 && bankAccounts.length === 1) return bankAccounts[0]!.accountId;
  return null;
}

// ---------------------------------------------------------------------------
// Aviso (webhook) assinado do Banco MCP
// ---------------------------------------------------------------------------

const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

/**
 * Header X-MCP-Signature: "t=<timestamp>,v1=<hex>". v1 = HMAC-SHA256 de
 * `${t}.${corpo cru}` com o segredo. Compara em tempo constante e recusa
 * aviso com mais de 5 min (repetição).
 */
export function verifyBancoMcpSignature(
  rawBody: Buffer | string | null | undefined,
  header: string | null | undefined,
  secret: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!rawBody || !header || !secret) return false;
  let t = "";
  const signatures: string[] = [];
  for (const part of String(header).split(",")) {
    const [key, ...rest] = part.trim().split("=");
    const value = rest.join("=").trim();
    if (key === "t") t = value;
    else if (key === "v1" && /^[0-9a-f]{64}$/i.test(value)) signatures.push(value.toLowerCase());
  }
  if (!/^\d{9,13}$/.test(t) || signatures.length === 0) return false;
  const tsNum = Number(t);
  const tsSeconds = t.length > 10 ? Math.floor(tsNum / 1000) : tsNum;
  if (Math.abs(nowMs / 1000 - tsSeconds) > WEBHOOK_TOLERANCE_SECONDS) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), "utf8");
  const expected = crypto.createHmac("sha256", secret).update(Buffer.concat([Buffer.from(`${t}.`, "utf8"), body])).digest();
  return signatures.some((sig) => {
    const given = Buffer.from(sig, "hex");
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}
