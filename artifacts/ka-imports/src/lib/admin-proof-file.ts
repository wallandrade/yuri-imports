export const ADMIN_PROOF_MAX_BYTES = 5 * 1024 * 1024;

const PROOF_DATA = /^data:(image\/(?:png|jpeg|webp)|application\/pdf);base64,([A-Za-z0-9+/]+={0,2})$/;

export function adminProofDataError(value: string): string | null {
  const text = String(value || "").trim();
  const match = PROOF_DATA.exec(text);
  if (!match) return "Use JPG, PNG, WEBP ou PDF.";
  const payload = match[2] || "";
  if (payload.length % 4 !== 0) return "Comprovante inválido.";
  const bytes = Math.floor((payload.replace(/=+$/, "").length * 3) / 4);
  if (bytes <= 0 || bytes > ADMIN_PROOF_MAX_BYTES) return "Arquivo muito grande. Máximo 5MB.";
  return null;
}

function readFile(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Não foi possível ler o comprovante."));
    reader.readAsDataURL(file);
  });
}

function compressToJpeg(source: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const fail = () => reject(new Error("Use JPG, PNG, WEBP ou PDF."));
    img.onload = () => {
      let edge = 1600;
      let quality = 0.82;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const scale = Math.min(1, edge / Math.max(img.width || 1, img.height || 1));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round((img.width || 1) * scale));
        canvas.height = Math.max(1, Math.round((img.height || 1) * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          fail();
          return;
        }
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const jpeg = canvas.toDataURL("image/jpeg", quality);
        if (!adminProofDataError(jpeg)) {
          resolve(jpeg);
          return;
        }
        edge = Math.round(edge * 0.75);
        quality = Math.max(0.45, quality - 0.12);
      }
      reject(new Error("Arquivo muito grande. Máximo 5MB."));
    };
    img.onerror = fail;
    img.src = source;
  });
}

/** Converte foto de celular (inclusive HEIC que o navegador abre) em JPEG. PDF segue como está. */
export async function prepareAdminProofDataUrl(file: File): Promise<string> {
  const type = String(file.type || "").toLowerCase();
  const name = String(file.name || "").toLowerCase();
  const isPdf = type === "application/pdf" || name.endsWith(".pdf");
  if (isPdf) {
    if (file.size > ADMIN_PROOF_MAX_BYTES) throw new Error("Arquivo muito grande. Máximo 5MB.");
    const url = await readFile(file);
    const problem = adminProofDataError(url);
    if (problem) throw new Error(problem);
    return url;
  }
  const raw = await readFile(file);
  if (!raw.startsWith("data:image/")) throw new Error("Use JPG, PNG, WEBP ou PDF.");
  return compressToJpeg(raw);
}
