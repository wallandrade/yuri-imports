import { Router, type IRouter } from "express";
import { db, productsTable, productCostHistoryTable, ordersTable, siteSettingsTable, inventoryMotoboyBalancesTable, inventoryMinasBalancesTable, inventorySantaCatarinaBalancesTable } from "@workspace/db";
import { eq, asc, desc, gte, inArray } from "drizzle-orm";
import crypto from "crypto";
import { requireAdminAuth, requirePrimaryAdmin } from "./admin-auth";
import { requireProductCreateGrant } from "../lib/seller-staff-access";
import { writeAdminAuditFromRequest } from "../lib/admin-audit";
import { getR2MissingConfig, isR2Configured, uploadProductImageToR2 } from "../lib/r2";
import { loadPaidProductSoldMaps } from "../lib/product-sales-db";
import { emptyProductSoldMaps, soldQtyForProduct } from "../lib/product-sales";
import { customerStockQtyForProduct, customerStockTotals } from "../lib/customer-visible-stock";
import { promoPriceStillApplies } from "../lib/promo-stock";
import { loadPageStockViews, schedulePageStockSweep } from "../lib/page-stock";
import { publicPageStockPayload } from "../lib/page-stock-logic";
import { parseVariantGroups, type ProductVariantGroup as ProductVariantGroupInput } from "../lib/variant-groups";
import { catalogGrantAllows, catalogGrantSecretFromEnv, parseCatalogIds, signCatalogGrant } from "../lib/site-catalog-access";
import { catalogImageUpdateAllowed, catalogRestoreImage, catalogSavedImageAllowed } from "../lib/store-catalog";
import { visitorCatalogAccess } from "../lib/site-catalog-guard";

const router: IRouter = Router();
const ALLOW_INLINE_IMAGE_FALLBACK = String(process.env.ALLOW_INLINE_IMAGE_FALLBACK || "true").toLowerCase() === "true";

type BulkDiscountTierInput = {
  minQty: number;
  maxQty: number | null;
  unitPrice: number;
  label: string | null;
};

type ProductBackupRecord = {
  id: string;
  name: string;
  description?: string | null;
  category: string;
  brand?: string | null;
  unit?: string | null;
  price: number;
  costPrice?: number | null;
  promoPrice?: number | null;
  promoEndsAt?: string | null;
  promoUntilStock?: boolean;
  promoStockLeft?: number | null;
  bulkDiscountEnabled?: boolean;
  bulkDiscountTiers?: unknown;
  variantGroups?: unknown;
  image?: string | null;
  isActive?: boolean;
  isSoldOut?: boolean;
  isLaunch?: boolean;
  showStockQuantity?: boolean;
  showPageStock?: boolean;
  sortOrder?: number;
  createdAt?: string;
  updatedAt?: string;
};

type ProductBackupPayload = {
  version?: number;
  exportedAt?: string;
  productCount?: number;
  savedBrands?: string[];
  products?: ProductBackupRecord[];
};

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Resolve effective price respecting promo expiry */
function resolvePrice(p: typeof productsTable.$inferSelect) {
  const price = Number(p.price);
  if (!promoPriceStillApplies(p)) return { price, promoPrice: null };
  return { price, promoPrice: Number(p.promoPrice) };
}

function parseBulkDiscountTiers(raw: unknown): BulkDiscountTierInput[] {
  if (!raw) return [];

  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return [];

    const tiers = parsed
      .map((tier) => {
        const item = tier as Record<string, unknown>;
        const minQty = Number(item.minQty);
        const maxQtyRaw = item.maxQty;
        const maxQty = maxQtyRaw == null ? null : Number(maxQtyRaw);
        const unitPrice = Number(item.unitPrice);
        const label = item.label == null ? null : String(item.label);

        if (!Number.isFinite(minQty) || minQty < 1) return null;
        if (maxQty !== null && (!Number.isFinite(maxQty) || maxQty < minQty)) return null;
        if (!Number.isFinite(unitPrice) || unitPrice <= 0) return null;

        return { minQty, maxQty, unitPrice, label };
      })
      .filter((tier): tier is BulkDiscountTierInput => Boolean(tier));

    return tiers.sort((a, b) => a.minQty - b.minQty);
  } catch {
    return [];
  }
}

function validateBulkDiscountTiers(tiers: BulkDiscountTierInput[]): { ok: true } | { ok: false; message: string } {
  if (tiers.length === 0) return { ok: true };

  const sorted = [...tiers].sort((a, b) => a.minQty - b.minQty);
  let previousMax: number | null = null;

  for (let i = 0; i < sorted.length; i += 1) {
    const tier = sorted[i];
    if (!tier) continue;

    if (previousMax !== null && tier.minQty <= previousMax) {
      return { ok: false, message: "As faixas progressivas não podem se sobrepor." };
    }

    if (tier.maxQty === null && i !== sorted.length - 1) {
      return { ok: false, message: "A faixa sem limite máximo deve ser a última." };
    }

    previousMax = tier.maxQty;
  }

  return { ok: true };
}

