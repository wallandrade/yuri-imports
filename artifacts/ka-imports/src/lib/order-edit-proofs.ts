import { coveredOrderAmount, openEditBalance } from "../../../api-server/src/lib/order-edit-surplus-policy.ts";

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
}): { covered: number; toWallet: number; keptInStore: number; increase: number } {
  const covered = coveredOrderAmount({
    paidAmount: input.paidAmount,
    storeCreditUsed: input.storeCreditUsed,
    storeCreditFromEdit: input.storeCreditFromEdit,
    storeCreditWithheldFromEdit: input.storeCreditWithheldFromEdit,
    status: input.status,
    total: input.orderTotal,
    legacyCoveredTotal: input.orderTotal,
  });
  const newTotal = Number(input.newTotal || 0);
  const orderTotal = Number(input.orderTotal || 0);
  const surplus = covered > 0.01
    ? roundEditMoney(Math.max(0, covered - newTotal))
    : 0;
  const increase = covered > 0.01
    ? roundEditMoney(Math.max(0, newTotal - covered))
    : roundEditMoney(Math.max(0, newTotal - orderTotal));
  if (input.keepInStore) {
    return { covered, toWallet: 0, keptInStore: surplus, increase };
  }
  return { covered, toWallet: surplus, keptInStore: 0, increase };
}

/** Diferença ainda não paga. Usa o mesmo valor coberto da API. */
export function openOrderEditBalance(input: {
  total?: number | null;
  paidAmount?: number | null;
  status?: string | null;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
  storeCreditUsed?: number | null;
}): number {
  return openEditBalance(input);
}
