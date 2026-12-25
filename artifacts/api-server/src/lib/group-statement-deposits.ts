import crypto from "crypto";

import type { OfxCredit } from "./ofx-bank-statement";
import { isPixChaveTransactionId, isYuriPixAmountCents } from "./pix-chave";
import { normalizePersonName, type ReconcileMatch, type ReconcileReport } from "./bank-statement-reconcile";
import {
  decideStatementMatch,
  payerNameMatches,
  type StatementCompetitor,
  type StatementCreditLine,
  type StatementDecision,
  type StatementLineCandidate,
} from "./whatsapp-statement";

/**
 * Extrato CSV do grupo → "Depósito confirmado 100%" (mesmo registro do
 * botão "Aplicar só 100%" da Conciliação OFX). Só a parte sem banco.
 *
 * - Cada linha de crédito do CSV vira um "crédito" no formato do OFX e passa
 *   pela MESMA conciliação (reconcileBankStatement): valor exato, janela de
 *   data e nome do pagador. Só entra o que der score 100% (nome igual ou
 *   CPF/CNPJ do pedido no extrato).
 * - O FITID de uma linha do CSV é sintético e estável: "wa-csv:" + hash da
 *   chave de dedupe da linha. Nunca colide com FITID de OFX.
 * - O mesmo Pix pode chegar pelos dois caminhos (CSV no grupo e OFX na
 *   Conciliação) com FITIDs diferentes. Um crédito igual (mesmo valor, mesmo
 *   dia, mesmo primeiro nome) a um depósito já gravado pelo OUTRO caminho
 *   conta como já usado, pra o mesmo Pix não ser gravado em dois pedidos.
 * NUNCA mexe em status de pagamento.
 */

export const GROUP_CSV_FITID_PREFIX = "wa-csv:";

/**
 * Pix lido direto do Inter pelo Banco MCP (banco-mcp-pix.ts). A linha tem
 * dedupe_key "bmcp:<id do banco>" e o depósito ganha FITID "bmcp:" + hash.
 * Conta como extrato "do grupo" pra desfazer (não vincula de novo sozinho),
 * mas é uma ORIGEM separada do CSV na trava "um Pix, um pedido".
 */
export const BANCO_MCP_LINE_PREFIX = "bmcp:";
export const BANCO_MCP_FITID_PREFIX = "bmcp:";

/** Status gravado quando o admin desfaz um depósito vindo do grupo: o grupo não vincula esse pedido de novo sozinho. */
export const GROUP_DEPOSIT_UNDONE_STATUS = "group_undone";

/** Janela (dias) da conciliação automática — o mesmo padrão da tela do OFX. */
export const GROUP_DEPOSIT_WINDOW_DAYS = 5;

export function isBancoMcpLineKey(dedupeKey: string | null | undefined): boolean {
  return String(dedupeKey || "").startsWith(BANCO_MCP_LINE_PREFIX);
}

export function groupStatementLineFitid(dedupeKey: string): string {
  const hash = crypto.createHash("sha256").update(String(dedupeKey || "")).digest("hex").slice(0, 40);
  const prefix = isBancoMcpLineKey(dedupeKey) ? BANCO_MCP_FITID_PREFIX : GROUP_CSV_FITID_PREFIX;
  return `${prefix}${hash}`;
}

export function isBancoMcpFitid(fitid: string | null | undefined): boolean {
  return String(fitid || "").startsWith(BANCO_MCP_FITID_PREFIX);
}

/** Depósito gravado sozinho a partir de extrato (CSV do grupo ou Pix lido pelo Banco MCP). */
export function isGroupStatementFitid(fitid: string | null | undefined): boolean {
  const value = String(fitid || "");
  return value.startsWith(GROUP_CSV_FITID_PREFIX) || value.startsWith(BANCO_MCP_FITID_PREFIX);
}

