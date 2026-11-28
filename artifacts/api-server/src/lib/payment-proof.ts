import crypto from "crypto";

/** Foto de celular cabe. Acima disso a pré-confirmação recusa o arquivo. */
export const PAYMENT_PROOF_MAX_BYTES = 8 * 1024 * 1024;
const MAX_DATA_URL_CHARS = 12_000_000;

export const PAYMENT_PROOF_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "application/pdf",
] as const;

export type PaymentProofMime = (typeof PAYMENT_PROOF_MIME_TYPES)[number];

const MIME_EXT: Record<PaymentProofMime, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
};

const TYPE_MESSAGE = "Use uma imagem JPG, PNG, WEBP ou GIF, ou um PDF.";
const SIZE_MESSAGE = "Comprovante grande demais. O máximo é 8 MB.";
const R2_KEY_RE = /^uploads\/payment-proofs\/[a-zA-Z0-9_-]{1,80}\/[a-f0-9]{32}\.bin$/;

export type ProofBlobStore = {
  put(key: string, body: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | null>;
};

export type ProofFailure = {
  ok: false;
  status: 400 | 404 | 503;
  error: string;
  message: string;
};

function fail(status: ProofFailure["status"], error: string, message: string): ProofFailure {
  return { ok: false, status, error, message };
}

function normalizeDeclaredMime(mime: string): string {
  const value = mime.toLowerCase();
  if (value === "image/jpg" || value === "image/pjpeg") return "image/jpeg";
  if (value === "image/x-png") return "image/png";
  if (value === "application/x-pdf") return "application/pdf";
  return value;
}

export function detectPaymentProofMime(buffer: Buffer): PaymentProofMime | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (
    buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) return "image/png";
  if (buffer.length >= 6) {
    const gif = buffer.subarray(0, 6).toString("ascii");
    if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  }
  if (
    buffer.length >= 12
    && buffer.subarray(0, 4).toString("ascii") === "RIFF"
    && buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) return "image/webp";
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  return null;
}

/** Confere o arquivo de verdade (bytes), não só o nome que o celular mandou. */
export function inspectPaymentProof(raw: unknown): { ok: true; buffer: Buffer; mime: PaymentProofMime } | ProofFailure {
  const value = String(raw ?? "").trim();
  if (!value) return fail(400, "EMPTY", "Arquivo vazio.");
  if (/^https?:\/\//i.test(value)) return fail(400, "INVALID_INPUT", "Envie o arquivo do comprovante.");
  if (value.length > MAX_DATA_URL_CHARS) return fail(400, "TOO_LARGE", SIZE_MESSAGE);
  const match = value.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i);
  if (!match) return fail(400, "INVALID_TYPE", TYPE_MESSAGE);
  const declared = normalizeDeclaredMime(match[1]);
  let buffer: Buffer;
  try {
    buffer = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  } catch {
    return fail(400, "INVALID_TYPE", TYPE_MESSAGE);
  }
  if (!buffer.length) return fail(400, "EMPTY", "Arquivo vazio.");
  if (buffer.length > PAYMENT_PROOF_MAX_BYTES) return fail(400, "TOO_LARGE", SIZE_MESSAGE);
  const detected = detectPaymentProofMime(buffer);
  if (!detected || detected !== declared) return fail(400, "INVALID_TYPE", TYPE_MESSAGE);
  return { ok: true, buffer, mime: detected };
}

export function paymentProofExtension(mime: string): string {
  return MIME_EXT[mime as PaymentProofMime] || "bin";
}

export const PAYMENT_PROOF_SECRET_MIN = 32;

/** Chave própria já com trim. Vazia se for curta ou igual à chave do R2. */
export function paymentProofEncryptSecret(secret: string, legacy = ""): string {
  const value = String(secret || "").trim();
  const previous = String(legacy || "").trim();
  if (value.length < PAYMENT_PROOF_SECRET_MIN || (previous && value === previous)) return "";
  return value;
}

/** Só a chave própria, e só se tiver tamanho. A chave do R2 não cifra arquivo novo. */
export function paymentProofSecretFromEnv(env: Record<string, string | undefined>): string {
  return paymentProofEncryptSecret(env.PAYMENT_PROOF_SECRET || "", env.CLOUDFLARE_R2_SECRET_ACCESS_KEY || "");
}

