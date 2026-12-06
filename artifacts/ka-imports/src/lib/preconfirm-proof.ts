/** O mesmo teto da API. Foto de celular entra; arquivo enorme não. */
export const PRECONFIRM_PROOF_MAX_BYTES = 8 * 1024 * 1024;
/** O JSON do comprovante passa pela Vercel, que corta o corpo perto de 4,5 MB. */
export const PRECONFIRM_UPLOAD_MAX_CHARS = 3_200_000;

const PROOF_EDGES = [1600, 1280, 960, 720];
const PROOF_QUALITIES = [0.72, 0.6, 0.48];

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

export class PreconfirmProofError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreconfirmProofError";
  }
}

export function preconfirmProofPixelSize(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const safeWidth = Math.max(1, Math.round(width) || 1);
  const safeHeight = Math.max(1, Math.round(height) || 1);
  const edge = Math.max(safeWidth, safeHeight);
  if (edge <= maxEdge) return { width: safeWidth, height: safeHeight };
  const scale = maxEdge / edge;
  return {
    width: Math.max(1, Math.round(safeWidth * scale)),
    height: Math.max(1, Math.round(safeHeight * scale)),
  };
}

type ProofImageSource = {
  width: number;
  height: number;
  close?: () => void;
  draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => void;
};

function renderProofJpeg(source: ProofImageSource, maxEdge: number, quality: number): string {
  const size = preconfirmProofPixelSize(source.width, source.height, maxEdge);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new PreconfirmProofError("Não foi possível reduzir a foto. Tente outra imagem.");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, size.width, size.height);
  source.draw(ctx, size.width, size.height);
  return canvas.toDataURL("image/jpeg", quality);
}

async function decodeProofImage(file: Blob): Promise<ProofImageSource> {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(file);
    return {
      width: bitmap.width,
      height: bitmap.height,
      close: () => bitmap.close(),
      draw: (ctx, width, height) => ctx.drawImage(bitmap, 0, 0, width, height),
    };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("IMAGE"));
      el.src = url;
    });
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      draw: (ctx, width, height) => ctx.drawImage(img, 0, 0, width, height),
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Foto vira JPEG menor. PDF pequeno segue inteiro. O pedido não muda aqui. */
export async function preparePreconfirmProofFile(file: Blob): Promise<string> {
  const type = String(file.type || "").trim().toLowerCase();
  if (type === "application/pdf") {
    const url = await readFileAsDataUrl(file);
    if (url.length > PRECONFIRM_UPLOAD_MAX_CHARS) {
      throw new PreconfirmProofError("PDF grande demais para enviar. Fotografe a tela ou use um PDF menor.");
    }
    return url;
  }

  let source: ProofImageSource;
  try {
    source = await decodeProofImage(file);
  } catch {
    throw new PreconfirmProofError("Não foi possível ler a foto. Escolha um JPG, PNG ou um PDF menor.");
  }
  try {
    let last = "";
    for (const edge of PROOF_EDGES) {
      for (const quality of PROOF_QUALITIES) {
        last = renderProofJpeg(source, edge, quality);
        if (last.length <= PRECONFIRM_UPLOAD_MAX_CHARS) return last;
      }
    }
    if (last.length > 0 && last.length <= PRECONFIRM_UPLOAD_MAX_CHARS) return last;
    throw new PreconfirmProofError("Não foi possível reduzir a foto o suficiente. Tire outra mais de perto do comprovante.");
  } finally {
    source.close?.();
  }
}