/** Candidato a depósito manual (não PIX de gateway com transactionId). Mesma regra da Conciliação OFX. */
export function isManualInterDepositOrder(o: {
  paymentMethod?: string | null;
  transactionId?: string | null;
}): boolean {
  const method = String(o.paymentMethod || "pix").toLowerCase().trim();
  if (method === "card_simulation" || method === "affiliate_credit") return false;
  if (method === "whatsapp_pix") return true;
  // PIX loja com transactionId = cobrança gateway → fora da conciliação.
  // "chave_…" = Pix pela chave da loja (cai no Inter) → entra.
  const tx = String(o.transactionId || "").trim();
  return !tx || isPixChaveTransactionId(tx);
}

function creditMemoWithDocument(description: string | null, payerDocument: string | null | undefined): string | null {
  const doc = String(payerDocument || "").replace(/\D/g, "");
  if (doc.length !== 11 && doc.length !== 14) return description;
  return description ? `${description} | doc ${doc}` : `doc ${doc}`;
}

/** Linhas de crédito do CSV no formato de crédito do OFX (dia do banco, nome do pagador). */
export function groupLinesToCredits(lines: StatementCreditLine[]): OfxCredit[] {
  const seen = new Set<string>();
  const credits: OfxCredit[] = [];
  for (const line of lines) {
    if (!(line.amountCents > 0) || !line.postedDate) continue;
    const fitid = groupStatementLineFitid(line.dedupeKey);
    if (seen.has(fitid)) continue;
    seen.add(fitid);
    credits.push({
      fitid,
      postedAt: line.postedDate,
      amount: Math.round(line.amountCents) / 100,
      amountCents: line.amountCents,
      name: line.payerName,
      // CPF/CNPJ do pagador (Banco MCP) entra no memo: a conciliação dá 100%
      // quando bate com o documento do pedido (creditContainsClientDocument).
      memo: creditMemoWithDocument(line.description, line.payerDocument),
      trnType: "CREDIT",
    });
  }
  return credits;
}

/** Depósito já gravado num pedido (bank_deposit_* com status ok/confirmed_100). */
export type AppliedDeposit = {
  orderId: string;
  orderNumber: number | null;
  createdAt: string | null;
  fitid: string;
  amountCents: number | null;
  postedAt: string | null;
  payerName: string | null;
};

const NAME_PARTICLES = new Set(["de", "da", "do", "das", "dos", "e"]);

function firstNameToken(name: string | null | undefined): string | null {
  const tokens = normalizePersonName(name)
    .split(" ")
    .filter((t) => /^[a-z]{2,}$/.test(t) && !NAME_PARTICLES.has(t));
  return tokens[0] ?? null;
}

/**
 * O crédito parece ser o mesmo Pix de um depósito já gravado: mesmo valor,
 * mesmo dia e mesmo primeiro nome do pagador. Se um dos dois não tem nome,
 * valor + dia bastam (na dúvida, trata como o mesmo Pix — o pior caso é o
 * Pix ficar pra vínculo manual, nunca ser gravado em dois pedidos).
 */
export function sameDepositAcrossSources(
  credit: Pick<OfxCredit, "amountCents" | "postedAt" | "name">,
  deposit: Pick<AppliedDeposit, "amountCents" | "postedAt" | "payerName">,
): boolean {
  if (deposit.amountCents == null || deposit.amountCents !== credit.amountCents) return false;
  const depositDay = String(deposit.postedAt || "").slice(0, 10);
  const creditDay = String(credit.postedAt || "").slice(0, 10);
  if (!depositDay || depositDay !== creditDay) return false;
  const a = firstNameToken(credit.name);
  const b = firstNameToken(deposit.payerName);
  if (!a || !b) return true;
  return a === b;
}

export type DepositSource = "ofx" | "group" | "banco_mcp";

export function depositSource(fitid: string): DepositSource {
  if (isBancoMcpFitid(fitid)) return "banco_mcp";
  return String(fitid || "").startsWith(GROUP_CSV_FITID_PREFIX) ? "group" : "ofx";
}

/** Origem de uma linha guardada do extrato, pela dedupe_key. */
export function lineDepositSource(dedupeKey: string | null | undefined): DepositSource {
  return isBancoMcpLineKey(dedupeKey) ? "banco_mcp" : "group";
}

