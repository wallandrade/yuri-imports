import { phonesMatch } from "./whatsapp-group-moderation";
import {
  maskPhoneForLog,
  normalizeGroupId,
  proofGroupConfig,
  type ProofGroupConfig,
} from "./whatsapp-proof-group";

/**
 * Extratos bancários no grupo interno "Comprovantes pagamento ka/yuri" (v2).
 *
 * O Wallace manda os extratos no grupo (PDF ou CSV), de bancos diferentes,
 * várias vezes ao dia. Este arquivo é só parsing/config (sem banco):
 * - identifica a mensagem de extrato (documento do número do Wallace);
 * - parseia CSV de extrato (colunas típicas BR) extraindo os créditos Pix;
 * - monta a chave de dedupe de cada linha;
 * - decide o casamento comprovante × linha de extrato.
 * O lado com banco fica em whatsapp-statement-store.ts.
 *
 * PDF: não há lib de extração de texto de PDF no monorepo (só o pdfkit, que
 * GERA pdf). O arquivo é guardado e o extrato fica "não parseado", pra
 * conferência manual — nenhuma dependência nova foi inventada pra isso.
 */

export type StatementFileKind = "csv" | "pdf";

export type StatementInbound = {
  groupId: string;
  chatId: string;
  /** Remetente cru do payload (participantPhone/participant): telefone ou LID ("...@lid"). */
  senderPhone: string;
  senderName: string;
  /** Mensagem mandada pelo próprio número conectado na Z-API (o número da loja/Wallace). */
  fromMe: boolean;
  /** Número da instância conectada na Z-API, como veio no payload. */
  connectedPhone: string;
  messageId: string;
  fileUrl: string;
  fileName: string;
  mimeType: string;
  kind: StatementFileKind;
};

export type StatementCreditLine = {
  /** ISO datetime quando há hora; senão a data (YYYY-MM-DD). */
  postedAt: string;
  postedDate: string;
  amount: number;
  amountCents: number;
  payerName: string | null;
  description: string | null;
  transactionId: string | null;
  dedupeKey: string;
};

export type ParsedStatementCsv = {
  lines: StatementCreditLine[];
  skipped: number;
  bank: string | null;
  periodStart: string | null;
  periodEnd: string | null;
};

const CSV_MIME_TYPES = new Set([
  "text/csv",
  "application/csv",
  "text/comma-separated-values",
  "application/vnd.ms-excel",
]);

export function statementFileKind(input: { mimeType?: string | null; fileName?: string | null }): StatementFileKind | null {
  const mime = String(input.mimeType || "").trim().toLowerCase();
  const name = String(input.fileName || "").trim().toLowerCase();
  if (mime === "application/pdf" || name.endsWith(".pdf")) return "pdf";
  if (CSV_MIME_TYPES.has(mime) || name.endsWith(".csv")) return "csv";
  return null;
}

/** Lê o payload da Z-API: só documento (PDF/CSV) em mensagem de grupo recebida. */
export function readStatementInbound(body: unknown): StatementInbound | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  const group = row.isGroup === true || row.isGroup === "true";
  if (!group || row.isNewsletter === true || row.broadcast === true) return null;
  const type = String(row.type || "");
  if (type && !/received/i.test(type)) return null;
  const document = row.document;
  if (!document || typeof document !== "object") return null;
  const block = document as { documentUrl?: unknown; fileName?: unknown; mimeType?: unknown };
  const url = typeof block.documentUrl === "string" ? block.documentUrl.trim() : "";
  if (!url) return null;
  const fileName = typeof block.fileName === "string" ? block.fileName.trim() : "";
  const mimeType = typeof block.mimeType === "string" ? block.mimeType.trim() : "";
  const kind = statementFileKind({ mimeType, fileName });
  if (!kind) return null;
  const participant = typeof row.participantPhone === "string"
    ? row.participantPhone
    : typeof row.participant === "string"
      ? row.participant
      : "";
  return {
    groupId: normalizeGroupId(String(row.phone || "")),
    chatId: String(row.phone || "").trim(),
    senderPhone: participant.trim(),
    senderName: String(row.senderName || row.notifyName || "").trim(),
    fromMe: readFromMeFlag(row.fromMe),
    connectedPhone: typeof row.connectedPhone === "string" ? row.connectedPhone.trim() : "",
    messageId: String(row.messageId || "").trim(),
    fileUrl: url,
    fileName,
    mimeType,
    kind,
  };
}

