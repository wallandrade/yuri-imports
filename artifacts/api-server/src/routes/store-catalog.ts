import { lookup } from "node:dns/promises";
import { Router, type IRouter } from "express";
import { db, productsTable, siteSettingsTable } from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import { loadPageStockViews } from "../lib/page-stock";
import { visitorCatalogAccess } from "../lib/site-catalog-guard";
import { buildStoreCatalogPdf } from "../lib/store-catalog-pdf";
import {
  CATALOG_PDF_PRODUCT_CAP,
  catalogCategoryCards,
  catalogPdfLines,
  catalogPdfPalette,
  catalogHostname,
  catalogRevision,
  isIpLiteralHost,
  isPrivateCatalogIp,
  isPublicImageUrl,
  isStoreCatalogProduct,
  parseCatalogCategories,
  parseCatalogPriceMode,
  publicCatalogImage,
  type CatalogSourceProduct,
} from "../lib/store-catalog";

const router: IRouter = Router();

const PDF_TTL_MS = 10 * 60 * 1000;
const THUMB_TTL_MS = 15 * 60 * 1000;
const IMAGE_DEADLINE_MS = 45_000;
const MAX_IMAGE_BYTES = 1_500_000;
const MAX_PARALLEL = 1;

type PdfCacheEntry = { pdf: Buffer; expires: number };
const pdfCache = new Map<string, PdfCacheEntry>();
const pdfJobs = new Map<string, Promise<Buffer>>();
let pdfRunning = 0;

const thumbCache = new Map<string, { at: number; buf: Buffer }>();

function locked(res: { set: (name: string, value: string) => void; status: (code: number) => { json: (body: unknown) => void } }) {
  res.set("Cache-Control", "private, no-store");
  res.status(401).json({ error: "SITE_LOCKED", message: "A loja está com acesso por senha." });
}

async function loadCatalogProducts(now = new Date(), withPageStock = false): Promise<CatalogSourceProduct[]> {
  const rows = await db
    .select({
      id: productsTable.id,
      name: productsTable.name,
      category: productsTable.category,
      brand: productsTable.brand,
      price: productsTable.price,
      promoPrice: productsTable.promoPrice,
      promoEndsAt: productsTable.promoEndsAt,
      promoUntilStock: productsTable.promoUntilStock,
      promoStockLeft: productsTable.promoStockLeft,
      showPageStock: productsTable.showPageStock,
      bulkDiscountEnabled: productsTable.bulkDiscountEnabled,
      bulkDiscountTiers: productsTable.bulkDiscountTiers,
      image: productsTable.image,
      isActive: productsTable.isActive,
      isSoldOut: productsTable.isSoldOut,
      updatedAt: productsTable.updatedAt,
    })
    .from(productsTable)
    .where(eq(productsTable.isActive, true));

  const products: CatalogSourceProduct[] = rows.map((row) => ({
    ...row,
    image: typeof row.image === "string" ? row.image : null,
    pageStockAvailable: null,
  }));
  const stockIds = withPageStock
    ? products.filter((row) => row.showPageStock === true && isStoreCatalogProduct(row)).map((row) => row.id)
    : [];
  if (stockIds.length > 0) {
    try {
      const views = await loadPageStockViews(stockIds, now);
      for (const product of products) {
        const view = views.get(product.id) ?? views.get(product.id.toLowerCase());
        if (view) product.pageStockAvailable = view.available;
      }
    } catch (err) {
      console.error("[catalogo] estoque da página:", err instanceof Error ? err.message : "falha");
    }
  }
  return products;
}

async function loadBranding(): Promise<{ siteName: string; theme: string; color: string | null; logoUrl: string | null }> {
  const rows = await db
    .select({ key: siteSettingsTable.key, value: siteSettingsTable.value })
    .from(siteSettingsTable)
    .where(inArray(siteSettingsTable.key, ["logo", "site_name", "store_theme_preset", "store_theme_color"]));
  const settings = new Map(rows.map((row) => [row.key, row.value]));
  const color = String(settings.get("store_theme_color") ?? "").trim();
  return {
    siteName: String(settings.get("site_name") ?? "").trim() || "Yury",
    theme: String(settings.get("store_theme_preset") ?? "").trim(),
    color: /^#[0-9a-fA-F]{6}$/.test(color) ? color : null,
    logoUrl: publicCatalogImage(settings.get("logo")),
  };
}

async function readCapped(res: Response, max: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > max) return null;
  if (!res.body) return null;
  const reader = res.body.getReader();
  const parts: Buffer[] = [];
  let total = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    total += step.value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    parts.push(Buffer.from(step.value));
  }
  return Buffer.concat(parts);
}

