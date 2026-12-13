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
  storeCreditUsed?: number | null;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
}): { covered: number; toWallet: number; keptInStore: number; increase: number } {
  const paid = Number(input.paidAmount || 0);
  const applied = Math.max(0, Number(input.storeCreditUsed || 0));
  const settled = Math.max(0, Number(input.storeCreditFromEdit || 0))
    + Math.max(0, Number(input.storeCreditWithheldFromEdit || 0));
  const covered = roundEditMoney(Math.max(0, (paid > 0 ? paid - settled : 0) + applied));
  const orderTotal = Number(input.orderTotal || 0);
  const surplus = roundEditMoney(Math.max(0, covered - Number(input.newTotal || 0)));
  const increase = paid > 0
    ? roundEditMoney(Math.max(0, Number(input.newTotal || 0) - covered))
    : roundEditMoney(Math.max(0, Number(input.newTotal || 0) - orderTotal));
  if (input.keepInStore) {
    return { covered, toWallet: 0, keptInStore: surplus, increase };
  }
  return { covered, toWallet: surplus, keptInStore: 0, increase };
}

/** Diferença ainda não paga. Sem valor pago, não segura o pedido. */
export function openOrderEditBalance(input: {
  total?: number | null;
  paidAmount?: number | null;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
  storeCreditUsed?: number | null;
}): number {
  const paid = Number(input.paidAmount || 0);
  if (!(paid > 0)) return 0;
  const settled = Math.max(0, Number(input.storeCreditFromEdit || 0))
    + Math.max(0, Number(input.storeCreditWithheldFromEdit || 0));
  const prepaid = Math.max(0, paid - settled);
  const covered = prepaid + Math.max(0, Number(input.storeCreditUsed || 0));
  const due = Math.round((Number(input.total || 0) - covered + Number.EPSILON) * 100) / 100;
  return due > 0.01 ? due : 0;
}
