import type { OfxCredit } from "./ofx-bank-statement";
import { isYuriPixAmountCents } from "./pix-chave";
import {
  BANCO_MCP_LINE_PREFIX,
  GROUP_DEPOSIT_WINDOW_DAYS,
  groupStatementLineFitid,
  isExternalOrderRef,
  splitCreditsAlreadyApplied,
  type AppliedDeposit,
} from "./group-statement-deposits";
import { payerNameMatches, type StatementReviewReason } from "./whatsapp-statement";

/**
 * Conciliação PIX (aba do Financeiro): retrato de cada pedido de depósito
 * manual no Inter (Pix pela chave e "whatsapp_pix") com o que o extrato
 * guardado mostra. SÓ LEITURA: monta a tela, nunca grava depósito, nunca
 * marca pago, nunca reserva linha do extrato.
 *
 * Status de cada pedido (na ordem em que são decididos):
 * - duplicado: comprovante repetido em outro pedido (pendência aberta do
 *   grupo com outro pedido) ou conferência barrada porque o Pix já é
 *   depósito confirmado de outro pedido (trava "um Pix, um pedido").
 * - conferido: depósito ok/100% gravado com o valor do pedido, ou linha do
 *   extrato reservada pelo comprovante ✅ deste pedido com o valor exato.
 * - divergente: conferência do comprovante foi pra revisão (pagador com
 *   outro nome, dois Pix iguais, pedido concorrente, sem nome no extrato);
 *   depósito gravado com valor diferente; ou Pix livre no extrato com o
 *   nome do cliente e valor MAIOR, ou com o valor exato e OUTRO nome.
 * - parcial: Pix livre no extrato com o nome do cliente e valor MENOR que o
 *   pedido (lógica nova, só sugestão).
 * - pendente: nada disso.
 *
 * "Não identificado": Pix do extrato (dentro do período) que não virou
 * depósito, não foi reservado por comprovante (Yuri ou Ka), não serve de
 * sugestão pra nenhum pedido da Yuri e tem cara de Yuri: centavos pares
 * (ímpar é da Ka) e valor que não é de pedido da Ka visto no grupo.
 */

export type PixReconStatus = "conferido" | "divergente" | "pendente" | "duplicado" | "parcial";

export type PixReconOrder = {
  id: string;
  orderNumber: number | null;
  clientName: string;
  totalCents: number;
  createdAt: string;
  /** Status de pagamento do pedido (pending, paid, …): só mostrado, nunca alterado. */
  paymentStatus: string;
  bankDepositMatchStatus: string | null;
  bankDepositFitid: string | null;
  bankDepositAmountCents: number | null;
  bankDepositPayerName: string | null;
  bankDepositPostedAt: string | null;
  isPixChave: boolean;
};

export type PixReconLine = {
  id: string;
  dedupeKey: string;
  postedDate: string;
  postedTime: string | null;
  amountCents: number;
  payerName: string | null;
};

export type PixReconProofCheck = {
  status: string;
  /** Motivo da revisão, quando a conferência foi pra needs_review. */
  reason: StatementReviewReason | null;
};

export type PixReconHold = {
  source: string;
  otherOrderId: string | null;
  otherOrderNumber: string | null;
};

export type PixReconLineView = {
  payerName: string | null;
  amountCents: number;
  postedDate: string;
  postedTime: string | null;
  source: "banco_mcp" | "group" | "ofx";
};

export type PixReconItem = {
  orderId: string;
  orderNumber: number | null;
  clientName: string;
  totalCents: number;
  createdAt: string;
  paymentStatus: string;
  isPixChave: boolean;
  status: PixReconStatus;
  /** Frase curta do porquê, em português. */
  reason: string;
  line: PixReconLineView | null;
};

export type PixReconUnidentified = PixReconLineView & { lineId: string };

export type PixReconResult = {
  items: PixReconItem[];
  unidentified: PixReconUnidentified[];
  totals: {
    ordersCents: number;
    conferidoCents: number;
    pendenteCents: number;
    /** divergente + duplicado + parcial (o card "Divergentes" / filtro Revisar). */
    revisarCents: number;
    unidentifiedCents: number;
    counts: Record<PixReconStatus, number> & { total: number; unidentified: number };
  };
};