function parseBackupDate(raw: unknown): Date {
  if (typeof raw !== "string" || !raw.trim()) return new Date();
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function normalizeBackupProduct(raw: ProductBackupRecord): typeof productsTable.$inferInsert | null {
  const id = String(raw.id ?? "").trim();
  const name = String(raw.name ?? "").trim();
  const category = String(raw.category ?? "").trim();
  const price = Number(raw.price);
  const costPrice = Number(raw.costPrice ?? 0);
  const promoPrice = raw.promoPrice == null ? null : Number(raw.promoPrice);
  const sortOrder = Number(raw.sortOrder ?? 0);

  if (!id || !name || !category || !Number.isFinite(price) || price < 0) {
    return null;
  }

  const normalizedTiers = parseBulkDiscountTiers(raw.bulkDiscountTiers);
  const tierValidation = validateBulkDiscountTiers(normalizedTiers);
  if (!tierValidation.ok) return null;

  const normalizedVariantGroups = parseVariantGroups(raw.variantGroups);

  return {
    id,
    name,
    description: String(raw.description ?? "").trim() || null,
    category,
    brand: String(raw.brand ?? "").trim() || null,
    unit: String(raw.unit ?? "unidade").trim() || "unidade",
    price: String(price),
    costPrice: String(Number.isFinite(costPrice) ? costPrice : 0),
    promoPrice: promoPrice != null && Number.isFinite(promoPrice) ? String(promoPrice) : null,
    promoEndsAt: raw.promoUntilStock === true ? null : (raw.promoEndsAt ? parseBackupDate(raw.promoEndsAt) : null),
    promoUntilStock: raw.promoUntilStock === true,
    promoStockLeft: raw.promoUntilStock === true && raw.promoStockLeft != null && Number.isFinite(Number(raw.promoStockLeft))
      ? Math.max(0, Math.trunc(Number(raw.promoStockLeft)))
      : null,
    bulkDiscountEnabled: raw.bulkDiscountEnabled === true,
    bulkDiscountTiers: normalizedTiers.length > 0 ? JSON.stringify(normalizedTiers) : null,
    variantGroups: normalizedVariantGroups.length > 0 ? JSON.stringify(normalizedVariantGroups) : null,
    image: typeof raw.image === "string" && raw.image.trim() ? raw.image : null,
    isActive: raw.isActive !== false,
    isSoldOut: raw.isSoldOut === true,
    isLaunch: raw.isLaunch === true,
    showStockQuantity: raw.showStockQuantity === true,
    showPageStock: raw.showPageStock === true,
    sortOrder: Number.isFinite(sortOrder) ? sortOrder : 0,
    createdAt: parseBackupDate(raw.createdAt),
    updatedAt: parseBackupDate(raw.updatedAt),
  };
}

function normalizeSavedBrands(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];

    return Array.from(
      parsed
        .map((item) => String(item || "").trim())
        .filter(Boolean)
        .reduce((map, brand) => {
          const key = brand.toLocaleLowerCase("pt-BR").replace(/\s+/g, " ").trim();
          if (!map.has(key)) map.set(key, brand);
          return map;
        }, new Map<string, string>())
        .values(),
    ).sort((a, b) => a.localeCompare(b, "pt-BR", { sensitivity: "base" }));
  } catch {
    return [];
  }
}

