export function roundOrderMoney(value: unknown): number {
  const n = Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
  return Number.isFinite(n) ? n : 0;
}

export function effectivePrepaidAmount(
  paidAmount: number | string | null | undefined,
  storeCreditFromEdit: number | string | null | undefined,
  storeCreditWithheldFromEdit?: number | string | null,
): number {
  const paid = roundOrderMoney(paidAmount);
  const alreadySettled = Math.max(0, roundOrderMoney(storeCreditFromEdit))
    + Math.max(0, roundOrderMoney(storeCreditWithheldFromEdit));
  return roundOrderMoney(Math.max(0, paid - alreadySettled));
}

export type OrderCoverInput = {
  paidAmount?: number | string | null;
  storeCreditUsed?: number | string | null;
  storeCreditFromEdit?: number | string | null;
  storeCreditWithheldFromEdit?: number | string | null;
  status?: string | null;
  total?: number | string | null;
  /** Na edição, o total de antes. Pedido pago antigo sem paidAmount fica quitado nesse valor. */
  legacyCoveredTotal?: number | string | null;
};

function isLegacySettledStatus(status: string | null | undefined): boolean {
  const value = String(status || "").trim().toLowerCase();
  return value === "paid" || value === "completed";
}

/**
 * Invariante do dinheiro do pedido:
 * - Pedido pendente sem PIX (`paidAmount` vazio) e com `storeCreditUsed`:
 *   checkout e abate já tiraram o crédito do `total`. `total` é o que ainda falta cobrar.
 *   Não subtrair o crédito de novo.
 * - Pedido pago, concluído ou aguardando diferença: `total` é o preço cheio.
 *   Coberto = PIX real − devolvido + crédito aplicado. A cobrar = total − coberto.
 * - Pedido pago antigo, sem `paidAmount` e sem crédito, continua quitado no total.
 */
export function creditAlreadyNettedFromTotal(input: OrderCoverInput): boolean {
  if (roundOrderMoney(input.paidAmount) > 0) return false;
  if (roundOrderMoney(input.storeCreditUsed) <= 0) return false;
  const status = String(input.status || "").trim().toLowerCase();
  return status === "pending";
}

/**
 * Um só valor coberto: PIX real − o que já saiu + crédito já aplicado.
 * No pendente líquido, o coberto é só o crédito (ele já não está no total).
 */
export function coveredOrderAmount(input: OrderCoverInput): number {
  const paid = roundOrderMoney(input.paidAmount);
  const applied = Math.max(0, roundOrderMoney(input.storeCreditUsed));
  const returned = Math.max(0, roundOrderMoney(input.storeCreditFromEdit))
    + Math.max(0, roundOrderMoney(input.storeCreditWithheldFromEdit));
  if (creditAlreadyNettedFromTotal(input)) return roundOrderMoney(applied + paid);
  if (paid <= 0 && applied <= 0 && returned <= 0) {
    if (!isLegacySettledStatus(input.status)) return 0;
    const base = input.legacyCoveredTotal != null ? input.legacyCoveredTotal : input.total;
    return roundOrderMoney(base);
  }
  return roundOrderMoney(Math.max(0, paid - returned + applied));
}

/** O que ainda falta cobrar, sem contar o crédito duas vezes. */
export function amountStillToCollect(input: OrderCoverInput): number {
  const total = roundOrderMoney(input.total);
  if (creditAlreadyNettedFromTotal(input)) return total > 0.01 ? total : 0;
  const covered = coveredOrderAmount(input);
  const due = roundOrderMoney(total - covered);
  return due > 0.01 ? due : 0;
}

export type OrderEditCoverage = {
  covered: number;
  /** Crédito já aplicado que volta para a carteira. */
  creditReturned: number;
  nextStoreCreditUsed: number;
  /** Sobra do PIX, no caminho antigo da carteira. */
  paidSurplus: number;
};

/**
 * Quanto ainda dá para devolver: valor coberto − novo total.
 * O crédito aplicado volta primeiro. O que sobrar do PIX segue storeCreditFromEdit.
 */
export function orderEditCoverageAdjustment(input: OrderCoverInput & { newTotal: number }): OrderEditCoverage {
  const covered = coveredOrderAmount(input);
  const applied = Math.max(0, roundOrderMoney(input.storeCreditUsed));
  const excess = roundOrderMoney(covered - roundOrderMoney(input.newTotal));
  if (excess <= 0.01) {
    return { covered, creditReturned: 0, nextStoreCreditUsed: applied, paidSurplus: 0 };
  }
  const creditReturned = roundOrderMoney(Math.min(applied, excess));
  const paidSurplus = roundOrderMoney(Math.max(0, excess - creditReturned));
  return {
    covered,
    creditReturned,
    nextStoreCreditUsed: roundOrderMoney(applied - creditReturned),
    paidSurplus: paidSurplus > 0.01 ? paidSurplus : 0,
  };
}

