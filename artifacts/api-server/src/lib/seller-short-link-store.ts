import { db, sellerShortLinksTable } from "@workspace/db";
import { inArray } from "drizzle-orm";
import { bitlyToken, parseBitlyShortUrl } from "./seller-short-link";

const BITLY_TIMEOUT_MS = 8_000;

/** Links curtos já guardados, pela URL longa. Tabela ausente: mapa vazio. */
export async function storedShortLinks(longUrls: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(longUrls)];
  if (unique.length === 0) return out;
  try {
    const rows = await db
      .select({ longUrl: sellerShortLinksTable.longUrl, shortUrl: sellerShortLinksTable.shortUrl })
      .from(sellerShortLinksTable)
      .where(inArray(sellerShortLinksTable.longUrl, unique));
    for (const row of rows) out.set(row.longUrl, row.shortUrl);
  } catch {
    // ignore
  }
  return out;
}

export type BitlyCreateResult =
  | { ok: true; shortUrl: string }
  | { ok: false; error: "NO_TOKEN" | "LIMIT" | "FAILED" };

/** Pede o link curto ao Bitly. Não grava nada. */
export async function createBitlyLink(longUrl: string): Promise<BitlyCreateResult> {
  const token = bitlyToken();
  if (!token) return { ok: false, error: "NO_TOKEN" };
  try {
    const res = await fetch("https://api-ssl.bitly.com/v4/shorten", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ long_url: longUrl, domain: "bit.ly" }),
      signal: AbortSignal.timeout(BITLY_TIMEOUT_MS),
    });
    if (res.status === 429 || res.status === 402) return { ok: false, error: "LIMIT" };
    if (!res.ok) {
      console.warn(`[SellerShortLink] Bitly respondeu ${res.status}`);
      return { ok: false, error: "FAILED" };
    }
    const shortUrl = parseBitlyShortUrl(await res.json().catch(() => null));
    return shortUrl ? { ok: true, shortUrl } : { ok: false, error: "FAILED" };
  } catch (err) {
    console.warn("[SellerShortLink] Bitly falhou:", err instanceof Error ? err.message : err);
    return { ok: false, error: "FAILED" };
  }
}

/** Guarda o link curto. Se outra cópia já gravou, vale o que está no banco. */
export async function saveShortLink(longUrl: string, shortUrl: string): Promise<string> {
  try {
    await db.insert(sellerShortLinksTable).values({ longUrl, shortUrl }).onDuplicateKeyUpdate({
      set: { longUrl },
    });
  } catch (err) {
    console.warn("[SellerShortLink] não gravou:", err instanceof Error ? err.message : err);
    return shortUrl;
  }
  const saved = await storedShortLinks([longUrl]);
  return saved.get(longUrl) ?? shortUrl;
}

/**
 * Para cada URL longa: o link guardado, ou um novo do Bitly (e grava).
 * Para de pedir ao Bitly no primeiro limite ou sem chave; o resto fica sem link curto.
 */
export async function ensureShortLinks(longUrls: readonly string[]): Promise<{
  links: Map<string, string>;
  enabled: boolean;
  limited: boolean;
}> {
  const unique = [...new Set(longUrls)];
  const links = await storedShortLinks(unique);
  const enabled = Boolean(bitlyToken());
  let limited = false;
  if (!enabled) return { links, enabled, limited };

  const missing = unique.filter((url) => !links.has(url));
  const CONCURRENCY = 3;
  let index = 0;
  let stop = false;
  const worker = async () => {
    while (!stop && index < missing.length) {
      const longUrl = missing[index++];
      const created = await createBitlyLink(longUrl);
      if (created.ok) {
        links.set(longUrl, await saveShortLink(longUrl, created.shortUrl));
      } else if (created.error === "LIMIT" || created.error === "NO_TOKEN") {
        limited = created.error === "LIMIT";
        stop = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, worker));
  return { links, enabled, limited };
}