function serializeProductBackup(p: typeof productsTable.$inferSelect): ProductBackupRecord {
  const bulkDiscountTiers = parseBulkDiscountTiers(p.bulkDiscountTiers);
  const variantGroups = parseVariantGroups(p.variantGroups);

  return {
    id: p.id,
    name: p.name,
    description: p.description ?? null,
    category: p.category,
    brand: p.brand ?? null,
    unit: p.unit,
    price: Number(p.price),
    costPrice: Number(p.costPrice ?? 0),
    promoPrice: p.promoPrice == null ? null : Number(p.promoPrice),
    promoEndsAt: p.promoEndsAt?.toISOString() ?? null,
    promoUntilStock: Boolean(p.promoUntilStock),
    promoStockLeft: p.promoStockLeft == null ? null : Number(p.promoStockLeft),
    bulkDiscountEnabled: Boolean(p.bulkDiscountEnabled),
    bulkDiscountTiers,
    variantGroups,
    image: p.image ?? null,
    isActive: Boolean(p.isActive),
    isSoldOut: Boolean(p.isSoldOut),
    isLaunch: Boolean(p.isLaunch),
    showStockQuantity: Boolean(p.showStockQuantity),
    showPageStock: Boolean(p.showPageStock),
    sortOrder: Number(p.sortOrder ?? 0),
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

function mapProduct(p: typeof productsTable.$inferSelect, includeCostPrice = false) {
  const resolved = resolvePrice(p);
  const price = includeCostPrice ? Number(p.price) : resolved.price;
  const promoPrice = includeCostPrice
    ? (p.promoPrice == null ? null : Number(p.promoPrice))
    : resolved.promoPrice;
  const bulkDiscountTiers = parseBulkDiscountTiers(p.bulkDiscountTiers);
  const variantGroups = parseVariantGroups(p.variantGroups);
  const product = {
    id:          p.id,
    name:        p.name,
    description: p.description ?? "",
    category:    p.category,
    brand:       p.brand ?? null,
    unit:        p.unit,
    price,
    promoPrice,
    promoEndsAt: p.promoEndsAt?.toISOString() ?? null,
    promoUntilStock: Boolean(p.promoUntilStock),
    promoStockLeft: p.promoStockLeft == null ? null : Number(p.promoStockLeft),
    bulkDiscountEnabled: Boolean(p.bulkDiscountEnabled),
    bulkDiscountTiers,
    variantGroups,
    image:       p.image ?? null,
    isActive:    p.isActive,
    isSoldOut:   p.isSoldOut,
    isLaunch:    p.isLaunch,
    showStockQuantity: Boolean(p.showStockQuantity),
    showPageStock: Boolean(p.showPageStock),
    sortOrder:   p.sortOrder,
    createdAt:   p.createdAt.toISOString(),
  };
  if (includeCostPrice) {
    return { ...product, costPrice: Number(p.costPrice ?? 0) };
  }
  return product;
}

async function loadCustomerVisibleStockTotals(): Promise<Map<string, number>> {
  const [motoboyRows, minasRows, santaCatarinaRows] = await Promise.all([
    db.select({
      productId: inventoryMotoboyBalancesTable.productId,
      quantity: inventoryMotoboyBalancesTable.quantity,
    }).from(inventoryMotoboyBalancesTable),
    db.select({
      productId: inventoryMinasBalancesTable.productId,
      quantity: inventoryMinasBalancesTable.quantity,
    }).from(inventoryMinasBalancesTable),
    db.select({
      productId: inventorySantaCatarinaBalancesTable.productId,
      quantity: inventorySantaCatarinaBalancesTable.quantity,
    }).from(inventorySantaCatarinaBalancesTable),
  ]);
  return customerStockTotals([...motoboyRows, ...minasRows, ...santaCatarinaRows]);
}

async function snapshotPromoStock(productId: string): Promise<number> {
  const totals = await loadCustomerVisibleStockTotals();
  return customerStockQtyForProduct(totals, productId);
}

// ─── Public ──────────────────────────────────────────────────────────────────

/**
 * GET /api/products
 * Returns active products from DB, falling back to Google Sheets if DB is empty.
 */
router.get("/products", async (req, res) => {
  try {
    const ids = parseCatalogIds(req.query.ids);
    const access = await visitorCatalogAccess(req);
    const grantSecret = catalogGrantSecretFromEnv();
    const granted = Boolean(
      grantSecret
      && ids.length > 0
      && catalogGrantAllows(String(req.get("x-catalog-grant") || ""), ids, grantSecret, Date.now()),
    );
    if (!access.full && !granted) {
      res.set("Cache-Control", "no-store");
      res.status(401).json({ error: "SITE_LOCKED", message: "A loja está com acesso por senha." });
      return;
    }
    const rows = await db
      .select()
      .from(productsTable)
      .where(eq(productsTable.isActive, true))
      .orderBy(desc(productsTable.isLaunch), asc(productsTable.createdAt));

    let soldMaps = emptyProductSoldMaps();
    try {
      soldMaps = await loadPaidProductSoldMaps();
    } catch (err) {
      console.error("[API] GET /api/products - sold qty:", err);
    }

    let stockTotals: Map<string, number> | null = null;
    let pageStockViews: Awaited<ReturnType<typeof loadPageStockViews>> | null = null;
    if (rows.some((row) => Boolean(row.showPageStock))) {
      try {
        pageStockViews = await loadPageStockViews(rows.filter((row) => row.showPageStock).map((row) => row.id));
        schedulePageStockSweep();
      } catch (err) {
        console.error("[API] GET /api/products - page stock:", err);
      }
    }
    if (rows.some((row) => Boolean(row.showStockQuantity))) {
      try {
        stockTotals = await loadCustomerVisibleStockTotals();
      } catch (err) {
        console.error("[API] GET /api/products - stock qty:", err);
      }
    }

    const products = rows.map((row) => {
      const product = {
        ...mapProduct(row),
        soldQty: soldQtyForProduct(soldMaps, row.id, row.name),
      };
      const pageView = row.showPageStock
        ? (pageStockViews?.get(row.id) ?? pageStockViews?.get(row.id.toLowerCase()) ?? null)
        : null;
      const withPageStock = pageView
        ? { ...product, pageStockAvailable: pageView.available, pageStockReserved: pageView.reserved }
        : product;
      if (!withPageStock.showStockQuantity || !stockTotals) return withPageStock;
      return {
        ...withPageStock,
        stockQty: customerStockQtyForProduct(stockTotals, row.id),
      };
    });
    products.sort((a, b) => {
      const aSoldOut = a.isSoldOut === true ? 1 : 0;
      const bSoldOut = b.isSoldOut === true ? 1 : 0;
      if (aSoldOut !== bSoldOut) return aSoldOut - bSoldOut;
      return (Number(b.soldQty) || 0) - (Number(a.soldQty) || 0);
    });
    const visible = access.full && ids.length === 0
      ? products
      : products.filter((product) => ids.includes(product.id));
    const categories = access.full ? [...new Set(visible.map((p) => p.category))] : [];
    const brands = access.full
      ? [...new Set(visible.map((p) => p.brand).filter((b): b is string => Boolean(b)))]
      : [];
    if (!access.full) res.set("Cache-Control", "no-store");
    res.json({ products: visible, categories: access.full ? categories : [], brands: access.full ? brands : [] });
  } catch (err) {
    console.error("[API] GET /api/products - Database error:", err);
    // Return proper error response instead of empty data
    res.status(500).json({ 
      error: "DATABASE_ERROR",
      message: "Falha ao carregar produtos. Tente novamente em alguns instantes."
    });
  }
});

/** GET /api/products/:id/page-stock — só disponíveis e reservadas. Sem dados de cliente. */
router.get("/products/:id/page-stock", async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    res.set("Cache-Control", "no-store");
    const access = await visitorCatalogAccess(req);
    const grantSecret = catalogGrantSecretFromEnv();
    const granted = Boolean(
      grantSecret
      && id
      && catalogGrantAllows(String(req.get("x-catalog-grant") || ""), [id], grantSecret, Date.now()),
    );
    if (!access.full && !granted) {
      res.status(401).json({ error: "SITE_LOCKED", message: "A loja está com acesso por senha." });
      return;
    }
    if (!id) {
      res.json(publicPageStockPayload(null));
      return;
    }
    const [product] = await db
      .select({
        id: productsTable.id,
        isActive: productsTable.isActive,
        showPageStock: productsTable.showPageStock,
      })
      .from(productsTable)
      .where(eq(productsTable.id, id))
      .limit(1);
    if (!product || product.isActive === false || product.showPageStock !== true) {
      res.json(publicPageStockPayload(null));
      return;
    }
    const views = await loadPageStockViews([product.id]);
    schedulePageStockSweep();
    const view = views.get(product.id) ?? views.get(product.id.toLowerCase()) ?? { available: 0, reserved: 0 };
    res.json(publicPageStockPayload(view));
  } catch (err) {
    console.error("[API] GET /api/products/:id/page-stock:", err);
    res.status(500).json({ error: "DATABASE_ERROR", message: "Falha ao carregar o estoque." });
  }
});

