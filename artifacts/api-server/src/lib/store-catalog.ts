import { anabolicExclusion } from "./supplier-price-match";
import { STORE_ORIGIN } from "./whatsapp-line";

/** Preço impresso. A faixa não tira produto: só muda o que aparece à direita. */
export type CatalogPriceMode = "normal" | "faixas";

export type CatalogTier = {
  minQty: number;
  maxQty: number | null;
  unitPrice: number;
  label: string | null;
};

export type CatalogSourceProduct = {
  id: string;
  name: string;
  category?: string | null;
  brand?: string | null;
  price?: number | string | null;
  promoPrice?: number | string | null;
  promoEndsAt?: Date | string | null;
  promoUntilStock?: boolean | number | string | null;
  promoStockLeft?: number | null;
  showPageStock?: boolean | number | string | null;
  pageStockAvailable?: number | null;
  bulkDiscountEnabled?: boolean | number | string | null;
  bulkDiscountTiers?: unknown;
  image?: string | null;
  description?: string | null;
  isActive?: boolean | null;
  isSoldOut?: boolean | null;
  updatedAt?: Date | string | null;
};

/**
 * Categorias que nunca entram no catálogo em PDF.
 * A vitrine do topo já usa os mesmos nomes em `PharmaHomeHero`.
 */
const BLOCKED_CATEGORY_FOLDS = new Set([
  "ergogenicos",
  "ergogenico",
  "anabolizantes",
  "anabolizante",
  "esteroides",
  "esteroide",
]);

/**
 * Nomes comerciais, substâncias e abreviações. Vale no nome, na marca e na descrição.
 * Abreviação curta exige palavra inteira: "testo" não pega testosterona, e "t e" é o "T.E.".
 * A grafia antiga de laboratório (oxitolan, decaland, testoland e as outras) pega o termo
 * mesmo colado a outras letras, como em Oxitoland. A marca Landerlan sozinha não entra aqui.
 */
const CATALOG_STEROID_TERMS: Array<[RegExp, string]> = [
  [/\banavar\b/, "oxandrolona"],
  [/\bdeposteron\b/, "deposteron"],
  [/\bnebido\b/, "nebido"],
  [/\btestex\b/, "testex"],
  [/\bsuperdrol\b/, "superdrol"],
  [/\btesto\b/, "testo"],
  [/\btest p\b/, "test p"],
  [/\btest e\b/, "test e"],
  [/\bt e\b/, "t.e."],
  [/\bblend hormonal\b/, "blend hormonal"],
  [/\bundecanoato\b/, "undecanoato"],
  [/\bundecanoate\b/, "undecanoato"],
  [/\bundercanoato\b/, "undecanoato"],
  [/\bment\b/, "ment"],
  [/\boxandrolon\w*/, "oxandrolona"],
  [/enantato/, "enantato"],
  [/\benanthate\b/, "enantato"],
  [/cipionato/, "cipionato"],
  [/\bcypionate\b/, "cipionato"],
  [/propionato/, "propionato"],
  [/\bpropionate\b/, "propionato"],
  [/decanoato/, "decanoato"],
  [/\bnandrolon\w*/, "nandrolona"],
  [/\btrembolon\w*/, "trembolona"],
  [/\btrenbolon\w*/, "trembolona"],
  [/\btren\b/, "trembolona"],
  [/\bdrostanolon\w*/, "drostanolona"],
  [/\bmetenolon\w*/, "metenolona"],
  [/\bestanozol\w*/, "estanozolol"],
  [/stanozol/, "estanozolol"],
  [/\bmetandrostenolon\w*/, "metandrostenolona"],
  [/\bmetandienon\w*/, "metandrostenolona"],
  [/\boximetolon\w*/, "oximetolona"],
  [/\bboldenon\w*/, "boldenona"],
  [/mesterolon/, "mesterolona"],
  [/\bmesterol\w*/, "mesterolona"],
  [/primabol/, "primobolan"],
  [/\btestosteron\w*/, "testosterona"],
  [/\bdurateston\b/, "durateston"],
  [/\bsustanon\b/, "sustanon"],
  [/\bhemogenin\b/, "hemogenin"],
  [/\bdianabol\b/, "dianabol"],
  [/\bwinstrol\b/, "winstrol"],
  [/\bprimobolan\b/, "primobolan"],
  [/\bprimobol\w*/, "primobolan"],
  [/\bmasteron\b/, "masteron"],
  [/\bdeca\b/, "deca"],
  [/trestolon/, "trestolona"],
  [/oxitolan/, "oxitolan"],
  [/clostebol/, "clostebol"],
  [/turinabol/, "turinabol"],
  [/halotest/, "halotestin"],
  [/proviron/, "proviron"],
  [/androlic/, "androlic"],
  [/primogen/, "primobolan"],
  [/masterogen/, "masteron"],
  [/masterbolic/, "masteron"],
  [/trembolene/, "trembolona"],
  [/parabolan/, "trembolona"],
  [/decaland/, "nandrolona"],
  [/testobol/, "testosterona"],
  [/testoland/, "testosterona"],
  [/enanbolic/, "enantato"],
  [/oxanbolic/, "oxandrolona"],
  [/susobolic/, "durateston"],
  [/nanbolic/, "nandrolona"],
  [/clembuter/, "clembuterol"],
  [/clenbuter/, "clembuterol"],
  [/drostonol/, "drostanolona"],
  [/\bsarms?\b/, "SARM"],
  [/\bostarina\b/, "SARM"],
  [/\bligandrol\b/, "SARM"],
  [/\bcardarina\b/, "SARM"],
  [/\bandarina\b/, "SARM"],
  [/\bibutamora\b/, "SARM"],
];