export type PixReconInput = {
  /** Período da tela (dias de Brasília, YYYY-MM-DD, inclusive). */
  fromYmd: string;
  toYmd: string;
  /**
   * Pedidos candidatos (depósito manual Inter, não cancelados) criados de
   * alguns dias antes do período até o fim dele. Só os do período vão pra
   * lista; os de antes servem pra um Pix do período não virar "não identificado".
   */
  orders: PixReconOrder[];
  /** Linhas do extrato guardadas (CSV do grupo e Banco MCP). */
  lines: PixReconLine[];
  /** Depósitos ok/100% já gravados (todas as origens). */
  applied: AppliedDeposit[];
  /** id da linha → pedido que reservou pelo comprovante (Yuri ou "ka:<id>"). */
  claimByLineId: Map<string, string>;
  /** Valores (centavos) de pedidos da Ka vistos no grupo. */
  kaAmountsCents: Set<number>;
  proofCheckByOrderId: Map<string, PixReconProofCheck>;
  /** Pendências abertas (status held) por pedido. */
  holdsByOrderId: Map<string, PixReconHold[]>;
  windowDays?: number;
};

const SP_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function spDayOf(iso: string): string | null {
  const t = Date.parse(String(iso || ""));
  if (!Number.isFinite(t)) return null;
  return SP_DAY.format(new Date(t));
}