/** POST /api/checkout/catalog-grant — token curto só para os ids do carrinho. */
router.post("/checkout/catalog-grant", (req, res) => {
  const ids = parseCatalogIds((req.body as { ids?: unknown } | undefined)?.ids);
  if (ids.length === 0) {
    res.status(400).json({ error: "INVALID_IDS", message: "Informe os produtos do carrinho." });
    return;
  }
  const secret = catalogGrantSecretFromEnv();
  if (!secret) {
    res.status(503).json({ error: "SECURITY_MISCONFIGURED", message: "Configuração de segurança incompleta." });
    return;
  }
  res.set("Cache-Control", "no-store");
  res.json({ grant: signCatalogGrant(ids, Date.now(), secret), expiresInMs: 10 * 60 * 1000 });
});

// ─── Admin CRUD ───────────────────────────────────────────────────────────────

/** GET /api/admin/products */
/** Quem não é o admin principal fica registrado na auditoria ao mexer no catálogo. */
function auditCatalogChange(
  req: Parameters<typeof writeAdminAuditFromRequest>[0],
  action: string,
  entityId: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): void {
  const actor = (req as { adminSession?: { isPrimary?: unknown; username?: unknown; role?: unknown } }).adminSession;
  if (actor?.isPrimary) return;
  void writeAdminAuditFromRequest(req, {
    actorUsername: String(actor?.username || "admin"),
    actorRole: String(actor?.role || "") === "vendedora" ? "vendedora" : "admin",
    action,
    entityType: "product",
    entityId,
    before,
    after,
  });
}

function productAuditSnapshot(row: typeof productsTable.$inferSelect | undefined | null): Record<string, unknown> | null {
  if (!row) return null;
  return {
    name: row.name,
    category: row.category,
    price: row.price,
    costPrice: row.costPrice,
    promoPrice: row.promoPrice,
    isActive: row.isActive,
    isSoldOut: row.isSoldOut,
  };
}