function readFromMeFlag(value: unknown): boolean {
  return value === true || value === 1 || value === "true";
}

/**
 * Remetente efetivo do extrato, ou null se não for o Wallace.
 *
 * 1. participantPhone/participant casa com PROOF_STATEMENT_SENDERS → vale.
 * 2. Mensagem fromMe: a Z-API às vezes entrega participantPhone como o LID
 *    da própria conta ("...@lid"), que não casa com telefone. Mensagem fromMe
 *    só nasce do número conectado na instância, então nesse caso vale o
 *    connectedPhone — desde que ELE esteja em PROOF_STATEMENT_SENDERS.
 * A allowlist continua mandando: fromMe de um número conectado fora da
 * lista não vira extrato, e mensagem de terceiro nunca é fromMe.
 */
export function resolveStatementSender(config: ProofGroupConfig, inbound: StatementInbound): string | null {
  if (config.statementSenders.some((phone) => phonesMatch(phone, inbound.senderPhone))) {
    return inbound.senderPhone;
  }
  if (inbound.fromMe && inbound.connectedPhone
    && config.statementSenders.some((phone) => phonesMatch(phone, inbound.connectedPhone))) {
    return inbound.connectedPhone;
  }
  return null;
}

/**
 * Candidato a extrato = ramo ligado + ingestão de extrato ligada
 * (PROOF_STATEMENT_SENDERS preenchido) + grupo certo + remetente é o
 * Wallace (ver resolveStatementSender) + documento PDF/CSV. Extrato de
 * qualquer outro remetente (inclusive das vendedoras) é ignorado: extrato
 * só vale o dele.
 */
export function isStatementCandidate(body: unknown, config: ProofGroupConfig | null = proofGroupConfig()): boolean {
  return diagnoseStatementInbound(body, config).candidate;
}

export type StatementDiagnoseReason =
  | "ok"
  | "config_missing"
  | "statement_senders_not_configured"
  | "not_group"
  | "no_document"
  | "unsupported_file"
  | "group_mismatch"
  | "sender_not_allowed";

export type StatementInboundDiagnosis = {
  candidate: boolean;
  reason: StatementDiagnoseReason;
  /** Tem bloco "document" com URL (pra decidir se vale logar). */
  hasDocument: boolean;
  groupIdNormalizado: string;
  /** participantPhone/participant cru (mascarado na linha de log). */
  senderRaw: string;
  senderIsLid: boolean;
  fromMe: boolean;
  connectedPhone: string;
  fileName: string;
  mimeType: string;
};

/**
 * Mesmas regras do candidato a extrato, dizendo o motivo da recusa — pro
 * log "[WhatsApp extratos][diag]" (o ramo de extrato não pode falhar em
 * silêncio). Não lança exceção com payload malformado.
 */