/**
 * Separa os créditos ainda livres dos que já viraram depósito em algum
 * pedido: pelo FITID (mesma origem) ou, pelo outro caminho, pelo mesmo
 * valor/dia/nome. Cada depósito do outro caminho "consome" no máximo um
 * crédito. Devolve os FITIDs tidos como usados (pra conciliação) e o pedido
 * de cada um (pra tela).
 */
export function splitCreditsAlreadyApplied(
  credits: OfxCredit[],
  applied: AppliedDeposit[],
  source: DepositSource,
): { fresh: OfxCredit[]; usedFitids: Set<string>; linkedByFitid: Map<string, AppliedDeposit> } {
  const byFitid = new Map<string, AppliedDeposit>();
  for (const deposit of applied) {
    const fitid = String(deposit.fitid || "").trim();
    if (fitid && !byFitid.has(fitid)) byFitid.set(fitid, deposit);
  }
  const usedFitids = new Set<string>(byFitid.keys());
  const linkedByFitid = new Map<string, AppliedDeposit>();
  const consumed = new Set<AppliedDeposit>();
  const fresh: OfxCredit[] = [];
  for (const credit of credits) {
    const own = byFitid.get(credit.fitid);
    if (own) {
      linkedByFitid.set(credit.fitid, own);
      continue;
    }
    // Origem do crédito: pelo FITID ("wa-csv:" / "bmcp:"); FITID de banco = OFX.
    const creditSource = source === "ofx" ? "ofx" : depositSource(credit.fitid);
    const twin = applied.find((deposit) => deposit.fitid
      && depositSource(deposit.fitid) !== creditSource
      && !consumed.has(deposit)
      && sameDepositAcrossSources(credit, deposit));
    if (twin) {
      consumed.add(twin);
      usedFitids.add(credit.fitid);
      linkedByFitid.set(credit.fitid, twin);
      continue;
    }
    fresh.push(credit);
  }
  return { fresh, usedFitids, linkedByFitid };
}

/** Só os casamentos de score 100% — o mesmo corte do "Aplicar só 100%". */
export function pickConfirmed100(report: Pick<ReconcileReport, "matched">): ReconcileMatch[] {
  return report.matched.filter((match) => Number.isFinite(match.nameScore) && match.nameScore >= 0.999);
}

// ---------------------------------------------------------------------------
// Um Pix, um pedido: comprovante do grupo (claim) × depósito confirmado
// ---------------------------------------------------------------------------
// Cliente que compra nas duas lojas pode mandar o mesmo comprovante pros dois
// pedidos. O mesmo Pix (linha do extrato) não pode ao mesmo tempo dar ✅ de
// comprovante a um pedido (Yuri ou Ka "ka:<id>") e virar "Depósito
// confirmado 100%" em OUTRO pedido da Yuri. As duas gravações correm sob o
// mesmo lock do MySQL (ver group-statement-deposits-store.ts).

/** Crédito do CSV que já foi reservado por comprovante de algum pedido. */
export type ClaimedCreditPlan = {
  /** Créditos sem reserva: entram na conciliação normal. */
  free: OfxCredit[];
  /** Reservados por comprovante de um pedido da Yuri: só podem virar depósito desse mesmo pedido. */
  ownedByYuriOrder: Array<{ credit: OfxCredit; orderId: string }>;
  /** Reservados por comprovante de pedido da Ka (ou de outra loja): nunca viram depósito aqui. */
  ownedElsewhere: OfxCredit[];
};

export function isExternalOrderRef(orderRef: string | null | undefined): boolean {
  return String(orderRef || "").includes(":");
}

/** Separa os créditos do CSV pela reserva de comprovante (claimByFitid: FITID "wa-csv:" → pedido que reservou). */
export function planClaimedCredits(credits: OfxCredit[], claimByFitid: Map<string, string>): ClaimedCreditPlan {
  const plan: ClaimedCreditPlan = { free: [], ownedByYuriOrder: [], ownedElsewhere: [] };
  for (const credit of credits) {
    const owner = claimByFitid.get(credit.fitid);
    if (!owner) plan.free.push(credit);
    else if (isExternalOrderRef(owner)) plan.ownedElsewhere.push(credit);
    else plan.ownedByYuriOrder.push({ credit, orderId: owner });
  }
  return plan;
}

