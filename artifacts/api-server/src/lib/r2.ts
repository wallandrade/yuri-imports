import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import crypto from "crypto";
import { legacyProductImageUrl, productImageContentType, productImageKeyFromPublicUrl } from "./product-image-key";

const R2_ACCOUNT_ID_RAW = String(process.env.CLOUDFLARE_R2_ACCOUNT_ID || "").trim();
const R2_ACCESS_KEY_ID = String(process.env.CLOUDFLARE_R2_ACCESS_KEY_ID || "").trim();
const R2_SECRET_ACCESS_KEY = String(process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY || "").trim();
const R2_BUCKET_NAME = String(process.env.CLOUDFLARE_R2_BUCKET_NAME || "").trim();
const R2_PUBLIC_BASE_URL = String(process.env.CLOUDFLARE_R2_PUBLIC_BASE_URL || "").trim().replace(/\/$/, "");
const R2_S3_ENDPOINT = String(process.env.CLOUDFLARE_R2_S3_ENDPOINT || "").trim().replace(/\/$/, "");

function normalizeR2AccountId(value: string): string {
  const raw = String(value || "").trim();
  if (!raw) return "";

  // Accept common misconfigurations, like full endpoint or URL with path.
  const withoutProtocol = raw.replace(/^https?:\/\//i, "");
  const hostname = withoutProtocol.split("/")[0] || "";
  const fromEndpoint = hostname.match(/^([a-z0-9]+)\.r2\.cloudflarestorage\.com$/i)?.[1];
  if (fromEndpoint) return fromEndpoint;

  return raw;
}

const R2_ACCOUNT_ID = normalizeR2AccountId(R2_ACCOUNT_ID_RAW);

const allowedMimeTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf"]);

function getR2Client(): S3Client {
  if ((!R2_ACCOUNT_ID && !R2_S3_ENDPOINT) || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET_NAME || !R2_PUBLIC_BASE_URL) {
    throw new Error("CLOUDFLARE_R2_NOT_CONFIGURED");
  }

  const endpoint = R2_S3_ENDPOINT || `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;

  return new S3Client({
    region: "auto",
    endpoint,
    credentials: {
      accessKeyId: R2_ACCESS_KEY_ID,
      secretAccessKey: R2_SECRET_ACCESS_KEY,
    },
  });
}

function getExtensionFromMimeType(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "application/pdf":
      return "pdf";
    default:
      return "bin";
  }
}

export function isR2Configured(): boolean {
  return !!((R2_ACCOUNT_ID || R2_S3_ENDPOINT) && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET_NAME && R2_PUBLIC_BASE_URL);
}

export function getR2MissingConfig(): string[] {
  const missing: string[] = [];
  if (!R2_ACCOUNT_ID && !R2_S3_ENDPOINT) missing.push("CLOUDFLARE_R2_ACCOUNT_ID ou CLOUDFLARE_R2_S3_ENDPOINT");
  if (!R2_ACCESS_KEY_ID) missing.push("CLOUDFLARE_R2_ACCESS_KEY_ID");
  if (!R2_SECRET_ACCESS_KEY) missing.push("CLOUDFLARE_R2_SECRET_ACCESS_KEY");
  if (!R2_BUCKET_NAME) missing.push("CLOUDFLARE_R2_BUCKET_NAME");
  if (!R2_PUBLIC_BASE_URL) missing.push("CLOUDFLARE_R2_PUBLIC_BASE_URL");
  return missing;
}

export function parseImageDataUrl(dataUrl: string): { buffer: Buffer; mimeType: string } {
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) {
    throw new Error("INVALID_IMAGE_DATA_URL");
  }

  const mimeType = match[1].toLowerCase();
  if (!allowedMimeTypes.has(mimeType)) {
    throw new Error("UNSUPPORTED_IMAGE_TYPE");
  }

  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length) {
    throw new Error("EMPTY_IMAGE");
  }

  return { buffer, mimeType };
}

export async function uploadProductImageToR2(input: { dataUrl: string; productId?: string | null }): Promise<string> {
  const client = getR2Client();
  const { buffer, mimeType } = parseImageDataUrl(input.dataUrl);
  const extension = getExtensionFromMimeType(mimeType);
  const productPrefix = String(input.productId || "unassigned").trim() || "unassigned";
  const objectKey = `products/${productPrefix}/${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${extension}`;

  await client.send(new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: objectKey,
    Body: buffer,
    ContentType: mimeType,
    CacheControl: "public, max-age=31536000, immutable",
  }));

  return `${R2_PUBLIC_BASE_URL}/${objectKey}`;
}

export async function uploadOrderTrackingLabelToR2(input: { dataUrl: string; orderId?: string | null }): Promise<string> {
  const client = getR2Client();
  const { buffer, mimeType } = parseImageDataUrl(input.dataUrl);
  const extension = getExtensionFromMimeType(mimeType);
  const orderPrefix = String(input.orderId || "unassigned").trim() || "unassigned";
  const objectKey = `tracking-labels/${orderPrefix}/${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${extension}`;

  await client.send(new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: objectKey,
    Body: buffer,
    ContentType: mimeType,
    CacheControl: "public, max-age=31536000, immutable",
  }));

  return `${R2_PUBLIC_BASE_URL}/${objectKey}`;
}

export async function uploadBufferToR2(input: {
  buffer: Buffer;
  contentType: string;
  folder?: string;
  fileName?: string;
}): Promise<{ url: string; key: string }> {
  const client = getR2Client();
  const mimeType = String(input.contentType || "application/octet-stream").toLowerCase();
  const extension = getExtensionFromMimeType(mimeType);
  const folder = String(input.folder || "uploads").replace(/^\/+|\/+$/g, "") || "uploads";
  const safeName = String(input.fileName || `${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${extension}`)
    .replace(/[^a-zA-Z0-9._-]/g, "_");
  const objectKey = `${folder}/${safeName}`;

  await client.send(new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: objectKey,
    Body: input.buffer,
    ContentType: mimeType,
    ContentDisposition: `inline; filename="${safeName}"`,
    CacheControl: "public, max-age=31536000, immutable",
  }));

  return {
    url: `${R2_PUBLIC_BASE_URL}/${objectKey}`,
    key: objectKey,
  };
}

export async function uploadAdminImageToR2(input: { dataUrl: string; maxBytes: number }): Promise<string> {
  const client = getR2Client();
  const { buffer, mimeType } = parseImageDataUrl(input.dataUrl);
  if (buffer.length > input.maxBytes) throw new Error("IMAGE_TOO_LARGE");
  const extension = getExtensionFromMimeType(mimeType);
  const objectKey = `admin-images/${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${extension}`;

  await client.send(new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: objectKey,
    Body: buffer,
    ContentType: mimeType,
    CacheControl: "public, max-age=31536000, immutable",
  }));

  return `${R2_PUBLIC_BASE_URL}/${objectKey}`;
}

export async function uploadWhatsappGroupImageToR2(input: { dataUrl: string }): Promise<string> {
  const client = getR2Client();
  const { buffer, mimeType } = parseImageDataUrl(input.dataUrl);
  const extension = getExtensionFromMimeType(mimeType);
  const objectKey = `whatsapp-groups/${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${extension}`;

  await client.send(new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: objectKey,
    Body: buffer,
    ContentType: mimeType,
    CacheControl: "public, max-age=31536000, immutable",
  }));

  return `${R2_PUBLIC_BASE_URL}/${objectKey}`;
}

export async function uploadSiteSettingImageToR2(input: { dataUrl: string; settingKey: string }): Promise<string> {
  const client = getR2Client();
  const { buffer, mimeType } = parseImageDataUrl(input.dataUrl);
  const extension = getExtensionFromMimeType(mimeType);
  const safeSettingKey = String(input.settingKey || "unassigned").trim() || "unassigned";
  const objectKey = `site-settings/${safeSettingKey}/${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${extension}`;

  await client.send(new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: objectKey,
    Body: buffer,
    ContentType: mimeType,
    CacheControl: "public, max-age=31536000, immutable",
  }));

  return `${R2_PUBLIC_BASE_URL}/${objectKey}`;
}

const PRIVATE_PROOF_PREFIX = "uploads/payment-proofs/";

function isPrivateProofKey(key: string): boolean {
  return key.startsWith(PRIVATE_PROOF_PREFIX) && !key.includes("..");
}

function isMissingR2Object(err: unknown): boolean {
  const record = err as { name?: string; Code?: string; code?: string; $metadata?: { httpStatusCode?: number } };
  const name = String(record?.name || record?.Code || record?.code || "");
  return name === "NoSuchKey" || name === "NotFound" || record?.$metadata?.httpStatusCode === 404;
}

/** Objeto cifrado do comprovante. Não devolve URL pública. */
export async function putR2ObjectPrivate(key: string, body: Buffer): Promise<void> {
  if (!isPrivateProofKey(key)) throw new Error("INVALID_PROOF_KEY");
  const client = getR2Client();
  await client.send(new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: key,
    Body: body,
    ContentType: "application/octet-stream",
    CacheControl: "private, no-store",
    ContentDisposition: "attachment",
  }));
}

/** Lê o objeto cifrado pela API. A URL pública do bucket não entra aqui. */
export async function getR2ObjectPrivate(key: string): Promise<Buffer | null> {
  if (!isPrivateProofKey(key)) return null;
  const client = getR2Client();
  try {
    const got = await client.send(new GetObjectCommand({
      Bucket: R2_BUCKET_NAME,
      Key: key,
    }));
    const bytes = await got.Body?.transformToByteArray();
    return bytes ? Buffer.from(bytes) : null;
  } catch (err) {
    if (isMissingR2Object(err)) return null;
    throw err;
  }
}
const PRODUCT_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const LEGACY_IMAGE_TIMEOUT_MS = 8_000;

/**
 * Foto antiga no endereço público do bucket anterior da loja (host fixo em LEGACY_PRODUCT_IMAGE_HOSTS).
 * Sem seguir redirecionamento, com limite de tempo e de tamanho, e só se a resposta for imagem.
 */
async function fetchLegacyProductImage(url: string): Promise<{ buffer: Buffer; contentType: string } | null> {
  const contentType = productImageContentType(new URL(url).pathname);
  if (!contentType) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LEGACY_IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { redirect: "error", signal: controller.signal });
    if (!res.ok || !res.body) return null;
    const type = String(res.headers.get("content-type") || "").toLowerCase();
    if (!type.startsWith("image/")) return null;
    if (Number(res.headers.get("content-length") || 0) > PRODUCT_IMAGE_MAX_BYTES) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PRODUCT_IMAGE_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    return { buffer: Buffer.concat(chunks), contentType };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lê do R2 a foto de um produto pelo link público guardado no catálogo.
 * Só a pasta products/; qualquer outro link volta null. Não busca nada fora do R2.
 */
export async function getR2ProductImageByPublicUrl(url: unknown): Promise<{ buffer: Buffer; contentType: string } | null> {
  const legacy = legacyProductImageUrl(url);
  if (legacy) return fetchLegacyProductImage(legacy);
  if (!isR2Configured()) return null;
  const key = productImageKeyFromPublicUrl(url, R2_PUBLIC_BASE_URL);
  if (!key) return null;
  const contentType = productImageContentType(key);
  if (!contentType) return null;
  const client = getR2Client();
  try {
    const got = await client.send(new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key }));
    if (Number(got.ContentLength || 0) > PRODUCT_IMAGE_MAX_BYTES) return null;
    const bytes = await got.Body?.transformToByteArray();
    if (!bytes || bytes.byteLength > PRODUCT_IMAGE_MAX_BYTES) return null;
    return { buffer: Buffer.from(bytes), contentType };
  } catch (err) {
    if (isMissingR2Object(err)) return null;
    throw err;
  }
}
