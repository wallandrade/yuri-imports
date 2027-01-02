/**
 * Link curto (Bitly) dos links de vendedor. Aqui só as regras puras, sem banco e sem rede.
 * A chave do Bitly fica em BITLY_ACCESS_TOKEN (secret no DigitalOcean). Sem ela, o admin copia o link longo.
 */

export type SellerLinkKind = "store" | "payment";

/** Domínios da loja onde o admin pode abrir e copiar links. Preview da Vercel não entra: não gasta link do Bitly. */
const STORE_ORIGINS = [
  "https://compras-yu.com",
  "https://www.compras-yu.com",
  "https://yury-imports.com",
  "https://www.yury-imports.com",
  "https://yuri-imports-py.com",
  "https://www.yuri-imports-py.com",
  "https://imports-py.com",
  "https://www.imports-py.com",
];

export const MAX_SHORT_LINK_SLUGS = 100;

/** Só `https://` + um domínio da lista, sem caminho. Devolve a origem limpa ou null. */
export function allowedStoreOrigin(value: unknown, extra: readonly string[] = []): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  if (url.search || url.hash) return null;
  const origin = url.origin.toLowerCase();
  const allowed = new Set([...STORE_ORIGINS, ...extra.map((o) => o.trim().toLowerCase()).filter(Boolean)]);
  return allowed.has(origin) ? origin : null;
}

/** Mesmo formato dos botões Loja e Pgto do admin. */
export function sellerLongUrl(origin: string, publicLink: string, kind: SellerLinkKind): string {
  const name = encodeURIComponent(String(publicLink).trim().toLowerCase());
  return kind === "payment" ? `${origin}/pagamento?seller=${name}` : `${origin}/${name}`;
}

/** Aceita só o link curto do bit.ly que o Bitly devolveu. Qualquer outra coisa vira null. */
export function parseBitlyShortUrl(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const link = String((body as { link?: unknown }).link ?? "").trim();
  if (!link || link.length > 255) return null;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "bit.ly") return null;
  if (!/^\/[A-Za-z0-9_-]+$/.test(url.pathname) || url.search || url.hash) return null;
  return `https://bit.ly${url.pathname}`;
}

export function bitlyToken(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.BITLY_ACCESS_TOKEN || "").trim();
}
