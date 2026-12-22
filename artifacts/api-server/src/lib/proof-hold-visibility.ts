/**
 * Quando um aviso de "PIX segurado" aparece no admin.
 *
 * Comprovante mandado no grupo interno (source "whatsapp_group") que ainda
 * está aguardando o extrato fica guardado, sem card: o card só aparece
 * quando o extrato for lido e não confirmar sozinho o Pix (conferência
 * manual) ou quando confirmar e falta o Wallace aprovar.
 *
 * Sempre aparece na hora:
 * - comprovante repetido (mesma imagem em outro pedido): sinal de fraude;
 * - pendência de outra origem (2º pedido do mesmo cliente, PR 82);
 * - comprovante sem conferência de extrato registrada (tabelas de extrato
 *   ausentes, falha ao registrar, ou aviso antigo de antes desta regra).
 */

export const PROOF_GROUP_HOLD_SOURCE = "whatsapp_group";

export type ProofHoldVisibilityInput = {
  source: string | null | undefined;
  otherOrderId: string | null | undefined;
  /** Status da conferência de extrato mais nova deste aviso (null = nenhuma). */
  statementStatus: string | null | undefined;
};

export function isProofHoldVisible(input: ProofHoldVisibilityInput): boolean {
  if (String(input.source ?? "").trim() !== PROOF_GROUP_HOLD_SOURCE) return true;
  if (String(input.otherOrderId ?? "").trim()) return true;
  return String(input.statementStatus ?? "").trim() !== "awaiting_statement";
}