/** Leitura: a chave própria primeiro. A do R2 só tenta abrir o que já foi gravado com ela. */
export function paymentProofReadSecrets(env: Record<string, string | undefined>): string[] {
  const current = paymentProofSecretFromEnv(env);
  const legacy = String(env.CLOUDFLARE_R2_SECRET_ACCESS_KEY || "").trim();
  const secrets: string[] = [];
  if (current) secrets.push(current);
  if (legacy && legacy !== current) secrets.push(legacy);
  return secrets;
}

export function warnPaymentProofSecretAtBoot(env: Record<string, string | undefined> = process.env): void {
  if (paymentProofSecretFromEnv(env)) return;
  console.warn("[payment-proof] PAYMENT_PROOF_SECRET ausente ou curta. Novo comprovante não será gravado.");
}

export function paymentProofSendAccess(input: { authenticated: boolean; role: string }):
  { ok: true } | { ok: false; status: 401 | 403; error: string; message: string } {
  if (!input.authenticated) {
    return { ok: false, status: 401, error: "UNAUTHORIZED", message: "Acesso não autorizado." };
  }
  if (String(input.role || "").trim().toLowerCase() === "vendedora") return { ok: true };
  return { ok: false, status: 403, error: "FORBIDDEN", message: "Só a vendedora pode pré-confirmar." };
}

/** Qualquer sessão do admin abre. O login é o requireAdminAuth. Sem filtro de papel nem de quem enviou. */
export function paymentProofViewAccess(input: { authenticated: boolean }):
  { ok: true } | { ok: false; status: 401; error: string; message: string } {
  if (!input.authenticated) {
    return { ok: false, status: 401, error: "UNAUTHORIZED", message: "Acesso não autorizado." };
  }
  return { ok: true };
}

export function preconfirmProofPath(orderId: string): string {
  return `/api/admin/orders/${encodeURIComponent(String(orderId || "").trim())}/payment-preconfirm/proof`;
}

function proofKeyBytes(secret: string): Buffer {
  return crypto.createHash("sha256").update(`yury-payment-proof-v1\0${secret}`).digest();
}

export function sealPaymentProof(plain: Buffer, mime: string, secret: string): Buffer {
  if (!secret) throw new Error("PAYMENT_PROOF_SECRET_MISSING");
  const mimeBytes = Buffer.from(mime, "utf8");
  if (mimeBytes.length < 1 || mimeBytes.length > 64) throw new Error("PAYMENT_PROOF_MIME");
  const payload = Buffer.concat([Buffer.from([mimeBytes.length]), mimeBytes, plain]);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", proofKeyBytes(secret), iv);
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from("YPR1"), iv, tag, encrypted]);
}

export function openSealedPaymentProof(sealed: Buffer, secret: string): { buffer: Buffer; mime: PaymentProofMime } | null {
  if (!secret || sealed.length < 4 + 12 + 16 + 2) return null;
  if (sealed.subarray(0, 4).toString("ascii") !== "YPR1") return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", proofKeyBytes(secret), sealed.subarray(4, 16));
    decipher.setAuthTag(sealed.subarray(16, 32));
    const payload = Buffer.concat([decipher.update(sealed.subarray(32)), decipher.final()]);
    const mimeLen = payload[0] || 0;
    if (mimeLen < 1 || payload.length < 1 + mimeLen) return null;
    const mime = payload.subarray(1, 1 + mimeLen).toString("utf8");
    const buffer = payload.subarray(1 + mimeLen);
    const detected = detectPaymentProofMime(buffer);
    if (!detected || detected !== mime || buffer.length > PAYMENT_PROOF_MAX_BYTES) return null;
    return { buffer, mime: detected };
  } catch {
    return null;
  }
}

