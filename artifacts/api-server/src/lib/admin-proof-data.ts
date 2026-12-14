export const ADMIN_PROOF_MAX_BYTES = 5 * 1024 * 1024;

const PROOF_DATA = /^data:(image\/(?:png|jpeg|webp)|application\/pdf);base64,([A-Za-z0-9+/]+={0,2})$/;

/** Comprovante do admin: PNG, JPEG, WEBP ou PDF, base64 íntegro, até 5 MB. */
export function adminProofDataError(value: unknown): string | null {
  const text = String(value || "").trim();
  const match = PROOF_DATA.exec(text);
  if (!match) return "Use JPG, PNG, WEBP ou PDF.";
  const payload = match[2] || "";
  if (payload.length % 4 !== 0) return "Comprovante inválido.";
  const decoded = Buffer.from(payload, "base64");
  if (!decoded.length) return "Comprovante inválido.";
  const again = decoded.toString("base64").replace(/=+$/, "");
  if (again !== payload.replace(/=+$/, "")) return "Comprovante inválido.";
  if (decoded.length > ADMIN_PROOF_MAX_BYTES) return "Arquivo muito grande. Máximo 5MB.";
  return null;
}
