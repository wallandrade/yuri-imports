import { db, sellerShortLinksTable, siteSettingsTable } from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import { SHORTENER_SETTING_KEY, bitlyToken, parseBitlyShortUrl, parseShortenerSetting } from "./seller-short-link";

/** Encurtador ligado para a loja? Sem valor salvo: ligado. Erro ao ler: desligado (não chama o Bitly). */
export async function shortenerEnabled(): Promise<boolean> {
  try {
    const [row] = await db
      .select({ value: siteSettingsTable.value })
      .from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, SHORTENER_SETTING_KEY))
      .limit(1);
    return parseShortenerSetting(row?.value);
  } catch (err) {
    console.warn("[SellerShortLink] não leu a chave do encurtador:", err instanceof Error ? err.message : err);
    return false;
  }
}

export async function setShortenerEnabled(enabled: boolean): Promise<void> {
  const value = enabled ? "true" : "false";
  await db
    .insert(siteSettingsTable)
    .values({ key: SHORTENER_SETTING_KEY, value, updatedAt: new Date() })
    .onDuplicateKeyUpdate({ set: { value, updatedAt: new Date() } });
}

const BITLY_TIMEOUT_MS = 8_000;

/** No máximo tantos links novos no Bitly por chamada. O resto sai na próxima, e a tela pede de novo. */
export const MAX_BITLY_CREATES_PER_CALL = 20;

/**
 * Links curtos já guardados, pela URL longa.
 * `readable` é false quando a tabela não pôde ser lida (ausente ou erro): aí ninguém pede link novo ao Bitly.
 */
export async function storedShortLinks(longUrls: readonly string[]): Promise<{ links: Map<string, string>; readable: boolean }> {
  const links = new Map<string, string>();
  const unique = [...new Set(longUrls)];
  if (unique.length === 0) return { links, readable: true };
  try {
    const rows = await db
      .select({ longUrl: sellerShortLinksTable.longUrl, shortUrl: sellerShortLinksTable.shortUrl })
      .from(sellerShortLinksTable)
      .where(inArray(sellerShortLinksTable.longUrl, unique));
    for (const row of rows) links.set(row.longUrl, row.shortUrl);
    return { links, readable: true };
  } catch (err) {
    console.warn("[SellerShortLink] tabela seller_short_links não lida:", err instanceof Error ? err.message : err);
    return { links, readable: false };
  }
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

/**
 * Guarda o link curto. Se outra cópia já gravou, vale o que está no banco.
 * Se não conseguiu gravar, devolve null: o link não é usado e não se pede outro nesta chamada.
 */
export async function saveShortLink(longUrl: string, shortUrl: string): Promise<string | null> {
  try {
    await db.insert(sellerShortLinksTable).values({ longUrl, shortUrl }).onDuplicateKeyUpdate({
      set: { longUrl },
    });
  } catch (err) {
    console.warn("[SellerShortLink] não gravou:", err instanceof Error ? err.message : err);
    return null;
  }
  const saved = await storedShortLinks([longUrl]);
  return saved.links.get(longUrl) ?? null;
}

/**
 * Para cada URL longa: o link guardado, ou um novo do Bitly (e grava).
 * Cria no máximo MAX_BITLY_CREATES_PER_CALL por chamada; `pending` diz quantos ainda faltam.
 * Para de pedir ao Bitly no primeiro erro (sem chave, limite, falha), se a tabela não pôde ser lida ou se não gravou.
 */
export async function ensureShortLinks(longUrls: readonly string[]): Promise<{
  links: Map<string, string>;
  enabled: boolean;
  limited: boolean;
  pending: number;
}> {
  const unique = [...new Set(longUrls)];
  const stored = await storedShortLinks(unique);
  const links = stored.links;
  const enabled = Boolean(bitlyToken()) && stored.readable;
  let limited = false;
  if (!enabled) return { links, enabled, limited, pending: 0 };

  const missing = unique.filter((url) => !links.has(url));
  const batch = missing.slice(0, MAX_BITLY_CREATES_PER_CALL);
  const CONCURRENCY = 3;
  let index = 0;
  let stop = false;
  const worker = async () => {
    while (!stop && index < batch.length) {
      const longUrl = batch[index++];
      const created = await createBitlyLink(longUrl);
      if (created.ok) {
        const saved = await saveShortLink(longUrl, created.shortUrl);
        if (saved) links.set(longUrl, saved);
        else stop = true;
      } else {
        // Sem chave, limite do plano ou Bitly fora: para aqui. A próxima abertura da tela tenta de novo.
        if (created.error === "LIMIT") limited = true;
        stop = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batch.length) }, worker));
  const pending = stop ? 0 : unique.filter((url) => !links.has(url)).length;
  return { links, enabled, limited, pending };
}