function safeOrderPart(orderId: string): string {
  const clean = String(orderId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
  return clean || "pedido";
}

export function isPublicProofReference(reference: string): boolean {
  return /^https?:\/\//i.test(String(reference || "").trim());
}

type StoredProof =
  | { kind: "data"; payload: string }
  | { kind: "r2"; key: string }
  | { kind: "enc"; payload: string };

function parseStoredReference(reference: string): StoredProof | null {
  const value = String(reference || "").trim();
  if (!value || isPublicProofReference(value)) return null;
  if (value.startsWith("data:")) return { kind: "data", payload: value };
  const pipe = value.indexOf("|");
  const head = pipe >= 0 ? value.slice(0, pipe) : value;
  if (head.startsWith("r2:")) {
    const key = head.slice(3);
    if (!R2_KEY_RE.test(key)) return null;
    return { kind: "r2", key };
  }
  if (head.startsWith("enc:")) return { kind: "enc", payload: head.slice(4) };
  return null;
}

export async function persistPaymentProof(input: {
  orderId: string;
  raw: string;
  secret: string;
  legacySecret?: string;
  store: ProofBlobStore | null;
  randomId?: string;
}): Promise<{ ok: true; reference: string; mime: PaymentProofMime; orderStatusUnchanged: true } | ProofFailure> {
  const parsed = inspectPaymentProof(input.raw);
  if (!parsed.ok) return parsed;
  const secret = paymentProofEncryptSecret(input.secret, input.legacySecret || "");
  if (!secret) {
    return fail(503, "STORAGE_UNAVAILABLE", "Não foi possível guardar o comprovante.");
  }
  const sealed = sealPaymentProof(parsed.buffer, parsed.mime, secret);
  const id = input.randomId && /^[a-f0-9]{32}$/.test(input.randomId)
    ? input.randomId
    : crypto.randomBytes(16).toString("hex");
  if (input.store) {
    const key = `uploads/payment-proofs/${safeOrderPart(input.orderId)}/${id}.bin`;
    try {
      await input.store.put(key, sealed);
      const reference = `r2:${key}|${parsed.mime}`;
      if (isPublicProofReference(reference)) {
        return fail(503, "STORAGE_UNAVAILABLE", "Não foi possível guardar o comprovante.");
      }
      return { ok: true, reference, mime: parsed.mime, orderStatusUnchanged: true };
    } catch {
      // Sem o R2, o arquivo cifrado fica na pré-confirmação. Continua fora da URL pública.
    }
  }
  const reference = `enc:${sealed.toString("base64")}|${parsed.mime}`;
  if (isPublicProofReference(reference) || reference.length > 16_000_000) {
    return fail(503, "STORAGE_UNAVAILABLE", "Não foi possível guardar o comprovante.");
  }
  return { ok: true, reference, mime: parsed.mime, orderStatusUnchanged: true };
}

function secretsToTry(secret: string | readonly string[]): string[] {
  const list = Array.isArray(secret) ? secret : [secret];
  return list.map((item) => String(item || "").trim()).filter((item) => item.length > 0);
}

export async function openPaymentProof(input: {
  reference: string;
  secret: string | readonly string[];
  store: ProofBlobStore | null;
}): Promise<{ ok: true; body: Buffer; mime: PaymentProofMime; filename: string } | ProofFailure> {
  const stored = parseStoredReference(input.reference);
  if (!stored) return fail(404, "NOT_FOUND", "Este pedido não tem comprovante.");
  if (stored.kind === "data") {
    const parsed = inspectPaymentProof(stored.payload);
    if (!parsed.ok) return fail(404, "NOT_FOUND", "Este pedido não tem comprovante.");
    return {
      ok: true,
      body: parsed.buffer,
      mime: parsed.mime,
      filename: `comprovante.${paymentProofExtension(parsed.mime)}`,
    };
  }
  let sealed: Buffer | null = null;
  if (stored.kind === "r2") {
    if (!input.store) return fail(503, "STORAGE_UNAVAILABLE", "Não foi possível abrir o comprovante.");
    try {
      sealed = await input.store.get(stored.key);
    } catch {
      return fail(503, "STORAGE_UNAVAILABLE", "Não foi possível abrir o comprovante.");
    }
    if (!sealed) return fail(404, "NOT_FOUND", "Este pedido não tem comprovante.");
  } else {
    sealed = Buffer.from(stored.payload, "base64");
  }
  let opened: { buffer: Buffer; mime: PaymentProofMime } | null = null;
  for (const candidate of secretsToTry(input.secret)) {
    opened = openSealedPaymentProof(sealed, candidate);
    if (opened) break;
  }
  if (!opened) return fail(404, "NOT_FOUND", "Este pedido não tem comprovante.");
  return {
    ok: true,
    body: opened.buffer,
    mime: opened.mime,
    filename: `comprovante.${paymentProofExtension(opened.mime)}`,
  };
}

/**
 * A coluna do pedido aparece na conta do cliente.
 * Data URL, chave do R2 e o blob cifrado ficam só na pré-confirmação.
 */
export function orderProofFromPreconfirm(stored: string | null | undefined): string | null {
  const value = String(stored || "").trim();
  if (!/^https?:\/\//i.test(value)) return null;
  if (/payment-proofs/i.test(value)) return null;
  if (value.length > 2000) return null;
  return value;
}

export function proofResponseHeaders(mime: string, filename: string): Record<string, string> {
  return {
    "Content-Type": mime,
    "Content-Disposition": `inline; filename="${filename}"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  };
}
