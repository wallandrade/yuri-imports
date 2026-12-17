import {
  amountStillToCollect,
  coveredOrderAmount,
  creditAlreadyNettedFromTotal,
  openEditBalance,
  pendingNetEditSettlement,
} from "./order-money";

export type OrderProofSnapshot = {
  proofUrl?: string | null;
  proofUrls?: string[] | null;
};

function pushProof(urls: string[], value: unknown) {
  const text = String(value || "").trim();
  if (!text || urls.includes(text)) return;
  urls.push(text);
}

/**
 * Junta os comprovantes de antes da edição com os que a API devolveu.
 * Nenhum arquivo antigo sai da lista, então o vendedor não precisa enviar de novo.
 */
export function mergeOrderPaymentProofs(
  previous: OrderProofSnapshot | null | undefined,
  incoming: OrderProofSnapshot | null | undefined,
): { proofUrl: string | null; proofUrls: string[] } {
  const urls: string[] = [];
  for (const item of previous?.proofUrls || []) pushProof(urls, item);
  for (const item of incoming?.proofUrls || []) pushProof(urls, item);
  pushProof(urls, previous?.proofUrl);
  pushProof(urls, incoming?.proofUrl);
  const proofUrl = String(incoming?.proofUrl || previous?.proofUrl || "").trim() || urls[0] || null;
  if (proofUrl && !urls.includes(proofUrl)) urls.unshift(proofUrl);
  return { proofUrl, proofUrls: urls };
}

/** Comprovante que já estava no pedido não volta a ser obrigatório. */
export function orderEditRequiresResubmittedProofs(input: {
  previousProofCount: number;
  nextProofCount: number;
}): boolean {
  return input.previousProofCount > 0 && input.nextProofCount < input.previousProofCount;
}

function roundEditMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Prévia da edição. A redução só aparece quando o valor coberto (PIX real + crédito
 * aplicado) passa do novo total. Com a caixa marcada, nada volta para a carteira.
 */
export function previewOrderEditSettlement(input: {
  newTotal: number;
  keepInStore: boolean;
  paidAmount?: number | null;
  orderTotal?: number | null;
  status?: string | null;
  storeCreditUsed?: number | null;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
  surplusPendingReturn?: number | null;
  subtotal?: number | null;
  shippingCost?: number | null;
  insuranceAmount?: number | null;
  discountAmount?: number | null;
}): {
  covered: number;
  toWallet: number;
  keptInStore: number;
  /** Sobra que fica pendente. Não entra na carteira ao salvar. */
  pendingReturn: number;
  increase: number;
  /** PIX pendente é trocado por este valor. Não soma com o PIX antigo. */
  replacesPendingPix: boolean;
  amountToCollect: number;
} {
  const orderTotal = Number(input.orderTotal || 0);
  const merchandise = Number(input.newTotal || 0);
  const row = {
    paidAmount: input.paidAmount,
    storeCreditUsed: input.storeCreditUsed,
    storeCreditFromEdit: input.storeCreditFromEdit,
    storeCreditWithheldFromEdit: input.storeCreditWithheldFromEdit,
    surplusPendingReturn: input.surplusPendingReturn,
    status: input.status,
    total: orderTotal,
    subtotal: input.subtotal,
    shippingCost: input.shippingCost,
    insuranceAmount: input.insuranceAmount,
    discountAmount: input.discountAmount,
    legacyCoveredTotal: orderTotal,
  };
  const covered = coveredOrderAmount(row);
  const netEdit = pendingNetEditSettlement({
    ...row,
    merchandiseTotal: merchandise,
    skipWallet: input.keepInStore,
  });
  const surplus = creditAlreadyNettedFromTotal(row)
    ? roundEditMoney(Math.max(0, covered - merchandise))
    : covered > 0.01
      ? roundEditMoney(Math.max(0, covered - merchandise))
      : 0;
  const increase = netEdit
    ? 0
    : covered > 0.01
      ? roundEditMoney(Math.max(0, merchandise - covered))
      : roundEditMoney(Math.max(0, merchandise - orderTotal));
  const amountToCollect = netEdit
    ? netEdit.amountToCollect
    : amountStillToCollect({
      paidAmount: input.paidAmount,
      storeCreditUsed: input.storeCreditUsed,
      storeCreditFromEdit: input.storeCreditFromEdit,
      storeCreditWithheldFromEdit: input.storeCreditWithheldFromEdit,
      surplusPendingReturn: input.surplusPendingReturn,
      status: input.status,
      total: merchandise,
      legacyCoveredTotal: orderTotal,
    });
  const base = {
    covered,
    increase,
    replacesPendingPix: Boolean(netEdit?.replacesPendingPix),
    amountToCollect,
  };
  return { ...base, toWallet: 0, keptInStore: 0, pendingReturn: surplus };
}

/** Diferença ainda não paga. Usa o mesmo valor coberto da API. */
export function openOrderEditBalance(input: {
  total?: number | null;
  paidAmount?: number | null;
  status?: string | null;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
  storeCreditUsed?: number | null;
  surplusPendingReturn?: number | null;
  editDifferenceOpen: boolean | number | string | null;
}): number {
  return openEditBalance(input);
}
