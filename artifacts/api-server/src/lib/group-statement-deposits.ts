import crypto from "crypto";

import type { OfxCredit } from "./ofx-bank-statement";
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

/** Status gravado quando o admin desfaz um depósito vindo do grupo: o grupo não vincula esse pedido de novo sozinho. */
export const GROUP_DEPOSIT_UNDONE_STATUS = "group_undone";

/** Janela (dias) da conciliação automática — o mesmo padrão da tela do OFX. */
export const GROUP_DEPOSIT_WINDOW_DAYS = 5;

export function groupStatementLineFitid(dedupeKey: string): string {
  const hash = crypto.createHash("sha256").update(String(dedupeKey || "")).digest("hex").slice(0, 40);
  return `${GROUP_CSV_FITID_PREFIX}${hash}`;
}

export function isGroupStatementFitid(fitid: string | null | undefined): boolean {
  return String(fitid || "").startsWith(GROUP_CSV_FITID_PREFIX);
}

/** Candidato a depósito manual (não PIX de gateway com transactionId). Mesma regra da Conciliação OFX. */
export function isManualInterDepositOrder(o: {
  paymentMethod?: string | null;
  transactionId?: string | null;
}): boolean {
  const method = String(o.paymentMethod || "pix").toLowerCase().trim();
  if (method === "card_simulation" || method === "affiliate_credit") return false;
  if (method === "whatsapp_pix") return true;
  // PIX loja com transactionId = cobrança gateway → fora da conciliação
  const tx = String(o.transactionId || "").trim();
  return !tx;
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
      memo: line.description,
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

export type DepositSource = "ofx" | "group";

function depositSource(fitid: string): DepositSource {
  return isGroupStatementFitid(fitid) ? "group" : "ofx";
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
  const otherSource = applied.filter((deposit) => deposit.fitid && depositSource(deposit.fitid) !== source);
  const consumed = new Set<AppliedDeposit>();
  const fresh: OfxCredit[] = [];
  for (const credit of credits) {
    const own = byFitid.get(credit.fitid);
    if (own) {
      linkedByFitid.set(credit.fitid, own);
      continue;
    }
    const twin = otherSource.find((deposit) => !consumed.has(deposit) && sameDepositAcrossSources(credit, deposit));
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
 * pelo FITID "wa-csv:" da linha, ou por um depósito do OFX de mesmo valor,
 * dia e primeiro nome. Depósito do próprio pedido não conta. Pedido da Ka
 * ("ka:<id>") nunca tem depósito neste banco, então qualquer depósito com
 * esse Pix é de outro pedido.
 */
export function depositOfLineOnOtherOrder(
  line: StatementLineForDeposit,
  orderRef: string,
  applied: AppliedDeposit[],
): AppliedDeposit | null {
  const fitid = line.dedupeKey ? groupStatementLineFitid(line.dedupeKey) : null;
  for (const deposit of applied) {
    if (deposit.orderId === orderRef) continue;
    if (fitid && deposit.fitid === fitid) return deposit;
    if (!isGroupStatementFitid(deposit.fitid) && line.postedDate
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
