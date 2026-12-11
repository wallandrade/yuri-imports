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