export function diagnoseStatementInbound(
  body: unknown,
  config: ProofGroupConfig | null = proofGroupConfig(),
): StatementInboundDiagnosis {
  const diagnosis: StatementInboundDiagnosis = {
    candidate: false,
    reason: config ? "not_group" : "config_missing",
    hasDocument: false,
    groupIdNormalizado: "",
    senderRaw: "",
    senderIsLid: false,
    fromMe: false,
    connectedPhone: "",
    fileName: "",
    mimeType: "",
  };
  try {
    if (!body || typeof body !== "object") return diagnosis;
    const row = body as Record<string, unknown>;
    const participant = typeof row.participantPhone === "string"
      ? row.participantPhone
      : typeof row.participant === "string"
        ? row.participant
        : "";
    diagnosis.senderRaw = participant.trim();
    diagnosis.senderIsLid = /@lid$/i.test(diagnosis.senderRaw);
    diagnosis.fromMe = readFromMeFlag(row.fromMe);
    diagnosis.connectedPhone = typeof row.connectedPhone === "string" ? row.connectedPhone.trim() : "";
    diagnosis.groupIdNormalizado = normalizeGroupId(String(row.phone || ""));
    const document = row.document && typeof row.document === "object"
      ? row.document as { documentUrl?: unknown; fileName?: unknown; mimeType?: unknown }
      : null;
    diagnosis.hasDocument = !!document && typeof document.documentUrl === "string" && document.documentUrl.trim() !== "";
    diagnosis.fileName = document && typeof document.fileName === "string" ? document.fileName.trim() : "";
    diagnosis.mimeType = document && typeof document.mimeType === "string" ? document.mimeType.trim() : "";
    if (!config) return diagnosis;
    if (config.statementSenders.length === 0) {
      diagnosis.reason = "statement_senders_not_configured";
      return diagnosis;
    }
    const group = row.isGroup === true || row.isGroup === "true";
    const type = String(row.type || "");
    if (!group || row.isNewsletter === true || row.broadcast === true || (type && !/received/i.test(type))) {
      diagnosis.reason = "not_group";
      return diagnosis;
    }
    if (!diagnosis.hasDocument) {
      diagnosis.reason = "no_document";
      return diagnosis;
    }
    const inbound = readStatementInbound(body);
    if (!inbound) {
      diagnosis.reason = "unsupported_file";
      return diagnosis;
    }
    if (inbound.groupId !== config.groupId) {
      diagnosis.reason = "group_mismatch";
      return diagnosis;
    }
    if (!resolveStatementSender(config, inbound)) {
      diagnosis.reason = "sender_not_allowed";
      return diagnosis;
    }
    diagnosis.reason = "ok";
    diagnosis.candidate = true;
    return diagnosis;
  } catch {
    return { ...diagnosis, candidate: false };
  }
}

/**
 * Linha do log "[WhatsApp extratos][diag]", ou null quando não deve logar.
 * Só loga documento que chegou no grupo de comprovantes configurado e NÃO
 * virou candidato a extrato (o caso aceito já loga o resultado da ingestão).
 * Telefones saem mascarados (4 últimos dígitos), como no diag de comprovantes.
 */
export function statementDiagnosisLogLine(
  diagnosis: StatementInboundDiagnosis,
  config: ProofGroupConfig | null = proofGroupConfig(),
): string | null {
  if (!config || diagnosis.candidate || !diagnosis.hasDocument) return null;
  if (!diagnosis.groupIdNormalizado || diagnosis.groupIdNormalizado !== config.groupId) return null;
  return JSON.stringify({
    ...diagnosis,
    senderRaw: maskPhoneForLog(diagnosis.senderRaw),
    connectedPhone: maskPhoneForLog(diagnosis.connectedPhone),
  });
}

// ---------------------------------------------------------------------------
// CSV de extrato
// ---------------------------------------------------------------------------

function stripDiacritics(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "");
}

function normalizeLabel(value: string): string {
  return stripDiacritics(String(value || "").toLowerCase()).replace(/\s+/g, " ").trim();
}

export function normalizePayerKey(value: string | null | undefined): string {
  return normalizeLabel(String(value || "")).replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
}

/** Divide uma linha CSV respeitando aspas duplas. */
export function splitCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
}

function detectDelimiter(headerLine: string): string {
  const semicolons = (headerLine.match(/;/g) || []).length;
  const commas = (headerLine.match(/,/g) || []).length;
  return semicolons >= commas ? ";" : ",";
}