/** GET /api/admin/products/saved-brands — só a lista de marcas salvas (não abre as outras configurações). */
router.get("/admin/products/saved-brands", requireAdminAuth, requireProductCreateGrant, async (_req, res) => {
  try {
    const rows = await db.select({ value: siteSettingsTable.value }).from(siteSettingsTable)
      .where(eq(siteSettingsTable.key, "admin_saved_brands")).limit(1);
    res.json({ brands: normalizeSavedBrands(rows[0]?.value) });
  } catch (err) {
    console.error("Saved brands error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** PUT /api/admin/products/saved-brands — grava só a lista de marcas salvas. */
router.put("/admin/products/saved-brands", requireAdminAuth, requireProductCreateGrant, async (req, res) => {
  try {
    const brands = (req.body as { brands?: unknown } | undefined)?.brands;
    if (!Array.isArray(brands) || brands.length > 500) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Envie a lista de marcas." });
      return;
    }
    const clean = normalizeSavedBrands(JSON.stringify(brands.map((item) => String(item ?? "").slice(0, 255))));
    const value = JSON.stringify(clean);
    await db.insert(siteSettingsTable)
      .values({ key: "admin_saved_brands", value, updatedAt: new Date() })
      .onDuplicateKeyUpdate({ set: { value, updatedAt: new Date() } });
    res.json({ ok: true, brands: clean });
  } catch (err) {
    console.error("Save brands error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

router.get("/admin/products", requireAdminAuth, requireProductCreateGrant, async (_req, res) => {
  try {
    const rows = await db
      .select()
      .from(productsTable)
      .orderBy(asc(productsTable.sortOrder), asc(productsTable.createdAt));
    res.json({ products: rows.map((row) => mapProduct(row, true)) });
  } catch (err) {
    console.error("Admin products error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** POST /api/admin/products/upload-image */
router.post("/admin/products/upload-image", requireAdminAuth, requireProductCreateGrant, async (req, res) => {
  try {
    const { imageData, productId: bodyProductId } = req.body as {
      imageData?: string;
      productId?: string | null;
    };
    // A pasta da foto só aceita um id simples (sem barra ou ponto).
    const productId = typeof bodyProductId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(bodyProductId) ? bodyProductId : null;

    if (!imageData?.startsWith("data:image/")) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Envie uma imagem válida em JPG, PNG, WebP ou GIF." });
      return;
    }

    let imageUrl = imageData;
    if (isR2Configured()) {
      try {
        imageUrl = await uploadProductImageToR2({ dataUrl: imageData, productId });
      } catch (err) {
        if (!ALLOW_INLINE_IMAGE_FALLBACK) throw err;
        console.warn("[Products] R2 upload falhou, usando fallback inline.", err);
      }
    } else if (!ALLOW_INLINE_IMAGE_FALLBACK) {
      const missing = getR2MissingConfig();
      res.status(503).json({
        error: "R2_NOT_CONFIGURED",
        message: "Cloudflare R2 não está configurado no servidor.",
        missing,
      });
      return;
    }

    res.status(201).json({ imageUrl });
  } catch (err) {
    console.error("Upload product image error:", err);
    const code = err instanceof Error ? err.message : "INTERNAL_ERROR";
    if (code === "INVALID_IMAGE_DATA_URL" || code === "UNSUPPORTED_IMAGE_TYPE" || code === "EMPTY_IMAGE") {
      res.status(400).json({ error: code, message: "Imagem inválida para upload." });
      return;
    }
    if (code === "CLOUDFLARE_R2_NOT_CONFIGURED") {
      res.status(503).json({
        error: code,
        message: "Cloudflare R2 não está configurado no servidor.",
        missing: getR2MissingConfig(),
      });
      return;
    }
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** POST /api/admin/products */
router.post("/admin/products", requireAdminAuth, requireProductCreateGrant, async (req, res) => {
  try {
    // Com a liberação, a vendedora ou o admin limitado usam o mesmo cadastro do admin principal.
    const source = (req.body || {}) as Record<string, unknown>;
    const {
      name, description, category, brand, unit, price,
      costPrice, promoPrice, promoEndsAt, promoUntilStock, bulkDiscountEnabled, bulkDiscountTiers, variantGroups, image, isActive, isSoldOut, isLaunch, showStockQuantity, showPageStock, sortOrder,
    } = source as {
      name: string; description?: string; category: string; brand?: string | null; unit: string;
      price: number; costPrice?: number | null; promoPrice?: number | null; promoEndsAt?: string | null;
      promoUntilStock?: boolean;
      bulkDiscountEnabled?: boolean;
      bulkDiscountTiers?: BulkDiscountTierInput[] | null;
      variantGroups?: ProductVariantGroupInput[] | null;
      image?: string | null; isActive?: boolean; isSoldOut?: boolean; isLaunch?: boolean; showStockQuantity?: boolean; showPageStock?: boolean; sortOrder?: number;
    };

    if (typeof name !== "string" || typeof category !== "string" || !name.trim() || !category.trim() || price == null) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Nome, categoria e preço são obrigatórios." });
      return;
    }
    if (!catalogSavedImageAllowed(image)) {
      res.status(400).json({ error: "INVALID_IMAGE", message: "A imagem precisa ser um endereço http ou https público, nas portas 80 ou 443." });
      return;
    }

    const normalizedTiers = parseBulkDiscountTiers(bulkDiscountTiers);
    const validation = validateBulkDiscountTiers(normalizedTiers);
    if (!validation.ok) {
      res.status(400).json({ error: "INVALID_INPUT", message: validation.message });
      return;
    }
    const normalizedVariantGroups = parseVariantGroups(variantGroups);

    const id = crypto.randomBytes(8).toString("hex");
    await db.insert(productsTable).values({
      id,
      name:        name.trim(),
      description: description?.trim() || null,
      category:    category.trim(),
      brand:       brand?.trim() || null,
      unit:        unit || "unidade",
      price:       String(price),
      costPrice:   String(Number(costPrice ?? 0)),
      promoPrice:  promoPrice ? String(promoPrice) : null,
      promoEndsAt: promoUntilStock === true ? null : (promoEndsAt ? new Date(promoEndsAt) : null),
      promoUntilStock: promoUntilStock === true,
      promoStockLeft: promoUntilStock === true ? await snapshotPromoStock(id) : null,
      bulkDiscountEnabled: bulkDiscountEnabled === true,
      bulkDiscountTiers: normalizedTiers.length > 0 ? JSON.stringify(normalizedTiers) : null,
      variantGroups: normalizedVariantGroups.length > 0 ? JSON.stringify(normalizedVariantGroups) : null,
      image:       image || null,
      isActive:    isActive !== false,
      isSoldOut:   isSoldOut === true,
      isLaunch:    isLaunch === true,
      showStockQuantity: showStockQuantity === true,
      showPageStock: showPageStock === true,
      sortOrder:   sortOrder ?? 0,
    });

    const [created] = await db.select().from(productsTable).where(eq(productsTable.id, id));
    auditCatalogChange(req, "product_create", id, null, productAuditSnapshot(created));
    res.status(201).json(mapProduct(created!, true));
  } catch (err) {
    console.error("Create product error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

function parseExportProductIds(raw: unknown): string[] | null {
  if (raw == null) return null;
  const values = Array.isArray(raw) ? raw : [raw];
  const ids = Array.from(
    new Set(
      values
        .flatMap((value) => String(value ?? "").split(","))
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  );
  if (ids.length === 0) return null;
  return ids.slice(0, 500);
}

async function buildProductsBackupPayload(ids: string[] | null) {
  const productQuery = ids
    ? db.select().from(productsTable).where(inArray(productsTable.id, ids)).orderBy(asc(productsTable.createdAt))
    : db.select().from(productsTable).orderBy(asc(productsTable.createdAt));

  const [productRows, savedBrandRows] = await Promise.all([
    productQuery,
    db.select({ value: siteSettingsTable.value }).from(siteSettingsTable).where(eq(siteSettingsTable.key, "admin_saved_brands")).limit(1),
  ]);

  if (ids && productRows.length === 0) {
    return { error: "INVALID_INPUT" as const, message: "Nenhum produto encontrado para os IDs enviados." };
  }

  const savedBrands = normalizeSavedBrands(savedBrandRows[0]?.value);
  return {
    backup: {
      version: 1,
      exportedAt: new Date().toISOString(),
      productCount: productRows.length,
      savedBrands,
      products: productRows.map((product) => serializeProductBackup(product)),
    },
  };
}

/** GET /api/admin/products/export-backup — catálogo inteiro (ou ?ids=) */
router.get("/admin/products/export-backup", requirePrimaryAdmin, async (req, res) => {
  try {
    const ids = parseExportProductIds(req.query.ids);
    const result = await buildProductsBackupPayload(ids);
    if ("error" in result) {
      res.status(400).json({ error: result.error, message: result.message });
      return;
    }
    res.json(result.backup);
  } catch (err) {
    console.error("Export products backup error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** POST /api/admin/products/export-backup — só os ids enviados */
router.post("/admin/products/export-backup", requirePrimaryAdmin, async (req, res) => {
  try {
    const ids = parseExportProductIds((req.body as { ids?: unknown } | undefined)?.ids);
    if (!ids) {
      res.status(400).json({
        error: "INVALID_INPUT",
        message: "Envie ids de produtos para exportar, ou use GET para o catálogo inteiro.",
      });
      return;
    }
    const result = await buildProductsBackupPayload(ids);
    if ("error" in result) {
      res.status(400).json({ error: result.error, message: result.message });
      return;
    }
    res.json(result.backup);
  } catch (err) {
    console.error("Export products backup error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** POST /api/admin/products/restore-backup — só cria/atualiza; nunca apaga produtos existentes */
router.post("/admin/products/restore-backup", requirePrimaryAdmin, async (req, res) => {
  try {
    const { backup, deleteMissing } = req.body as {
      backup?: ProductBackupPayload;
      deleteMissing?: boolean;
    };

    if (deleteMissing === true) {
      console.warn("[Products] restore-backup ignorou deleteMissing=true (nunca apaga catálogo existente)");
    }

    if (!backup || !Array.isArray(backup.products)) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Backup inválido. Envie um arquivo JSON de produtos válido." });
      return;
    }

    const normalizedProducts = backup.products
      .map((item) => normalizeBackupProduct(item))
      .filter((item): item is typeof productsTable.$inferInsert => Boolean(item));

    if (normalizedProducts.length === 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Nenhum produto válido foi encontrado no backup." });
      return;
    }

    const uniqueProducts = Array.from(
      normalizedProducts.reduce((map, item) => {
        map.set(item.id, item);
        return map;
      }, new Map<string, typeof productsTable.$inferInsert>()).values(),
    );

    const existingRows = await db.select({ id: productsTable.id, image: productsTable.image }).from(productsTable);
    const existingImages = new Map(existingRows.map((row) => [row.id, row.image]));

    let created = 0;
    let updated = 0;

    for (const product of uniqueProducts) {
      const known = existingImages.has(product.id);
      product.image = catalogRestoreImage(known ? existingImages.get(product.id) : null, product.image);
      if (known) {
        const { id, ...updates } = product;
        await db.update(productsTable).set(updates).where(eq(productsTable.id, id));
        updated += 1;
      } else {
        await db.insert(productsTable).values(product);
        created += 1;
      }
    }

    res.json({
      ok: true,
      created,
      updated,
      deleted: 0,
      restored: uniqueProducts.length,
      deleteMissing: false,
    });
  } catch (err) {
    console.error("Restore products backup error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** PATCH /api/admin/products/:id */
router.patch("/admin/products/:id", requireAdminAuth, requireProductCreateGrant, async (req, res) => {
  try {
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const [beforeRow] = await db.select().from(productsTable).where(eq(productsTable.id, id)).limit(1);
      const {
        name, description, category, brand, unit, price,
        costPrice, promoPrice, promoEndsAt, promoUntilStock, bulkDiscountEnabled, bulkDiscountTiers, variantGroups, image, isActive, isSoldOut, isLaunch, showStockQuantity, showPageStock, sortOrder,
      } = req.body as Partial<{
        name: string; description: string | null; category: string; brand: string | null; unit: string;
        price: number; costPrice: number | null; promoPrice: number | null; promoEndsAt: string | null;
        promoUntilStock: boolean;
        bulkDiscountEnabled: boolean;
        bulkDiscountTiers: BulkDiscountTierInput[] | null;
        variantGroups: ProductVariantGroupInput[] | null;
        image: string | null; isActive: boolean; isSoldOut: boolean; isLaunch: boolean; showStockQuantity: boolean; showPageStock: boolean; sortOrder: number;
      }>;

    if (image !== undefined) {
      const [currentImage] = await db.select({ image: productsTable.image }).from(productsTable).where(eq(productsTable.id, id)).limit(1);
      if (!catalogImageUpdateAllowed(currentImage?.image, image)) {
        res.status(400).json({ error: "INVALID_IMAGE", message: "A imagem precisa ser um endereço http ou https público, nas portas 80 ou 443." });
        return;
      }
    }

    const updates: Partial<typeof productsTable.$inferInsert> = { updatedAt: new Date() };
    if (name       !== undefined) updates.name        = name?.trim();
    if (description !== undefined) updates.description = description?.trim() || null;
    if (category   !== undefined) updates.category    = category?.trim();
    if (brand      !== undefined) updates.brand       = brand?.trim() || null;
    if (unit       !== undefined) updates.unit        = unit;
    if (price      !== undefined) updates.price       = String(price);
    if (costPrice  !== undefined) updates.costPrice   = String(Number(costPrice ?? 0));
    if (promoPrice !== undefined) updates.promoPrice  = promoPrice ? String(promoPrice) : null;
    if (promoUntilStock === true) {
      updates.promoUntilStock = true;
      updates.promoEndsAt = null;
      const [current] = await db
        .select({ promoUntilStock: productsTable.promoUntilStock })
        .from(productsTable)
        .where(eq(productsTable.id, id))
        .limit(1);
      if (!current?.promoUntilStock) {
        updates.promoStockLeft = await snapshotPromoStock(id);
      }
    } else if (promoUntilStock === false) {
      updates.promoUntilStock = false;
      updates.promoStockLeft = null;
      if (promoEndsAt !== undefined) updates.promoEndsAt = promoEndsAt ? new Date(promoEndsAt) : null;
    } else if (promoEndsAt !== undefined) {
      updates.promoEndsAt = promoEndsAt ? new Date(promoEndsAt) : null;
    }
    if (bulkDiscountEnabled !== undefined) updates.bulkDiscountEnabled = bulkDiscountEnabled;
    if (bulkDiscountTiers !== undefined) {
      const normalizedTiers = parseBulkDiscountTiers(bulkDiscountTiers);
      const validation = validateBulkDiscountTiers(normalizedTiers);
      if (!validation.ok) {
        res.status(400).json({ error: "INVALID_INPUT", message: validation.message });
        return;
      }
      updates.bulkDiscountTiers = normalizedTiers.length > 0 ? JSON.stringify(normalizedTiers) : null;
    }
    if (variantGroups !== undefined) {
      const normalizedVariantGroups = parseVariantGroups(variantGroups);
      updates.variantGroups = normalizedVariantGroups.length > 0 ? JSON.stringify(normalizedVariantGroups) : null;
    }
    if (image      !== undefined) updates.image       = image || null;
    if (isActive   !== undefined) updates.isActive    = isActive;
    if (isSoldOut  !== undefined) updates.isSoldOut   = isSoldOut;
    if (isLaunch   !== undefined) updates.isLaunch    = isLaunch;
    if (showStockQuantity !== undefined) updates.showStockQuantity = showStockQuantity === true;
    if (showPageStock !== undefined) updates.showPageStock = showPageStock === true;
    if (sortOrder  !== undefined) updates.sortOrder   = sortOrder;

    // Record cost price history and backfill recent orders when costPrice changes
    if (costPrice !== undefined) {
      const [current] = await db.select({ costPrice: productsTable.costPrice }).from(productsTable).where(eq(productsTable.id, id));
      const newCost = Number(costPrice ?? 0);
      if (current && Number(current.costPrice) !== newCost) {
        // 1. Gravar histórico
        await db.insert(productCostHistoryTable).values({
          productId: id,
          costPrice: String(newCost),
        });

        // 2. Atualizar costPrice nos pedidos das últimas 24h que contêm este produto
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const recentOrders = await db
          .select({ id: ordersTable.id, products: ordersTable.products })
          .from(ordersTable)
          .where(gte(ordersTable.createdAt, since));

        for (const order of recentOrders) {
          let items: Array<Record<string, unknown>>;
          try {
            items = Array.isArray(order.products)
              ? (order.products as Array<Record<string, unknown>>)
              : JSON.parse(String(order.products));
          } catch {
            continue;
          }
          const hasProduct = items.some((item) => String(item.id ?? item.productId ?? "").trim() === id);
          if (!hasProduct) continue;
          const patched = items.map((item) =>
            String(item.id ?? item.productId ?? "").trim() === id
              ? { ...item, costPrice: newCost }
              : item,
          );
          await db.update(ordersTable).set({ products: patched }).where(eq(ordersTable.id, order.id));
        }
      }
    }

    await db.update(productsTable).set(updates).where(eq(productsTable.id, id));

    const [updated] = await db.select().from(productsTable).where(eq(productsTable.id, id));
    if (!updated) { res.status(404).json({ error: "NOT_FOUND" }); return; }
    auditCatalogChange(req, "product_update", id, productAuditSnapshot(beforeRow), productAuditSnapshot(updated));
    res.json(mapProduct(updated, true));
  } catch (err) {
    console.error("Update product error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** GET /api/admin/products/:id/cost-history */
router.get("/admin/products/:id/cost-history", requireAdminAuth, requireProductCreateGrant, async (req, res) => {
  try {
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const rows = await db
      .select()
      .from(productCostHistoryTable)
      .where(eq(productCostHistoryTable.productId, id))
      .orderBy(desc(productCostHistoryTable.changedAt));
    res.json({ history: rows.map((r) => ({ id: r.id, costPrice: Number(r.costPrice), changedAt: r.changedAt.toISOString() })) });
  } catch (err) {
    console.error("Cost history error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** DELETE /api/admin/products/:id */
router.delete("/admin/products/:id", requireAdminAuth, requireProductCreateGrant, async (req, res) => {
  try {
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const [beforeRow] = await db.select().from(productsTable).where(eq(productsTable.id, id)).limit(1);
    await db.delete(productsTable).where(eq(productsTable.id, id));
    if (beforeRow) auditCatalogChange(req, "product_delete", id, productAuditSnapshot(beforeRow), null);
    res.json({ ok: true });
  } catch (err) {
    console.error("Delete product error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

export default router;