function ymdDiffDays(fromYmd: string, toYmd: string): number | null {
  const a = Date.parse(`${fromYmd}T12:00:00.000Z`);
  const b = Date.parse(`${toYmd}T12:00:00.000Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86_400_000);
}

function lineSource(dedupeKey: string): "banco_mcp" | "group" {
  return String(dedupeKey || "").startsWith(BANCO_MCP_LINE_PREFIX) ? "banco_mcp" : "group";
}

function lineView(line: PixReconLine): PixReconLineView {
  return {
    payerName: line.payerName,
    amountCents: line.amountCents,
    postedDate: line.postedDate,
    postedTime: line.postedTime,
    source: lineSource(line.dedupeKey),
  };
}

function brl(cents: number): string {
  return `R$ ${(cents / 100).toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}

const DONE_DEPOSIT = new Set(["ok", "confirmed_100"]);

const REVIEW_REASON_LABEL: Record<StatementReviewReason, string> = {
  payer_mismatch: "Comprovante em revisão: o Pix desse valor no extrato tem outro nome (pode ser de terceiro)",
  multiple_lines: "Comprovante em revisão: há mais de um Pix desse valor com o nome do cliente",
  competing_order: "Comprovante em revisão: outro pedido do mesmo valor e nome espera o mesmo Pix",
  payer_missing: "Comprovante em revisão: o extrato não traz o nome do pagador",
  not_in_statement: "Comprovante recebido, mas o Pix ainda não apareceu no extrato",
  deposit_other_order: "O Pix do comprovante já confirmou outro pedido",
};

export function inPeriod(ymd: string | null, fromYmd: string, toYmd: string): boolean {
  return Boolean(ymd) && ymd! >= fromYmd && ymd! <= toYmd;
}

export function buildPixReconciliation(input: PixReconInput): PixReconResult {
  const windowDays = input.windowDays ?? GROUP_DEPOSIT_WINDOW_DAYS;

  // Linhas que já viraram depósito em algum pedido (mesmo FITID ou o mesmo
  // Pix gravado por outra origem) saem do jogo — é a mesma regra da gravação.
  const creditByLineId = new Map<string, OfxCredit>();
  const credits: OfxCredit[] = [];
  for (const line of input.lines) {
    if (!(line.amountCents > 0) || !line.postedDate) continue;
    const credit: OfxCredit = {
      fitid: groupStatementLineFitid(line.dedupeKey),
      postedAt: line.postedDate,
      amount: line.amountCents / 100,
      amountCents: line.amountCents,
      name: line.payerName,
      memo: null,
      trnType: "CREDIT",
    };
    creditByLineId.set(line.id, credit);
    credits.push(credit);
  }
  const { fresh } = splitCreditsAlreadyApplied(credits, input.applied, "group");
  const freshFitids = new Set(fresh.map((c) => c.fitid));
  const freeLines = input.lines.filter((line) => {
    const credit = creditByLineId.get(line.id);
    if (!credit || !freshFitids.has(credit.fitid)) return false;
    return !input.claimByLineId.has(line.id);
  });

  const orderDay = new Map<string, string | null>();
  for (const order of input.orders) orderDay.set(order.id, spDayOf(order.createdAt));
  const inOrderWindow = (order: PixReconOrder, line: PixReconLine): boolean => {
    const day = orderDay.get(order.id);
    if (!day) return false;
    const diff = ymdDiffDays(day, line.postedDate);
    return diff != null && diff >= 0 && diff <= windowDays;
  };

  // Pedido que já se resolve sem Pix livre (duplicado, depósito gravado ou Pix
  // reservado pelo comprovante): não é dono de nenhum Pix livre.
  const settledIds = new Set(input.orders.filter((order) => isSettledOrder(order, input)).map((order) => order.id));
  const openOrders = input.orders.filter((order) => !settledIds.has(order.id));

  // Pix livre com o valor exato e o nome do cliente: fica com esse pedido e
  // não vira "parcial"/"valor diferente" de outro pedido do mesmo cliente.
  const exactNameLineIds = new Set<string>();
  for (const order of openOrders) {
    for (const line of freeLines) {
      if (line.amountCents === order.totalCents && inOrderWindow(order, line)
        && payerNameMatches(order.clientName, line.payerName)) {
        exactNameLineIds.add(line.id);
      }
    }
  }

  const usedAsSuggestion = new Set<string>();
  /** Pedidos que terminaram sem nenhum Pix mostrado (pendentes ou em revisão sem Pix). */
  const ordersWithoutPix: PixReconOrder[] = [];
  const items: PixReconItem[] = [];

  // Pedido mais antigo primeiro: um Pix livre vira sugestão de um pedido só.
  const byAge = [...input.orders].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const order of byAge) {
    const day = orderDay.get(order.id) ?? null;
    const listed = inPeriod(day, input.fromYmd, input.toYmd);
    const decided = classifyOrder(order, {
      input,
      freeLines,
      exactNameLineIds,
      inOrderWindow,
      taken: usedAsSuggestion,
      openOrders,
    });
    for (const id of decided.suggestionLineIds) usedAsSuggestion.add(id);
    if (!decided.line) ordersWithoutPix.push(order);
    if (!listed) continue;
    items.push({
      orderId: order.id,
      orderNumber: order.orderNumber,
      clientName: order.clientName,
      totalCents: order.totalCents,
      createdAt: order.createdAt,
      paymentStatus: order.paymentStatus,
      isPixChave: order.isPixChave,
      status: decided.status,
      reason: decided.reason,
      line: decided.line,
    });
  }

  // Pix que pode ser de algum pedido da Yuri (nome do cliente ou valor exato,
  // na janela do pedido) não é "não identificado", mesmo sem virar sugestão.
  // Pix com o nome de um cliente com pedido na janela é desse cliente. Pelo
  // valor exato, só conta pedido que ficou sem Pix: o de mesmo valor que
  // pedido já conferido (ou com sugestão) é "não identificado".
  const possibleForSomeOrder = (line: PixReconLine): boolean =>
    openOrders.some((order) => inOrderWindow(order, line) && payerNameMatches(order.clientName, line.payerName))
    || ordersWithoutPix.some((order) => inOrderWindow(order, line) && line.amountCents === order.totalCents);

  const unidentified: PixReconUnidentified[] = freeLines
    .filter((line) => inPeriod(line.postedDate, input.fromYmd, input.toYmd))
    .filter((line) => !usedAsSuggestion.has(line.id) && !exactNameLineIds.has(line.id))
    .filter((line) => !possibleForSomeOrder(line))
    // Centavos ímpares: Pix pela chave da Ka na mesma conta.
    .filter((line) => isYuriPixAmountCents(line.amountCents))
    .filter((line) => !input.kaAmountsCents.has(line.amountCents))
    .map((line) => ({ lineId: line.id, ...lineView(line) }))
    .sort((a, b) => `${b.postedDate} ${b.postedTime ?? ""}`.localeCompare(`${a.postedDate} ${a.postedTime ?? ""}`));

  const counts = { conferido: 0, divergente: 0, pendente: 0, duplicado: 0, parcial: 0, total: items.length, unidentified: unidentified.length };
  let ordersCents = 0;
  let conferidoCents = 0;
  let pendenteCents = 0;
  let revisarCents = 0;
  for (const item of items) {
    counts[item.status] += 1;
    ordersCents += item.totalCents;
    if (item.status === "conferido") conferidoCents += item.totalCents;
    else if (item.status === "pendente") pendenteCents += item.totalCents;
    else revisarCents += item.totalCents;
  }
  const unidentifiedCents = unidentified.reduce((sum, line) => sum + line.amountCents, 0);

  items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return {
    items,
    unidentified,
    totals: { ordersCents, conferidoCents, pendenteCents, revisarCents, unidentifiedCents, counts },
  };
}

/** Mesmas regras dos passos 1 a 3 de classifyOrder: o pedido sai sem olhar Pix livre. */
function isSettledOrder(order: PixReconOrder, input: PixReconInput): boolean {
  const holds = input.holdsByOrderId.get(order.id) ?? [];
  if (holds.some((hold) => hold.source === "whatsapp_group" && hold.otherOrderId)) return true;
  const check = input.proofCheckByOrderId.get(order.id);
  if (check?.status === "needs_review" && check.reason === "deposit_other_order") return true;
  // Depósito ou Pix do comprovante com valor diferente do pedido: o pedido
  // segue dono do Pix livre com o nome dele (pode ser o pagamento certo).
  if (order.bankDepositFitid && DONE_DEPOSIT.has(String(order.bankDepositMatchStatus || ""))) {
    return order.bankDepositAmountCents == null || order.bankDepositAmountCents === order.totalCents;
  }
  return input.lines.some((line) => input.claimByLineId.get(line.id) === order.id && line.amountCents === order.totalCents);
}

type Decision = {
  status: PixReconStatus;
  reason: string;
  line: PixReconLineView | null;
  /** Linha livre usada como sugestão (sai de "não identificado"). */
  /** Linhas livres usadas como sugestão: saem de "não identificado" e não servem de sugestão a outro pedido. */
  suggestionLineIds: string[];
};

function classifyOrder(
  order: PixReconOrder,
  ctx: {
    input: PixReconInput;
    freeLines: PixReconLine[];
    exactNameLineIds: Set<string>;
    inOrderWindow: (order: PixReconOrder, line: PixReconLine) => boolean;
    /** Linhas já usadas como sugestão de outro pedido. */
    taken: Set<string>;
    /** Pedidos que ainda podem ser donos de Pix livre. */
    openOrders: PixReconOrder[];
  },
): Decision {
  const { input } = ctx;
  const check = input.proofCheckByOrderId.get(order.id) ?? null;
  const holds = input.holdsByOrderId.get(order.id) ?? [];

  // 1. Duplicado
  const repeatedProof = holds.find((hold) => hold.source === "whatsapp_group" && hold.otherOrderId);
  if (repeatedProof) {
    const other = repeatedProof.otherOrderNumber
      ? (isExternalOrderRef(repeatedProof.otherOrderId) ? `pedido #${repeatedProof.otherOrderNumber} da Ka` : `pedido #${repeatedProof.otherOrderNumber}`)
      : "outro pedido";
    return { status: "duplicado", reason: `Mesmo comprovante já usado no ${other}`, line: null, suggestionLineIds: [] };
  }
  if (check?.status === "needs_review" && check.reason === "deposit_other_order") {
    return { status: "duplicado", reason: REVIEW_REASON_LABEL.deposit_other_order, line: null, suggestionLineIds: [] };
  }

  // 2. Depósito gravado
  if (order.bankDepositFitid && DONE_DEPOSIT.has(String(order.bankDepositMatchStatus || ""))) {
    const line: PixReconLineView = {
      payerName: order.bankDepositPayerName,
      amountCents: order.bankDepositAmountCents ?? order.totalCents,
      postedDate: String(order.bankDepositPostedAt || ""),
      postedTime: null,
      source: order.bankDepositFitid.startsWith("bmcp:") ? "banco_mcp" : order.bankDepositFitid.startsWith("wa-csv:") ? "group" : "ofx",
    };
    if (order.bankDepositAmountCents != null && order.bankDepositAmountCents !== order.totalCents) {
      return {
        status: "divergente",
        reason: `Depósito gravado com valor diferente (${brl(order.bankDepositAmountCents)})`,
        line,
        suggestionLineIds: [],
      };
    }
    return {
      status: "conferido",
      reason: order.bankDepositMatchStatus === "confirmed_100" ? "Depósito confirmado 100% no extrato" : "Depósito conferido no extrato",
      line,
      suggestionLineIds: [],
    };
  }

  // 3. Linha reservada pelo comprovante ✅ deste pedido
  const claimedLines = input.lines.filter((line) => input.claimByLineId.get(line.id) === order.id);
  const claimedExact = claimedLines.find((line) => line.amountCents === order.totalCents);
  if (claimedExact) {
    return { status: "conferido", reason: "Pix do comprovante achado no extrato", line: lineView(claimedExact), suggestionLineIds: [] };
  }
  if (claimedLines[0]) {
    // O valor do pedido mudou depois que o comprovante casou com o Pix.
    return {
      status: "divergente",
      reason: `Pix do comprovante com valor diferente do pedido (${brl(claimedLines[0].amountCents)})`,
      line: lineView(claimedLines[0]),
      suggestionLineIds: [],
    };
  }

  const candidates = ctx.freeLines.filter((line) => !ctx.taken.has(line.id) && ctx.inOrderWindow(order, line));
  // Pix com o nome de OUTRO cliente com pedido na janela: é desse cliente, não serve de terceiro aqui.
  const namedForOtherOrder = (line: PixReconLine): boolean => ctx.exactNameLineIds.has(line.id)
    || ctx.openOrders.some((other) => other.id !== order.id && ctx.inOrderWindow(other, line)
      && payerNameMatches(other.clientName, line.payerName));

  // 4. Conferência do comprovante em revisão: o Pix desse valor (com o nome
  // do cliente, se houver) fica com este pedido e não vira sugestão de outro.
  if (check?.status === "needs_review" && check.reason && check.reason !== "not_in_statement") {
    const sameAmount = candidates.filter((line) => line.amountCents === order.totalCents);
    const reviewed = sameAmount.find((line) => payerNameMatches(order.clientName, line.payerName))
      ?? sameAmount.find((line) => !namedForOtherOrder(line))
      ?? null;
    return {
      status: "divergente",
      reason: REVIEW_REASON_LABEL[check.reason],
      line: reviewed ? lineView(reviewed) : null,
      suggestionLineIds: reviewed ? [reviewed.id] : [],
    };
  }

  // 5. Pix com valor e nome do pedido, ainda sem depósito gravado
  const exact = candidates.filter((line) => line.amountCents === order.totalCents && payerNameMatches(order.clientName, line.payerName));
  if (exact.length > 0) {
    return {
      status: "divergente",
      reason: exact.length > 1
        ? "Há mais de um Pix com o nome e o valor do pedido: a loja não confirma sozinha"
        : "Pix com o nome e o valor do pedido no extrato, ainda sem confirmação automática",
      line: lineView(exact[0]!),
      suggestionLineIds: [exact[0]!.id],
    };
  }

  // 6/7. Mesmo nome, valor diferente
  const sameName = candidates
    .filter((line) => !ctx.exactNameLineIds.has(line.id) && line.amountCents !== order.totalCents
      && payerNameMatches(order.clientName, line.payerName))
    .sort((a, b) => b.amountCents - a.amountCents);
  // Só o Pix escolhido fica com este pedido; os outros com o nome do
  // cliente seguem livres pra outro pedido dele (e não vão pra "não
  // identificado": ver possibleForSomeOrder).
  const others = sameName.length > 1 ? ` (e mais ${sameName.length - 1} Pix com o nome do cliente)` : "";
  const smaller = sameName.find((line) => line.amountCents < order.totalCents);
  if (smaller) {
    return {
      status: "parcial",
      reason: `Pix de ${brl(smaller.amountCents)} com o nome do cliente: faltam ${brl(order.totalCents - smaller.amountCents)}${others}`,
      line: lineView(smaller),
      suggestionLineIds: [smaller.id],
    };
  }
  const bigger = sameName.find((line) => line.amountCents > order.totalCents);
  if (bigger) {
    return {
      status: "divergente",
      reason: `Pix de ${brl(bigger.amountCents)} com o nome do cliente: valor diferente do pedido${others}`,
      line: lineView(bigger),
      suggestionLineIds: [bigger.id],
    };
  }

  // 8. Mesmo valor, outro nome (pode ser terceiro)
  const sameValue = candidates.filter((line) => line.amountCents === order.totalCents
    && !namedForOtherOrder(line)
    && !input.kaAmountsCents.has(line.amountCents));
  if (sameValue.length > 0) {
    return {
      status: "divergente",
      reason: sameValue.length > 1
        ? `${sameValue.length} Pix desse valor com outro nome (pode ser de terceiro)`
        : "Pix desse valor com outro nome (pode ser de terceiro)",
      line: lineView(sameValue[0]!),
      suggestionLineIds: [sameValue[0]!.id],
    };
  }

  // 9. Pendente
  const proofWaiting = check && (check.status === "awaiting_statement" || check.reason === "not_in_statement");
  return {
    status: "pendente",
    reason: proofWaiting ? REVIEW_REASON_LABEL.not_in_statement : "Pix ainda não achado no extrato",
    line: null,
    suggestionLineIds: [],
  };
}