/** "1.234,56", "R$ 550,00", "-120,00", "(45,90)", "1234.56" → número (ou null). */
export function parseBrAmount(raw: string | null | undefined): number | null {
  let text = String(raw || "").trim().replace(/R\$\s*/gi, "").trim();
  if (!text) return null;
  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1).trim();
  }
  if (text.startsWith("-") || text.startsWith("+")) {
    negative = text.startsWith("-");
    text = text.slice(1).trim();
  }
  if (text.endsWith("-")) {
    negative = true;
    text = text.slice(0, -1).trim();
  }
  text = text.replace(/\s/g, "");
  if (!/^[\d.,]+$/.test(text)) return null;
  const lastComma = text.lastIndexOf(",");
  const lastDot = text.lastIndexOf(".");
  if (lastComma > lastDot) {
    text = text.replace(/\./g, "").replace(",", ".");
  } else if (lastDot > lastComma) {
    text = text.replace(/,/g, "");
  }
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  return negative ? -value : value;
}

/** "18/12/2026", "18-12-2026", "2026-12-18", com hora embutida ou em célula separada. */
export function parseBrDateTime(dateRaw: string | null | undefined, timeRaw?: string | null): { postedAt: string; postedDate: string } | null {
  const raw = String(dateRaw || "").trim();
  if (!raw) return null;
  let datePart = raw;
  let timePart = String(timeRaw || "").trim();
  const embedded = raw.match(/^(.+?)[\sT]+(\d{1,2}:\d{2}(?::\d{2})?)$/);
  if (embedded) {
    datePart = embedded[1]!.trim();
    if (!timePart) timePart = embedded[2]!.trim();
  }
  let year = 0;
  let month = 0;
  let day = 0;
  const br = datePart.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
  const iso = datePart.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (br) {
    day = Number(br[1]);
    month = Number(br[2]);
    year = Number(br[3]);
    if (year < 100) year += 2000;
  } else if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else {
    return null;
  }
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  const postedDate = `${year}-${pad(month)}-${pad(day)}`;
  let postedAt = postedDate;
  const time = timePart.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (time) {
    postedAt = `${postedDate}T${pad(Number(time[1]))}:${pad(Number(time[2]))}:${pad(Number(time[3] || 0))}`;
  }
  return { postedAt, postedDate };
}