/**
 * Quanto ainda dá para mandar à carteira: valor coberto − novo total.
 * Já creditado e já retido na loja saem dessa conta. O crédito aplicado entra.
 */
export function computeOrderEditSurplus(input: OrderCoverInput & { newTotal: number }): number {
  const paid = roundOrderMoney(input.paidAmount);
  if (paid <= 0 && roundOrderMoney(input.storeCreditUsed) <= 0) return 0;
  const adjustment = orderEditCoverageAdjustment(input);
  const surplus = roundOrderMoney(adjustment.creditReturned + adjustment.paidSurplus);
  return surplus > 0.01 ? surplus : 0;
}

export type OrderEditSurplusDisposition = {
  covered: number;
  /** O que entra na carteira. Com a caixa marcada, fica zero. */
  walletCredit: number;
  nextStoreCreditUsed: number;
  /** Sobra do PIX que fica na loja. */
  withheldIncrease: number;
  /** Sobra do PIX que foi para a carteira. */
  fromEditIncrease: number;
};

/**
 * A caixa "não enviar saldo" retém o crédito já aplicado e a sobra do PIX.
 * Sem a caixa, os dois vão para a carteira. Nenhum dos dois nasce de paidAmount vazio.
 */
export function planOrderEditSurplusDisposition(input: OrderCoverInput & {
  newTotal: number;
  skipWallet?: boolean;
}): OrderEditSurplusDisposition {
  const adjustment = orderEditCoverageAdjustment(input);
  if (input.skipWallet) {
    return {
      covered: adjustment.covered,
      walletCredit: 0,
      nextStoreCreditUsed: adjustment.nextStoreCreditUsed,
      withheldIncrease: adjustment.paidSurplus,
      fromEditIncrease: 0,
    };
  }
  return {
    covered: adjustment.covered,
    walletCredit: roundOrderMoney(adjustment.creditReturned + adjustment.paidSurplus),
    nextStoreCreditUsed: adjustment.nextStoreCreditUsed,
    withheldIncrease: 0,
    fromEditIncrease: adjustment.paidSurplus,
  };
}

export function nextStatusAfterOrderEdit(input: {
  currentStatus: string;
  newTotal: number;
  paidAmount: number | null | undefined;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
  isPaidStatus: boolean;
  previousTotal: number;
  storeCreditUsed?: number | null;
}): string {
  const status = String(input.currentStatus || "").trim().toLowerCase();
  if (status === "cancelled" || status === "canceled" || status === "cancelado") {
    return input.currentStatus;
  }

  const covered = coveredOrderAmount({
    ...input,
    status: input.currentStatus,
    legacyCoveredTotal: input.previousTotal,
  });
  if (covered > 0) {
    if (roundOrderMoney(input.newTotal) > covered + 0.01) {
      // Concluído não volta para a fila. Pago fica segurado até a diferença.
      if (status === "completed") return input.currentStatus;
      return "awaiting_payment";
    }
    if (status === "paid" || status === "completed") return input.currentStatus;
    return "paid";
  }

  if (input.isPaidStatus && roundOrderMoney(input.newTotal) > roundOrderMoney(input.previousTotal) + 0.01) {
    if (status === "completed") return input.currentStatus;
    return "awaiting_payment";
  }

  return input.currentStatus;
}

/**
 * Diferença de pedido já pago. No pendente líquido não há diferença:
 * o PIX pendente já é o total.
 */
export function openEditBalance(input: OrderCoverInput): number {
  if (creditAlreadyNettedFromTotal(input)) return 0;
  const covered = coveredOrderAmount(input);
  if (covered <= 0) return 0;
  const due = roundOrderMoney(roundOrderMoney(input.total) - covered);
  return due > 0.01 ? due : 0;
}

/** Receita já recebida. A diferença em aberto não entra. Sem cobertura, vale o total. */
export function recognizedOrderReceipt(input: OrderCoverInput): number {
  const total = roundOrderMoney(input.total);
  const applied = Math.max(0, roundOrderMoney(input.storeCreditUsed));
  if (total <= 0.01 && applied > 0) return applied;
  const covered = coveredOrderAmount(input);
  if (covered <= 0) return total;
  return roundOrderMoney(Math.min(total, Math.max(0, covered)));
}

/**
 * Edição de pendente líquido grava o que ainda falta (preço − crédito),
 * não o preço cheio. O PIX antigo é substituído por esse valor, não somado.
 */