/** Laboratório no nome, mesmo colado a outras letras. A marca sozinha não tira o suplemento LANDERFIT. */
const CATALOG_STEROID_LAB_IN_NAME = /landerlan/;

export function foldCatalogKey(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function categoryFold(value: unknown): string {
  return foldCatalogKey(value).replace(/\s+/g, "");
}

const CATALOG_GENERIC_STEROID = /(?:\banabol|\besteroid)/;

function steroidMatch(text: string, pattern: RegExp): boolean {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags).test(text);
}

/** Motivo da exclusão, ou null se o produto pode ir para o PDF e para /catalogo. */
export function catalogAnabolicReason(product: {
  name?: string | null;
  category?: string | null;
  brand?: string | null;
  description?: string | null;
}): string | null {
  const category = String(product.category ?? "");
  if (BLOCKED_CATEGORY_FOLDS.has(categoryFold(category))) {
    return "Categoria de anabolizante ou esteroide.";
  }
  const name = String(product.name ?? "");
  const fromSupplier = anabolicExclusion(name, category);
  if (fromSupplier) return fromSupplier;
  const foldedName = foldCatalogKey(`${name} ${category}`);
  if (steroidMatch(foldedName, CATALOG_STEROID_LAB_IN_NAME)) {
    return "Anabolizante ou esteroide pelo nome.";
  }
  const identity = foldCatalogKey(`${name} ${product.brand ?? ""} ${category}`);
  if (steroidMatch(identity, CATALOG_GENERIC_STEROID)) {
    return "Anabolizante ou esteroide pelo nome.";
  }
  const folded = foldCatalogKey(`${identity} ${product.description ?? ""}`);
  for (const [pattern, label] of CATALOG_STEROID_TERMS) {
    if (steroidMatch(folded, pattern)) return `Anabolizante ou esteroide: ${label}.`;
  }
  return null;
}

export function isStoreCatalogProduct(product: CatalogSourceProduct): boolean {
  if (product.isActive === false) return false;
  return catalogAnabolicReason(product) == null;
}