/** Linha do extrato do grupo vista pelo lado do comprovante. */
export type StatementLineForDeposit = {
  dedupeKey?: string | null;
  amountCents: number;
  postedDate?: string | null;
  payerName?: string | null;
};

/**
 * Depósito (ok/confirmed_100) gravado em OUTRO pedido com este mesmo Pix:
 * pelo FITID da linha ("wa-csv:" ou "bmcp:"), ou por um depósito de OUTRA
 * origem (OFX, CSV do grupo, Banco MCP) de mesmo valor, dia e primeiro nome. Depósito do próprio pedido não conta. Pedido da Ka
 * ("ka:<id>") nunca tem depósito neste banco, então qualquer depósito com
 * esse Pix é de outro pedido.
 */
export function depositOfLineOnOtherOrder(
  line: StatementLineForDeposit,
  orderRef: string,
  applied: AppliedDeposit[],
): AppliedDeposit | null {
  const fitid = line.dedupeKey ? groupStatementLineFitid(line.dedupeKey) : null;
  const source = lineDepositSource(line.dedupeKey);
  for (const deposit of applied) {
    if (deposit.orderId === orderRef) continue;
    if (fitid && deposit.fitid === fitid) return deposit;
    if (deposit.fitid && depositSource(deposit.fitid) !== source && line.postedDate
      && sameDepositAcrossSources(
        { amountCents: line.amountCents, postedAt: line.postedDate, name: line.payerName ?? null },
        deposit,
      )) {
      return deposit;
    }
  }
  return null;
}

/**
 * Casamento comprovante × extrato com a trava "um Pix, um pedido": linha
 * cujo Pix já é depósito ok/confirmed_100 de OUTRO pedido sai da disputa
 * (como se já tivesse reserva). Se a linha com o nome do cliente só existia
 * assim, vira conferência manual ("deposit_other_order") — nunca ✅.
 */
export function decideStatementMatchWithDeposits(
  input: Parameters<typeof decideStatementMatch>[0],
  lines: StatementLineCandidate[],
  competitors: StatementCompetitor[],
  orderRef: string,
  applied: AppliedDeposit[],
): StatementDecision {
  let blockedNamed = 0;
  const guarded = lines.map((line) => {
    if (line.claimed || line.amountCents !== input.amountCents) return line;
    const other = depositOfLineOnOtherOrder(
      { dedupeKey: line.dedupeKey, amountCents: line.amountCents, postedDate: line.postedDate, payerName: line.payerName },
      orderRef,
      applied,
    );
    if (!other) return line;
    const at = Date.parse(line.postedAt);
    const inWindow = Number.isFinite(at) && at >= Date.parse(input.windowStart) && at <= Date.parse(input.windowEnd);
    if (inWindow && payerNameMatches(input.customerName, line.payerName)) blockedNamed += 1;
    return { ...line, claimed: true };
  });
  const decision = decideStatementMatch(input, guarded, competitors);
  if (decision.kind !== "matched" && blockedNamed > 0) {
    return { kind: "needs_review", reason: "deposit_other_order", lineCount: blockedNamed };
  }
  return decision;
}

// ---------------------------------------------------------------------------
// Um Pix, uma linha: CSV do grupo × Pix lido pelo Banco MCP
// ---------------------------------------------------------------------------
// O mesmo Pix pode chegar pelo CSV do grupo E pelo Banco MCP, com
// dedupe_keys diferentes. Se as duas linhas fossem guardadas, dois
// comprovantes (ou um comprovante e um depósito) poderiam usar o mesmo Pix.
// Por isso a linha nova que for o mesmo Pix (mesmo valor, dia e primeiro
// nome — ver sameDepositAcrossSources) de uma linha já guardada da OUTRA
// origem não é guardada. A conta é por par: dois Pix iguais legítimos (mesmo
// valor, dia e pessoa) de uma origem casam com dois da outra, não com um só.