export function pendingNetEditSettlement(input: OrderCoverInput & {
  merchandiseTotal: number;
  skipWallet?: boolean;
}): { storedTotal: number; status: string; amountToCollect: number; replacesPendingPix: boolean } | null {
  if (!creditAlreadyNettedFromTotal(input)) return null;
  const plan = planOrderEditSurplusDisposition({
    ...input,
    newTotal: input.merchandiseTotal,
  });
  const amountToCollect = roundOrderMoney(Math.max(0, roundOrderMoney(input.merchandiseTotal) - plan.nextStoreCreditUsed));
  const storedTotal = amountToCollect <= 0.01 ? plan.nextStoreCreditUsed : amountToCollect;
  const previousDue = roundOrderMoney(input.total);
  return {
    storedTotal,
    status: amountToCollect <= 0.01 ? "paid" : "pending",
    amountToCollect,
    replacesPendingPix: amountToCollect > 0.01 && Math.abs(amountToCollect - previousDue) > 0.01,
  };
}

export const OPEN_BALANCE_HOLD_MESSAGE = "Este pedido tem diferença em aberto. Quite a diferença antes de enviar ou emitir etiqueta.";

export function shouldFillMissingPaidAmount(input: {
  paidAmount: number | null | undefined;
  isPaidStatus: boolean;
  storeCreditUsed?: number | null;
}): boolean {
  if (roundOrderMoney(input.storeCreditUsed) > 0) return false;
  return roundOrderMoney(input.paidAmount) <= 0 && input.isPaidStatus;
}

export function isConfirmedPaidOrderStatus(status: unknown): boolean {
  const value = String(status || "").trim().toLowerCase();
  return value === "paid" || value === "completed";
}

function pushProof(urls: string[], value: unknown) {
  const text = String(value || "").trim();
  if (!text || urls.includes(text)) return;
  urls.push(text);
}

/** Lista estável: o comprovante único entra na frente se ainda não estiver na galeria. */
export function listPaymentProofs(
  proofUrl: string | null | undefined,
  proofUrls: string[] | string | null | undefined,
): string[] {
  const urls: string[] = [];
  if (Array.isArray(proofUrls)) {
    for (const item of proofUrls) pushProof(urls, item);
  } else if (typeof proofUrls === "string" && proofUrls.trim()) {
    try {
      const parsed = JSON.parse(proofUrls) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) pushProof(urls, item);
      }
    } catch {
      pushProof(urls, proofUrls);
    }
  }
  const single = String(proofUrl || "").trim();
  if (single && !urls.includes(single)) urls.unshift(single);
  return urls;
}

export type SellerItemEditActor = {
  role: "admin" | "vendedora";
  isPrimary: boolean;
};

export type SellerItemEditPlan = {
  allowed: boolean;
  status: string;
  proofUrl: string | null;
  proofUrls: string[];
  mustResubmitProofs: boolean;
};

/**
 * Vendedor limitado (admin sem acesso global) edita item com comprovantes já anexados.
 * A vendedora continua sem esta rota. Comprovante antigo não sai e não precisa ser enviado de novo.
 * Total maior que o pago segura o pedido. Total menor ou igual mantém o status. Concluído não muda.
 */
export function planSellerOrderItemEdit(input: {
  actor: SellerItemEditActor;
  currentStatus: string;
  previousTotal: number;
  newTotal: number;
  paidAmount: number | null | undefined;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
  storeCreditUsed?: number | null;
  proofUrl?: string | null;
  proofUrls?: string[] | string | null;
}): SellerItemEditPlan {
  const proofUrls = listPaymentProofs(input.proofUrl, input.proofUrls);
  const proofUrl = String(input.proofUrl || "").trim() || proofUrls[0] || null;
  const status = String(input.currentStatus || "");
  if (input.actor.role === "vendedora") {
    return {
      allowed: false,
      status,
      proofUrl,
      proofUrls,
      mustResubmitProofs: false,
    };
  }

  const isPaidStatus = isConfirmedPaidOrderStatus(status);
  const paidAmount = shouldFillMissingPaidAmount({
    paidAmount: input.paidAmount,
    isPaidStatus,
    storeCreditUsed: input.storeCreditUsed,
  })
    ? input.previousTotal
    : input.paidAmount;
  const nextStatus = nextStatusAfterOrderEdit({
    currentStatus: status,
    newTotal: input.newTotal,
    paidAmount,
    storeCreditFromEdit: input.storeCreditFromEdit,
    storeCreditWithheldFromEdit: input.storeCreditWithheldFromEdit,
    storeCreditUsed: input.storeCreditUsed,
    isPaidStatus,
    previousTotal: input.previousTotal,
  });

  return {
    allowed: true,
    status: nextStatus,
    proofUrl,
    proofUrls,
    mustResubmitProofs: false,
  };
}
