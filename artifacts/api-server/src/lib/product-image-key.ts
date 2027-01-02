/**
 * Foto de produto no R2 a partir do link público que o catálogo guarda.
 * Só aceita a pasta products/ (nunca comprovantes, etiquetas ou outras pastas).
 */
const PRODUCT_IMAGE_KEY = /^products\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\/\d{10,16}-[a-f0-9]{12}\.(jpg|png|webp|gif)$/;

const CONTENT_TYPE_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

export function productImageKeyFromPublicUrl(rawUrl: unknown, publicBaseUrl: string): string | null {
  const base = String(publicBaseUrl || "").trim().replace(/\/+$/, "");
  const url = String(rawUrl ?? "").trim();
  if (!base || !url || url.length > 512) return null;
  const prefix = `${base}/`;
  if (!url.startsWith(prefix)) return null;
  const key = url.slice(prefix.length);
  if (!PRODUCT_IMAGE_KEY.test(key)) return null;
  return key;
}

export function productImageContentType(key: string): string | null {
  const ext = key.split(".").pop()?.toLowerCase() || "";
  return CONTENT_TYPE_BY_EXT[ext] || null;
}

/**
 * Fotos antigas de produto ficaram no endereço público do bucket R2 anterior.
 * Só estes hosts (da própria loja) podem ser buscados por HTTPS, e só na pasta products/.
 */
export const LEGACY_PRODUCT_IMAGE_HOSTS = ["pub-66021ff9fc014e2aa9f46bc19c754257.r2.dev"];

/** Link https://<host conhecido>/products/... de uma foto antiga; senão null. */
export function legacyProductImageUrl(rawUrl: unknown, hosts: string[] = LEGACY_PRODUCT_IMAGE_HOSTS): string | null {
  const url = String(rawUrl ?? "").trim();
  if (!url || url.length > 512) return null;
  for (const host of hosts) {
    const h = String(host || "").trim().toLowerCase();
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)) continue;
    const key = productImageKeyFromPublicUrl(url, `https://${h}`);
    if (key) return `https://${h}/${key}`;
  }
  return null;
}