export type StoredLineForTwin = {
  dedupeKey: string;
  amountCents: number;
  postedDate: string | null;
  payerName: string | null;
};

type TwinLine = Pick<StatementCreditLine, "dedupeKey" | "amountCents" | "postedDate" | "payerName">;

function sameLine(a: TwinLine | StoredLineForTwin, b: TwinLine | StoredLineForTwin): boolean {
  return sameDepositAcrossSources(
    { amountCents: a.amountCents, postedAt: String(a.postedDate || ""), name: a.payerName ?? null },
    { amountCents: b.amountCents, postedAt: b.postedDate ?? null, payerName: b.payerName ?? null },
  );
}

export function planLineTwins<T extends TwinLine>(
  newLines: T[],
  stored: StoredLineForTwin[],
): { insert: T[]; twins: T[] } {
  const storedKeys = new Set(stored.map((line) => line.dedupeKey));
  const consumed = new Set<StoredLineForTwin>();
  // Linhas já guardadas que já têm par na outra origem (de antes da trava ou
  // de corrida) não contam de novo.
  for (const own of stored) {
    const ownSource = lineDepositSource(own.dedupeKey);
    const pair = stored.find((other) => !consumed.has(other)
      && other !== own
      && lineDepositSource(other.dedupeKey) !== ownSource
      && sameLine(own, other));
    if (pair && !consumed.has(own)) {
      consumed.add(pair);
      consumed.add(own);
    }
  }
  const insert: T[] = [];
  const twins: T[] = [];
  for (const line of newLines) {
    if (storedKeys.has(line.dedupeKey.slice(0, 255))) {
      insert.push(line); // já guardada: INSERT IGNORE não faz nada
      continue;
    }
    const source = lineDepositSource(line.dedupeKey);
    const twin = stored.find((other) => !consumed.has(other)
      && lineDepositSource(other.dedupeKey) !== source
      && sameLine(line, other));
    if (twin) {
      consumed.add(twin);
      twins.push(line);
      continue;
    }
    insert.push(line);
  }
  return { insert, twins };
}

// ---------------------------------------------------------------------------
// Pix pela chave da loja: o valor com centavos únicos acha o pedido
// ---------------------------------------------------------------------------
// O checkout soma de 1 a 99 centavos a cada pedido de Pix pela chave, de modo
// que nenhum outro pedido candidato tenha o mesmo valor final. Quando o Pix
// chega com esse valor exato e o nome/CPF não bate (parente pagou, conta
// conjunta, PJ), o valor sozinho basta — com as mesmas travas de sempre.

/** Espera mínima depois da linha entrar, pra um comprovante da Ka reservar o Pix antes. */
export const UNIQUE_AMOUNT_MIN_LINE_AGE_MS = 20 * 60 * 1000;

const SP_DAY_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function spDayOf(iso: string): string | null {
  const t = Date.parse(String(iso || ""));
  if (!Number.isFinite(t)) return null;
  return SP_DAY_FORMAT.format(new Date(t));
}