async function hostResolvesPublic(hostname: string): Promise<boolean> {
  const host = catalogHostname(hostname);
  if (!host) return false;
  if (isIpLiteralHost(host)) return !isPrivateCatalogIp(host);
  try {
    const rows = await lookup(host, { all: true, verbatim: true });
    return rows.length > 0 && rows.every((row) => !isPrivateCatalogIp(row.address));
  } catch {
    return false;
  }
}

async function fetchPublicImage(url: string, maxBytes: number): Promise<Buffer | null> {
  let current = url;
  for (let hop = 0; hop < 3; hop += 1) {
    if (!isPublicImageUrl(current)) return null;
    let hostname = "";
    try {
      hostname = new URL(current).hostname;
    } catch {
      return null;
    }
    if (!(await hostResolvesPublic(hostname))) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetch(current, {
        signal: ctrl.signal,
        redirect: "manual",
        headers: { "user-agent": "Yury-Catalogo/1" },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) return null;
        current = new URL(loc, current).href;
        continue;
      }
      if (!res.ok) return null;
      return await readCapped(res, maxBytes);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function rememberThumb(key: string, buf: Buffer) {
  thumbCache.set(key, { at: Date.now(), buf });
  if (thumbCache.size <= 600) return;
  const oldest = [...thumbCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 100);
  for (const [id] of oldest) thumbCache.delete(id);
}

async function toThumb(input: Buffer, square: boolean): Promise<Buffer | null> {
  try {
    const sharp = (await import("sharp")).default;
    const pipeline = sharp(input, { failOn: "none", limitInputPixels: 8_000_000 }).rotate();
    const sized = square
      ? pipeline.resize(72, 72, { fit: "cover" })
      : pipeline.resize({ width: 180, height: 48, fit: "inside" });
    const out = await sized.jpeg({ quality: 62 }).toBuffer();
    return out.length > 0 && out.length < 80_000 ? out : null;
  } catch (err) {
    console.error("[catalogo] foto:", err instanceof Error ? err.message : "falha");
    if (!square || input.length > 70_000) return null;
    const jpeg = input[0] === 0xff && input[1] === 0xd8;
    const png = input[0] === 0x89 && input[1] === 0x50;
    return jpeg || png ? input : null;
  }
}

async function cachedThumb(url: string, square: boolean): Promise<Buffer | null> {
  const key = `${square ? "s" : "l"}:${url}`;
  const hit = thumbCache.get(key);
  if (hit && Date.now() - hit.at < THUMB_TTL_MS) return hit.buf;
  const raw = await fetchPublicImage(url, MAX_IMAGE_BYTES);
  const buf = raw ? await toThumb(raw, square) : null;
  if (buf) rememberThumb(key, buf);
  return buf;
}

function dataImage(raw: string): Buffer | null {
  const match = /^data:image\/(?:jpeg|jpg|png);base64,([a-z0-9+/=\s]+)$/i.exec(raw.trim());
  if (!match || match[1].length > 400_000) return null;
  try {
    const buf = Buffer.from(match[1].replace(/\s/g, ""), "base64");
    if (buf.length < 32 || buf.length > 300_000) return null;
    return buf;
  } catch {
    return null;
  }
}

async function loadLineImages(
  lines: Array<{ id: string; imageUrl: string | null }>,
  rawImages: Map<string, string>,
  deadline: number,
): Promise<Map<string, Buffer>> {
  const images = new Map<string, Buffer>();
  let cursor = 0;
  async function run() {
    while (cursor < lines.length && Date.now() < deadline) {
      const line = lines[cursor];
      cursor += 1;
      if (!line) continue;
      const raw = rawImages.get(line.id) ?? "";
      try {
        if (line.imageUrl) {
          const thumb = await cachedThumb(line.imageUrl, true);
          if (thumb) images.set(line.id, thumb);
          continue;
        }
        const inline = raw.startsWith("data:image/") ? dataImage(raw) : null;
        if (inline) {
          const thumb = await toThumb(inline, true);
          if (thumb) images.set(line.id, thumb);
        }
      } catch {
        // Uma foto ruim não derruba o PDF.
      }
    }
  }
  const workers = Math.min(6, lines.length);
  await Promise.all(Array.from({ length: workers }, () => run()));
  return images;
}

function takePdfCache(key: string): Buffer | null {
  const hit = pdfCache.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) {
    pdfCache.delete(key);
    return null;
  }
  return hit.pdf;
}

function storePdfCache(key: string, pdf: Buffer) {
  pdfCache.set(key, { pdf, expires: Date.now() + PDF_TTL_MS });
  if (pdfCache.size <= 3) return;
  const oldest = [...pdfCache.entries()].sort((a, b) => a[1].expires - b[1].expires)[0];
  if (oldest) pdfCache.delete(oldest[0]);
}

router.get("/catalogo/pdf", async (req, res) => {
  try {
    const access = await visitorCatalogAccess(req);
    if (!access.full) {
      locked(res);
      return;
    }
    const mode = parseCatalogPriceMode(req.query.preco);
    if (!mode) {
      res.status(400).json({ error: "INVALID_PRICE", message: "Escolha preço normal ou preço e faixas." });
      return;
    }
    const selected = parseCatalogCategories(req.query.categorias);
    const now = new Date();
    const [products, branding] = await Promise.all([loadCatalogProducts(now, true), loadBranding()]);
    const lines = catalogPdfLines(products, selected, mode, now).slice(0, CATALOG_PDF_PRODUCT_CAP);
    if (lines.length === 0) {
      res.status(400).json({ error: "EMPTY_CATALOG", message: "Nenhum produto nessa escolha." });
      return;
    }
    const key = [
      mode,
      selected === "all" ? "*" : selected.map((name) => name.toLowerCase()).sort().join(","),
      catalogRevision(products),
      branding.theme,
      branding.color ?? "",
      branding.logoUrl ?? "",
      branding.siteName,
    ].join("|");
    const cached = takePdfCache(key);
    if (cached) {
      sendPdf(res, cached);
      return;
    }
    const running = pdfJobs.get(key);
    if (running) {
      sendPdf(res, await running);
      return;
    }
    if (pdfRunning >= MAX_PARALLEL) {
      res.set("Cache-Control", "private, no-store");
      res.status(429).json({ error: "CATALOG_BUSY", message: "O PDF ainda está sendo montado. Espere um instante e tente de novo." });
      return;
    }
    pdfRunning += 1;
    const job = (async () => {
      const rawImages = new Map<string, string>();
      for (const product of products) {
        if (typeof product.image === "string" && product.image.startsWith("data:image/")) rawImages.set(product.id, product.image);
      }
      const images = await loadLineImages(lines, rawImages, Date.now() + IMAGE_DEADLINE_MS);
      const logo = branding.logoUrl ? await cachedThumb(branding.logoUrl, false) : null;
      const built = await buildStoreCatalogPdf({
        lines,
        selectedAll: selected === "all",
        siteName: branding.siteName,
        generatedAt: now,
        priceModeLabel: mode === "faixas" ? "preço normal e faixas por quantidade" : "preço normal",
        palette: catalogPdfPalette(branding.theme, branding.color),
        logo,
        images,
      });
      storePdfCache(key, built.pdf);
      return built.pdf;
    })().finally(() => {
      pdfRunning -= 1;
      pdfJobs.delete(key);
    });
    pdfJobs.set(key, job);
    sendPdf(res, await job);
  } catch (err) {
    console.error("[catalogo] pdf:", err instanceof Error ? err.message : "falha");
    if (!res.headersSent) {
      res.status(500).json({ error: "PDF_FAILED", message: "Não foi possível gerar o PDF. Tente de novo." });
    }
  }
});

function sendPdf(res: { set: (name: string, value: string) => void; send: (body: Buffer) => void }, pdf: Buffer) {
  res.set("Content-Type", "application/pdf");
  res.set("Content-Disposition", "attachment; filename=\"catalogo-yury.pdf\"");
  res.set("Content-Length", String(pdf.length));
  res.set("Cache-Control", "private, max-age=300");
  res.send(pdf);
}

router.get("/catalogo", async (req, res) => {
  try {
    const access = await visitorCatalogAccess(req);
    if (!access.full) {
      locked(res);
      return;
    }
    const products = await loadCatalogProducts();
    const categories = catalogCategoryCards(products);
    const total = categories.reduce((sum, card) => sum + card.count, 0);
    res.set("Cache-Control", "private, max-age=30");
    res.json({
      total,
      categories,
      priceModes: [
        {
          id: "normal",
          label: "Preço normal",
          hint: "1 unidade, com promoção ativa",
        },
        {
          id: "faixas",
          label: "Preço e faixas",
          hint: "preço normal e 1cx, 2cx, 3cx, 4cx+ quando existir",
        },
      ],
    });
  } catch (err) {
    console.error("[catalogo] lista:", err instanceof Error ? err.message : "falha");
    res.status(500).json({ error: "DATABASE_ERROR", message: "Falha ao carregar o catálogo. Tente novamente." });
  }
});

export default router;