function flagOn(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

export function parseCatalogTiers(raw: unknown): CatalogTier[] {
  const source = typeof raw === "string" ? safeJson(raw) : raw;
  if (!Array.isArray(source)) return [];
  const tiers = source
    .map((tier) => {
      const item = tier as Record<string, unknown>;
      const minQty = Number(item.minQty);
      const maxQty = item.maxQty == null || item.maxQty === "" ? null : Number(item.maxQty);
      const unitPrice = Number(item.unitPrice);
      const label = item.label == null || String(item.label).trim() === "" ? null : String(item.label).trim();
      if (!Number.isFinite(minQty) || minQty < 1) return null;
      if (maxQty !== null && (!Number.isFinite(maxQty) || maxQty < minQty)) return null;
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) return null;
      return { minQty, maxQty, unitPrice, label };
    })
    .filter((tier): tier is CatalogTier => Boolean(tier));
  return tiers.sort((a, b) => a.minQty - b.minQty);
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Mesma conta de `promoPriceStillApplies` no checkout: promoção vencida ou sem saldo não entra. */
export function catalogPromoApplies(product: CatalogSourceProduct, now = new Date()): boolean {
  const promo = product.promoPrice == null || product.promoPrice === "" ? null : Number(product.promoPrice);
  if (!Number.isFinite(promo) || promo == null || promo <= 0) return false;
  if (flagOn(product.showPageStock) && product.pageStockAvailable != null && Number(product.pageStockAvailable) <= 0) return false;
  if (flagOn(product.promoUntilStock)) return (product.promoStockLeft ?? 0) > 0;
  if (product.promoEndsAt && now.getTime() > new Date(product.promoEndsAt).getTime()) return false;
  return true;
}

/** Preço sem faixa: promoção se ainda vale, senão a tabela. */
export function catalogBaseUnitPrice(product: CatalogSourceProduct, now = new Date()): number {
  const regular = Number(product.price || 0);
  const safe = Number.isFinite(regular) ? regular : 0;
  if (!catalogPromoApplies(product, now)) return safe;
  return Number(product.promoPrice);
}

/**
 * Preço de uma unidade na quantidade pedida, igual ao da página do produto.
 * A faixa só vale quando a quantidade cai nela. Fora dela, volta promoção ou tabela.
 */
export function catalogUnitPrice(product: CatalogSourceProduct, quantity: number, now = new Date()): number {
  const base = catalogBaseUnitPrice(product, now);
  const qty = Math.max(1, Math.trunc(Number(quantity) || 1));
  if (!flagOn(product.bulkDiscountEnabled)) return base;
  const tiers = parseCatalogTiers(product.bulkDiscountTiers);
  if (tiers.length === 0) return base;
  const tier = tiers.find((item) => qty >= item.minQty && (item.maxQty == null || qty <= item.maxQty));
  return tier?.unitPrice ?? base;
}

export function formatCatalogMoney(value: number): string {
  const amount = Number.isFinite(value) ? value : 0;
  return amount.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Linha 1cx · 2cx · 3cx · 4cx+, só quando o produto tem faixa ligada. */
export function catalogTierLine(product: CatalogSourceProduct, now = new Date()): string | null {
  if (!flagOn(product.bulkDiscountEnabled)) return null;
  if (parseCatalogTiers(product.bulkDiscountTiers).length === 0) return null;
  return [1, 2, 3, 4]
    .map((qty) => {
      const label = qty >= 4 ? "4cx+" : `${qty}cx`;
      return `${label} ${formatCatalogMoney(catalogUnitPrice(product, qty, now))}`;
    })
    .join(" · ");
}

export function parseCatalogPriceMode(raw: unknown): CatalogPriceMode | null {
  const value = String(Array.isArray(raw) ? raw[0] : raw ?? "normal").trim().toLowerCase();
  if (value === "" || value === "normal") return "normal";
  if (value === "faixas") return "faixas";
  return null;
}

/** Vazio ou "completo" junta todas as categorias. */
export function parseCatalogCategories(raw: unknown): string[] | "all" {
  const text = Array.isArray(raw) ? raw.join(",") : String(raw ?? "");
  const trimmed = text.trim();
  if (!trimmed || foldCatalogKey(trimmed) === "completo" || trimmed === "*") return "all";
  const names: string[] = [];
  for (const part of text.split(",")) {
    const name = part.trim();
    if (!name || name.length > 80) continue;
    if (!names.some((item) => foldCatalogKey(item) === foldCatalogKey(name))) names.push(name);
    if (names.length >= 40) break;
  }
  return names.length > 0 ? names : "all";
}

export function productInCategories(category: string, selected: string[] | "all"): boolean {
  if (selected === "all") return true;
  const fold = foldCatalogKey(category);
  return selected.some((name) => foldCatalogKey(name) === fold);
}

export function catalogProductUrl(id: string, origin = STORE_ORIGIN): string {
  return `${origin.replace(/\/$/, "")}/produto/${encodeURIComponent(id)}`;
}

/** Tira colchetes e o ponto final. `localhost.` continua localhost. */
export function catalogHostname(raw: string): string {
  return String(raw ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function ipv4Private(parts: number[]): boolean {
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function ipv4FromMapped(ip: string): string | null {
  const dotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(ip);
  if (dotted) return dotted.slice(1).join(".");
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (!hex) return null;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function ipv4FromHalves(hi: number, lo: number): number[] {
  return [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255];
}

/** Oito grupos. `::7f00:1` e `64:ff9b::127.0.0.1` viram números. */
function expandIpv6(ip: string): number[] | null {
  let text = ip.toLowerCase().split("%")[0] ?? "";
  if (text.includes(".")) {
    const colon = text.lastIndexOf(":");
    const v4 = text.slice(colon + 1);
    const parts = v4.split(".").map((part) => Number(part));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((parts[0] << 8) | parts[1]).toString(16);
    const lo = ((parts[2] << 8) | parts[3]).toString(16);
    text = `${text.slice(0, colon)}:${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 2 && missing < 1)) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN));
  if (nums.some((n) => !Number.isInteger(n))) return null;
  return nums;
}

function embeddedIpv4IsPrivate(groups: number[]): boolean {
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // NAT64 de uso local 64:ff9b:1::/48 é sempre interno, com qualquer IPv4 embutido.
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 0x0001) return true;
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((n) => n === 0)) {
    return ipv4Private(ipv4FromHalves(groups[6], groups[7]));
  }
  if (groups[0] === 0x2002) return ipv4Private(ipv4FromHalves(groups[1], groups[2]));
  if (groups.slice(0, 6).every((n) => n === 0)) return ipv4Private(ipv4FromHalves(groups[6], groups[7]));
  return false;
}

/** IP literal de loopback, rede privada, link-local ou metadata. Nome de domínio não entra aqui. */
export function isPrivateCatalogIp(address: string): boolean {
  const ip = catalogHostname(address);
  if (!ip || ip === "::" || ip === "::1") return true;
  const mapped = ipv4FromMapped(ip);
  if (mapped) return ipv4Private(mapped.split(".").map((part) => Number(part)));
  if (ip.includes(":")) {
    if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:") || ip.startsWith("ff")) return true;
    const groups = expandIpv6(ip);
    if (!groups) return true;
    return embeddedIpv4IsPrivate(groups);
  }
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  return ipv4Private(ip.split(".").map((part) => Number(part)));
}

export function isIpLiteralHost(host: string): boolean {
  return host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** Um IP privado na resposta derruba o nome. O download usa só o primeiro endereço público. */
export function catalogPinAddress(addresses: Array<{ address: string; family: number }>): { address: string; family: 4 | 6 } | null {
  if (addresses.length === 0) return null;
  if (addresses.some((row) => isPrivateCatalogIp(row.address))) return null;
  const chosen = addresses[0];
  if (!chosen || isPrivateCatalogIp(chosen.address)) return null;
  return { address: chosen.address, family: chosen.family === 6 ? 6 : 4 };
}

export function isPublicImageUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password) return false;
  const port = url.port;
  if (url.protocol === "https:" && port !== "" && port !== "443") return false;
  if (url.protocol === "http:" && port !== "" && port !== "80") return false;
  const host = catalogHostname(url.hostname);
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false;
  if (host === "metadata.google.internal" || host.endsWith(".metadata.google.internal")) return false;
  if (isIpLiteralHost(host)) return !isPrivateCatalogIp(host);
  return true;
}

/**
 * Foto nova no admin. Vazio e data URL do upload atual continuam.
 * http(s) só entra se for público e nas portas 80 ou 443.
 */
export function catalogSavedImageAllowed(image: string | null | undefined): boolean {
  const value = String(image ?? "").trim();
  if (!value) return true;
  if (/^data:image\//i.test(value)) return true;
  if (/^https?:\/\//i.test(value)) return isPublicImageUrl(value);
  return false;
}

/** A foto que já estava gravada pode ser reenviada. Só um endereço novo passa na regra. */
export function catalogImageUpdateAllowed(current: string | null | undefined, next: string | null | undefined): boolean {
  if ((current ?? "") === (next ?? "")) return true;
  return catalogSavedImageAllowed(next);
}

/**
 * Restore de backup. Endereço novo segue a mesma regra do cadastro.
 * Se não passar, o produto que já existe fica com a foto atual e o produto novo fica sem foto.
 */
export function catalogRestoreImage(current: string | null | undefined, next: string | null | undefined): string | null {
  if (catalogImageUpdateAllowed(current, next)) {
    const value = String(next ?? "").trim();
    return value || null;
  }
  const kept = String(current ?? "").trim();
  return kept || null;
}

export const CATALOG_RATE_WINDOW_MS = 10 * 60 * 1000;
export const CATALOG_LIST_MAX = 90;
export const CATALOG_PDF_MAX = 15;

export type CatalogRateBucket = { count: number; resetAt: number };

export function takeCatalogRate(
  buckets: Map<string, CatalogRateBucket>,
  key: string,
  now: number,
  max: number,
  windowMs: number,
): { ok: true } | { ok: false; retryAfterSec: number } {
  if (buckets.size > 5000) {
    for (const [id, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(id);
    }
  }
  const current = buckets.get(key);
  if (!current || current.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true };
  }
  if (current.count >= max) {
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
  }
  current.count += 1;
  return { ok: true };
}

export function publicCatalogImage(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  if (!value || value.length > 2000) return null;
  return isPublicImageUrl(value) ? value : null;
}

export type CatalogCategoryCard = {
  name: string;
  count: number;
  image: string | null;
};

export function catalogCategoryCards(products: CatalogSourceProduct[]): CatalogCategoryCard[] {
  const groups = new Map<string, CatalogSourceProduct[]>();
  for (const product of products) {
    if (!isStoreCatalogProduct(product)) continue;
    const name = String(product.category ?? "").trim() || "Geral";
    const list = groups.get(name) ?? [];
    list.push(product);
    groups.set(name, list);
  }
  return [...groups.entries()]
    .map(([name, rows]) => {
      const withPhoto = rows
        .filter((row) => publicCatalogImage(row.image))
        .sort((a, b) => Number(a.isSoldOut === true) - Number(b.isSoldOut === true) || byPt(a.name, b.name));
      return {
        name,
        count: rows.length,
        image: publicCatalogImage(withPhoto[0]?.image),
      };
    })
    .sort((a, b) => byPt(a.name, b.name));
}

function byPt(a: string, b: string): number {
  return a.localeCompare(b, "pt-BR", { sensitivity: "base" });
}

export type CatalogPdfLine = {
  id: string;
  name: string;
  category: string;
  brand: string;
  priceLabel: string;
  tierLine: string | null;
  imageUrl: string | null;
  url: string;
};

export function catalogPdfLines(
  products: CatalogSourceProduct[],
  selected: string[] | "all",
  mode: CatalogPriceMode,
  now = new Date(),
  origin = STORE_ORIGIN,
): CatalogPdfLine[] {
  const lines: CatalogPdfLine[] = [];
  for (const product of products) {
    if (!isStoreCatalogProduct(product)) continue;
    const category = String(product.category ?? "").trim() || "Geral";
    if (!productInCategories(category, selected)) continue;
    const id = String(product.id || "").trim();
    const name = String(product.name || "").trim();
    if (!id || !name) continue;
    const brand = String(product.brand ?? "").trim();
    lines.push({
      id,
      name,
      category,
      brand: brand || "Sem marca",
      priceLabel: formatCatalogMoney(catalogUnitPrice(product, 1, now)),
      tierLine: mode === "faixas" ? catalogTierLine(product, now) : null,
      imageUrl: publicCatalogImage(product.image),
      url: catalogProductUrl(id, origin),
    });
  }
  lines.sort((a, b) => byPt(a.category, b.category) || brandRank(a.brand, b.brand) || byPt(a.name, b.name) || a.id.localeCompare(b.id));
  return lines;
}

function brandRank(a: string, b: string): number {
  if (a === b) return 0;
  if (a === "Sem marca") return 1;
  if (b === "Sem marca") return -1;
  return byPt(a, b);
}

export type CatalogPdfGroup = {
  category: string;
  brands: Array<{ brand: string; products: CatalogPdfLine[] }>;
};

export function groupCatalogLines(lines: CatalogPdfLine[]): CatalogPdfGroup[] {
  const groups: CatalogPdfGroup[] = [];
  for (const line of lines) {
    let category = groups[groups.length - 1];
    if (!category || category.category !== line.category) {
      category = { category: line.category, brands: [] };
      groups.push(category);
    }
    let brand = category.brands[category.brands.length - 1];
    if (!brand || brand.brand !== line.brand) {
      brand = { brand: line.brand, products: [] };
      category.brands.push(brand);
    }
    brand.products.push(line);
  }
  return groups;
}

export function catalogPdfTitle(lines: CatalogPdfLine[], selected: string[] | "all"): string {
  if (selected === "all") return "Catálogo completo";
  const names = [...new Set(lines.map((line) => line.category))];
  if (names.length === 1) return names[0] || "Catálogo";
  if (names.length > 1 && names.length <= 3) return names.join(", ");
  return "Catálogo";
}

export function catalogRevision(products: CatalogSourceProduct[]): string {
  let hash = 2166136261;
  const push = (part: string) => {
    for (let i = 0; i < part.length; i += 1) {
      hash ^= part.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  };
  const rows = products.filter(isStoreCatalogProduct).slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
  push(String(rows.length));
  for (const row of rows) {
    const updated = row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt ?? "");
    push([
      row.id,
      row.name,
      row.category,
      row.brand,
      row.description,
      row.price,
      row.promoPrice,
      row.promoEndsAt instanceof Date ? row.promoEndsAt.toISOString() : row.promoEndsAt,
      row.promoUntilStock,
      row.promoStockLeft,
      row.showPageStock,
      row.pageStockAvailable,
      row.bulkDiscountEnabled,
      typeof row.bulkDiscountTiers === "string" ? row.bulkDiscountTiers : JSON.stringify(row.bulkDiscountTiers ?? null),
      publicCatalogImage(row.image),
      row.isSoldOut,
      updated,
    ].join("|"));
  }
  return (hash >>> 0).toString(16);
}

/** Texto que a fonte padrão do PDF consegue gravar. */
export function pdfSafeText(value: string): string {
  const mapped = String(value ?? "")
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\u00d7/g, "x")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, "\"")
    .replace(/\u2026/g, "...")
    .replace(/\u00a0/g, " ");
  let out = "";
  for (const ch of mapped) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 10 || code === 13 || (code >= 32 && code <= 255 && !(code >= 127 && code <= 159))) out += ch;
  }
  return out.replace(/[ \t]+/g, " ").trim();
}

export function catalogPdfPalette(theme: string, color: string | null): {
  bar: string;
  accent: string;
  ink: string;
  muted: string;
  line: string;
  zebra: string;
  soft: string;
} {
  const hex = /^#[0-9a-fA-F]{6}$/.test(String(color ?? "")) ? String(color).toLowerCase() : null;
  if (theme === "pharma_compact") {
    return {
      bar: "#14532d",
      accent: hex ?? "#15803d",
      ink: "#14532d",
      muted: "#57534e",
      line: "#e7e5e4",
      zebra: "#f4faf6",
      soft: "#ecfdf3",
    };
  }
  return {
    bar: "#1c1917",
    accent: "#a16207",
    ink: "#1c1917",
    muted: "#57534e",
    line: "#e7e5e4",
    zebra: "#fffbeb",
    soft: "#fef3c7",
  };
}

export const CATALOG_PDF_PRODUCT_CAP = 2000;
