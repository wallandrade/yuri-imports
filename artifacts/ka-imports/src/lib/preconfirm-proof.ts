/** O mesmo teto da API. Foto de celular entra; arquivo enorme não. */
export const PRECONFIRM_PROOF_MAX_BYTES = 8 * 1024 * 1024;

const ALLOWED = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "application/pdf",
]);

export function preconfirmProofClientError(file: { size: number; type: string } | null | undefined): string | null {
  if (!file || file.size <= 0) return "Arquivo vazio.";
  if (file.size > PRECONFIRM_PROOF_MAX_BYTES) return "Comprovante grande demais. O máximo é 8 MB.";
  const type = String(file.type || "").trim().toLowerCase();
  if (type && !ALLOWED.has(type)) return "Use uma imagem JPG, PNG, WEBP ou GIF, ou um PDF.";
  return null;
}

export function preconfirmProofPath(orderId: string): string {
  return `/api/admin/orders/${encodeURIComponent(String(orderId || "").trim())}/payment-preconfirm/proof`;
}

export function preconfirmProofOpenPath(item: { orderId: string; hasProof?: boolean; proofPath?: string | null }): string | null {
  const explicit = String(item.proofPath || "").trim();
  if (explicit.startsWith("/api/admin/orders/") && explicit.endsWith("/payment-preconfirm/proof")) return explicit;
  if (!item.hasProof) return null;
  return preconfirmProofPath(item.orderId);
}

export function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("READ_FAILED"));
    reader.readAsDataURL(file);
  });
}
