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

export type SellerForLogin = { slug: string; displayName?: string | null };

function lettersOnly(value: unknown): string {
  return String(value ?? "").toLowerCase().replace(/[^a-z]/g, "");
}

/** Prefixo só vale com 3 letras ou mais dos dois lados. Nome vazio ou curto não abre a lista inteira. */
function prefixMatch(a: string, b: string): boolean {
  if (a.length < 3 || b.length < 3) return false;
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * Vendedores que um login que não é o principal pode ver em Links de Vendedor.
 * Mesma regra da tela (usuário igual ao código, ou nome parecido), decidida no servidor.
 * `scopeSellerCode` é o vendedor de ADMIN_SELLER_SCOPE_MAP, quando existe.
 */
export function sellersVisibleToLogin<T extends SellerForLogin>(
  username: string,
  scopeSellerCode: string | null,
  sellers: readonly T[],
): T[] {
  const user = String(username ?? "").trim().toLowerCase();
  const cleanUser = lettersOnly(user);
  const scope = String(scopeSellerCode ?? "").trim().toLowerCase();
  return sellers.filter((seller) => {
    const slug = String(seller.slug ?? "").trim().toLowerCase();
    if (!slug) return false;
    if (scope && slug === scope) return true;
    if (!user) return false;
    if (slug === user) return true;
    if (cleanUser && slug === cleanUser) return true;
    if (prefixMatch(cleanUser, slug)) return true;
    const nameKey = lettersOnly(seller.displayName);
    if (nameKey && cleanUser && nameKey === cleanUser) return true;
    return prefixMatch(cleanUser, nameKey);
  });
}

/** Chave em site_settings que liga ou desliga o encurtador para a loja toda. */
export const SHORTENER_SETTING_KEY = "seller_short_links_enabled";

/** Sem valor salvo: ligado (como era antes da chave). Só "false" desliga. */
export function parseShortenerSetting(value: unknown): boolean {
  if (value == null) return true;
  return String(value).trim().toLowerCase() !== "false";
}