function ymdDiffDays(fromYmd: string, toYmd: string): number | null {
  const a = Date.parse(`${fromYmd}T12:00:00.000Z`);
  const b = Date.parse(`${toYmd}T12:00:00.000Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86_400_000);
}

export type UniqueAmountOrder = {
  id: string;
  orderNumber: number | null;
  clientName: string;
  totalCents: number;
  createdAt: string;
  status: string;
  bankDepositMatchStatus?: string | null;
  bankDepositFitid?: string | null;
  /** Só nos pedidos de Pix pela chave com centavos (1–99). */
  pixUniqueCents?: number | null;
};

/**
 * Créditos livres que acham pedido só pelo valor. Vale quando, ao mesmo tempo:
 * - o crédito veio de extrato (CSV do grupo ou Banco MCP), não foi usado e
 *   a linha está guardada há pelo menos `minLineAgeMs`;
 * - nenhum pedido da Ka que passou pelo grupo tem esse valor;
 * - só um crédito do lote tem esse valor (dois Pix iguais: fica pro admin);
 * - só UM pedido candidato (qualquer tipo) tem esse valor, criado no mesmo
 *   dia do Pix ou até `dateWindowDays` antes, e ele é um pedido de Pix pela
 *   chave com centavos únicos.
 * Devolve no formato da conciliação; nameScore = 1 marca "valor único"
 * (é o que libera a gravação de "Depósito confirmado 100%").
 */
export function pickUniqueAmountMatches(params: {
  credits: OfxCredit[];
  orders: UniqueAmountOrder[];
  takenOrderIds: Set<string>;
  takenFitids: Set<string>;
  lineStoredAtMsByFitid: Map<string, number>;
  externalAmountsCents: Set<number>;
  nowMs: number;
  minLineAgeMs?: number;
  dateWindowDays?: number;
}): ReconcileMatch[] {
  const minAge = params.minLineAgeMs ?? UNIQUE_AMOUNT_MIN_LINE_AGE_MS;
  const windowDays = params.dateWindowDays ?? GROUP_DEPOSIT_WINDOW_DAYS;
  const amountCount = new Map<number, number>();
  for (const credit of params.credits) {
    amountCount.set(credit.amountCents, (amountCount.get(credit.amountCents) ?? 0) + 1);
  }
  const takenOrders = new Set(params.takenOrderIds);
  const takenFitids = new Set(params.takenFitids);
  const matches: ReconcileMatch[] = [];

  for (const credit of params.credits) {
    if (takenFitids.has(credit.fitid)) continue;
    if (!isGroupStatementFitid(credit.fitid)) continue;
    if (!(credit.amountCents > 0) || amountCount.get(credit.amountCents) !== 1) continue;
    // Centavos ímpares são da Ka (Pix pela chave na mesma conta Inter): só pelo
    // valor, nunca casam com pedido da Yuri. Nome ou CPF continuam valendo.
    if (!isYuriPixAmountCents(credit.amountCents)) continue;
    if (params.externalAmountsCents.has(credit.amountCents)) continue;
    const storedAt = params.lineStoredAtMsByFitid.get(credit.fitid);
    if (storedAt == null || !Number.isFinite(storedAt) || params.nowMs - storedAt < minAge) continue;
    const creditDay = String(credit.postedAt || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(creditDay)) continue;

    const cands = params.orders.filter((order) => {
      if (order.totalCents !== credit.amountCents) return false;
      if (String(order.status || "").toLowerCase() === "cancelled") return false;
      if ((order.bankDepositMatchStatus === "ok" || order.bankDepositMatchStatus === "confirmed_100") && order.bankDepositFitid) return false;
      const orderDay = spDayOf(order.createdAt);
      if (!orderDay) return false;
      const diff = ymdDiffDays(orderDay, creditDay);
      return diff != null && diff >= 0 && diff <= windowDays;
    });
    if (cands.length !== 1) continue;
    const order = cands[0]!;
    // Ajuste de identificação com sinal: −1 a −99 (desconto) ou 1 a 99 (primeiros pedidos).
    const cents = Math.abs(Number(order.pixUniqueCents));
    if (!Number.isInteger(cents) || cents < 1 || cents > 99) continue;
    if (takenOrders.has(order.id)) continue;

    takenOrders.add(order.id);
    takenFitids.add(credit.fitid);
    const orderDay = spDayOf(order.createdAt)!;
    matches.push({
      kind: "ok",
      orderId: order.id,
      orderNumber: order.orderNumber,
      clientName: order.clientName,
      orderTotal: order.totalCents / 100,
      orderCreatedAt: order.createdAt,
      orderStatus: order.status,
      creditFitid: credit.fitid,
      creditAmount: credit.amount,
      creditPostedAt: credit.postedAt,
      creditName: credit.name,
      creditMemo: credit.memo,
      nameScore: 1,
      dayDiff: ymdDiffDays(orderDay, creditDay) ?? 0,
    });
  }
  return matches;
}