function extractPayerFromDescription(description: string | null): string | null {
  if (!description) return null;
  const patterns = [
    /transfer[êe]ncia recebida pelo pix\s*[-–:]\s*(.+)/i,
    /pix recebido\s+(?:de\s+)?[-–:]?\s*(.+)/i,
    /recebimento pix\s*[-–:]?\s*(.+)/i,
    /pix\s+de\s+([a-zà-ÿ][a-zà-ÿ .']{2,})/i,
  ];
  for (const pattern of patterns) {
    const match = description.match(pattern);
    if (match) {
      const name = match[1]!.replace(/\s{2,}/g, " ").trim().replace(/[.;]+$/, "");
      if (name.length >= 2) return name.slice(0, 255);
    }
  }
  return null;
}

function extractTransactionId(text: string | null): string | null {
  if (!text) return null;
  const e2e = text.match(/\bE\d{8}[0-9A-Za-z]{10,}\b/);
  if (e2e) return e2e[0];
  const labelled = text.match(/(?:id|transa[çc][ãa]o|autentica[çc][ãa]o)\s*[:#]?\s*([0-9A-Za-z-]{12,})/i);
  if (labelled) return labelled[1]!;
  return null;
}

type ColumnMap = {
  date: number;
  time: number;
  amount: number;
  type: number;
  description: number;
  payer: number;
  transaction: number;
};

function mapColumns(headerCells: string[]): ColumnMap | null {
  const labels = headerCells.map(normalizeLabel);
  const find = (test: (label: string) => boolean): number => labels.findIndex(test);
  const map: ColumnMap = {
    date: find((l) => /^(data|date|dt|dia)\b/.test(l) || l.includes("data")),
    time: find((l) => l.includes("hora") || l === "time"),
    amount: find((l) => l.includes("valor") || l.includes("amount") || l.includes("credito")),
    type: find((l) => /^(tipo|type|natureza|dc|d\/c|operacao|tipo de lancamento)/.test(l)),
    description: find((l) => l.includes("descri") || l.includes("historico") || l.includes("memo") || l.includes("detalhe") || l.includes("lancamento")),
    payer: find((l) => l.includes("pagador") || l.includes("remetente") || l.includes("favorecido") || l === "nome"),
    transaction: find((l) => l.includes("transa") || l.includes("autentica") || l.includes("identificador") || /^(id|e2e|endtoend)/.test(l)),
  };
  if (map.date < 0 || map.amount < 0) return null;
  return map;
}

const BANK_HINTS: Array<{ pattern: RegExp; bank: string }> = [
  { pattern: /nubank|nu pagamentos/i, bank: "Nubank" },
  { pattern: /\binter\b|banco inter/i, bank: "Inter" },
  { pattern: /stone/i, bank: "Stone" },
  { pattern: /bradesco/i, bank: "Bradesco" },
  { pattern: /banco do brasil|\bbb\b/i, bank: "Banco do Brasil" },
  { pattern: /sicoob/i, bank: "Sicoob" },
  { pattern: /\bc6\b/i, bank: "C6 Bank" },
  { pattern: /ita[uú]/i, bank: "Itaú" },
  { pattern: /santander/i, bank: "Santander" },
  { pattern: /caixa/i, bank: "Caixa" },
  { pattern: /mercado pago/i, bank: "Mercado Pago" },
  { pattern: /pagbank|pagseguro/i, bank: "PagBank" },
  { pattern: /sicredi/i, bank: "Sicredi" },
];

/** Banco provável pelo nome do arquivo (só um rótulo; a conferência não depende dele). */
export function detectStatementBank(fileName: string | null | undefined): string | null {
  const name = String(fileName || "");
  for (const hint of BANK_HINTS) {
    if (hint.pattern.test(name)) return hint.bank;
  }
  return null;
}

/**
 * Chave de dedupe da linha: ID da transação quando houver; senão
 * valor + data + pagador normalizado. Mesma chave = mesma linha,
 * mesmo que o Wallace mande o mesmo extrato (ou período) duas vezes.
 */
export function statementLineDedupeKey(line: {
  transactionId?: string | null;
  amountCents: number;
  postedDate: string;
  payerName?: string | null;
  description?: string | null;
}): string {
  const tx = String(line.transactionId || "").trim().toLowerCase();
  if (tx) return `tx:${tx}`;
  const payer = normalizePayerKey(line.payerName) || normalizePayerKey(line.description).slice(0, 40);
  return `amt:${line.amountCents}|${line.postedDate}|${payer}`;
}

/**
 * Parseia o CSV do extrato e devolve só os créditos (Pix recebido).
 * Débitos e linhas ilegíveis são contados em `skipped`.
 */
export function parseStatementCsv(rawText: string, fileName?: string | null): ParsedStatementCsv {
  const text = String(rawText || "").replace(/^\uFEFF/, "");
  const rawLines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const empty: ParsedStatementCsv = {
    lines: [],
    skipped: 0,
    bank: detectStatementBank(fileName),
    periodStart: null,
    periodEnd: null,
  };
  if (rawLines.length < 2) return empty;

  let headerIndex = -1;
  let columns: ColumnMap | null = null;
  let delimiter = ";";
  for (let i = 0; i < Math.min(rawLines.length, 12); i += 1) {
    const candidateDelimiter = detectDelimiter(rawLines[i]!);
    const cells = splitCsvLine(rawLines[i]!, candidateDelimiter);
    const mapped = mapColumns(cells);
    if (mapped) {
      headerIndex = i;
      columns = mapped;
      delimiter = candidateDelimiter;
      break;
    }
  }
  if (!columns || headerIndex < 0) {
    return { ...empty, skipped: rawLines.length };
  }

  const lines: StatementCreditLine[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (let i = headerIndex + 1; i < rawLines.length; i += 1) {
    const cells = splitCsvLine(rawLines[i]!, delimiter);
    const when = parseBrDateTime(cells[columns.date], columns.time >= 0 ? cells[columns.time] : undefined);
    const amount = parseBrAmount(cells[columns.amount]);
    if (!when || amount == null) {
      skipped += 1;
      continue;
    }
    if (columns.type >= 0) {
      const typeLabel = normalizeLabel(cells[columns.type] || "");
      if (/^(d|deb|debito|saida|pagamento)/.test(typeLabel)) {
        skipped += 1;
        continue;
      }
    } else if (amount <= 0) {
      skipped += 1;
      continue;
    }
    if (amount <= 0) {
      skipped += 1;
      continue;
    }
    const description = columns.description >= 0 ? String(cells[columns.description] || "").trim() || null : null;
    const payerCell = columns.payer >= 0 ? String(cells[columns.payer] || "").trim() || null : null;
    const payerName = payerCell || extractPayerFromDescription(description);
    const txCell = columns.transaction >= 0 ? String(cells[columns.transaction] || "").trim() || null : null;
    const transactionId = txCell || extractTransactionId(description);
    const amountCents = Math.round(amount * 100);
    const line: StatementCreditLine = {
      postedAt: when.postedAt,
      postedDate: when.postedDate,
      amount,
      amountCents,
      payerName: payerName ? payerName.slice(0, 255) : null,
      description: description ? description.slice(0, 512) : null,
      transactionId,
      dedupeKey: "",
    };
    line.dedupeKey = statementLineDedupeKey(line);
    if (seen.has(line.dedupeKey)) {
      skipped += 1;
      continue;
    }
    seen.add(line.dedupeKey);
    lines.push(line);
  }

  const dates = lines.map((line) => line.postedDate).sort();
  return {
    lines,
    skipped,
    bank: detectStatementBank(fileName),
    periodStart: dates[0] || null,
    periodEnd: dates[dates.length - 1] || null,
  };
}

// ---------------------------------------------------------------------------
// Casamento comprovante × extrato
// ---------------------------------------------------------------------------

export type StatementLineCandidate = {
  id?: string | null;
  statementId?: string | null;
  bank?: string | null;
  postedAt: string;
  amountCents: number;
  transactionId?: string | null;
  payerName?: string | null;
  /** A linha já foi usada por outro comprovante (whatsapp_statement_line_claims). */
  claimed?: boolean;
};

/** Outro comprovante ainda em aberto que poderia disputar a mesma linha do extrato. */
export type StatementCompetitor = {
  windowStart: string;
  windowEnd: string;
  customerName: string | null;
};

export type StatementReviewReason =
  | "multiple_lines"
  | "payer_missing"
  | "payer_mismatch"
  | "competing_order";

export type StatementDecision =
  | { kind: "none" }
  | { kind: "matched"; line: StatementLineCandidate }
  | { kind: "needs_review"; reason: StatementReviewReason; lineCount: number };

const NAME_PARTICLES = new Set(["de", "da", "do", "das", "dos", "e"]);

function nameTokens(value: string | null | undefined): string[] {
  return normalizePayerKey(value)
    .split(" ")
    .filter((token) => /^[a-z]{2,}$/.test(token) && !NAME_PARTICLES.has(token));
}

/**
 * O pagador da linha do extrato bate com o cliente do pedido: mesmo
 * primeiro nome e, quando os dois têm sobrenome, ao menos um sobrenome em
 * comum. Abreviações ("J SILVA") e nomes de empresa não batem — caem na
 * conferência manual, nunca no ✅.
 */
export function payerNameMatches(customerName: string | null | undefined, payerName: string | null | undefined): boolean {
  const customer = nameTokens(customerName);
  const payer = nameTokens(payerName);
  if (customer.length === 0 || payer.length === 0) return false;
  if (customer[0] !== payer[0]) return false;
  if (customer.length === 1 || payer.length === 1) return true;
  const rest = new Set(customer.slice(1));
  return payer.slice(1).some((token) => rest.has(token));
}

function insideWindow(at: number, windowStart: string, windowEnd: string): boolean {
  const start = Date.parse(windowStart);
  const end = Date.parse(windowEnd);
  return Number.isFinite(at) && Number.isFinite(start) && Number.isFinite(end) && at >= start && at <= end;
}

/**
 * Decide o casamento comprovante × extrato. O comprovante não traz dado
 * nenhum (não há OCR), então o casamento vale pelo pedido: valor exato na
 * janela + pagador com o nome do cliente do pedido.
 *
 * - Linha já usada por outro comprovante nunca entra (cada linha casa com
 *   um pedido só; a trava de verdade é a tabela de claims, no banco).
 * - "matched" só quando sobra UMA linha livre com o nome do cliente e
 *   nenhum outro comprovante em aberto, do mesmo valor e com cliente de
 *   mesmo nome, disputa essa linha.
 * - Qualquer dúvida (várias linhas, pagador ausente ou diferente, outro
 *   pedido disputando) vira "needs_review": conferência manual, sem ✅.
 * - Nenhuma linha livre de mesmo valor na janela: "none" (segue aguardando).
 * NUNCA confirma pagamento — no máximo diz que o Pix apareceu no extrato.
 */
export function decideStatementMatch(
  input: { amountCents: number; windowStart: string; windowEnd: string; customerName: string | null },
  lines: StatementLineCandidate[],
  competitors: StatementCompetitor[] = [],
): StatementDecision {
  if (!(input.amountCents > 0)) return { kind: "none" };
  const free = lines
    .filter((line) => !line.claimed && line.amountCents === input.amountCents)
    .filter((line) => insideWindow(Date.parse(line.postedAt), input.windowStart, input.windowEnd));
  if (free.length === 0) return { kind: "none" };

  const named = free.filter((line) => payerNameMatches(input.customerName, line.payerName));
  if (named.length > 1) return { kind: "needs_review", reason: "multiple_lines", lineCount: free.length };
  if (named.length === 0) {
    if (free.length > 1) return { kind: "needs_review", reason: "multiple_lines", lineCount: free.length };
    const hasPayer = free.some((line) => nameTokens(line.payerName).length > 0);
    return { kind: "needs_review", reason: hasPayer ? "payer_mismatch" : "payer_missing", lineCount: free.length };
  }

  const line = named[0]!;
  const at = Date.parse(line.postedAt);
  const disputed = competitors.some((other) =>
    insideWindow(at, other.windowStart, other.windowEnd) && payerNameMatches(other.customerName, line.payerName));
  if (disputed) return { kind: "needs_review", reason: "competing_order", lineCount: free.length };
  return { kind: "matched", line };
}

/** Janela padrão do casamento: 1 dia antes da criação do pedido até o maior entre +7 dias do pedido e +1 dia da chegada do comprovante. */
export function statementMatchWindow(orderCreatedAt: string, proofReceivedAt: string): { windowStart: string; windowEnd: string } {
  const dayMs = 86_400_000;
  const orderAt = Date.parse(orderCreatedAt);
  const proofAt = Date.parse(proofReceivedAt);
  const start = (Number.isFinite(orderAt) ? orderAt : proofAt) - dayMs;
  const end = Math.max(
    (Number.isFinite(orderAt) ? orderAt : proofAt) + 7 * dayMs,
    (Number.isFinite(proofAt) ? proofAt : orderAt) + dayMs,
  );
  return {
    windowStart: new Date(start).toISOString(),
    windowEnd: new Date(end).toISOString(),
  };
}
