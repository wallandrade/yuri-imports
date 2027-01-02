import { Router, type IRouter } from "express";
import { db, sellersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { requirePrimaryAdmin } from "./admin-auth";
import { peekHomeRotationSeller } from "../lib/assign-checkout-seller";
import { RESERVED_SELLER_LINK_NAMES, resolveSellerLinkSlug, sellerManualCode } from "../lib/seller-link-slug";
import {
  currentSellerLinkNames,
  deleteSellerLinkNames,
  renameSellerLink,
  resolveSellerSlug,
  sellerLinkNameTaken,
} from "../lib/seller-link-aliases";
import { MAX_SHORT_LINK_SLUGS, allowedStoreOrigin, sellerLongUrl } from "../lib/seller-short-link";
import { ensureShortLinks } from "../lib/seller-short-link-store";

const router: IRouter = Router();

/** GET /api/sellers — public, returns all sellers [{slug, whatsapp}] */
router.get("/sellers", async (_req, res) => {
  try {
    const rows = await db.select({
      slug:     sellersTable.slug,
      whatsapp: sellersTable.whatsapp,
    }).from(sellersTable);
    res.json({ sellers: rows });
  } catch {
    res.json({ sellers: [] });
  }
});

/** GET /api/sellers/home-next — próximo vendedor do rodízio da home, sem gastar a vez */
router.get("/sellers/home-next", async (_req, res) => {
  try {
    const next = await peekHomeRotationSeller();
    res.json({
      slug: next.sellerCode,
      whatsapp: next.whatsapp,
    });
  } catch {
    res.json({ slug: null, whatsapp: null });
  }
});

/** GET /api/sellers/:slug — public, returns single seller or 404 */
router.get("/sellers/:slug", async (req, res) => {
  try {
    // Aceita o código interno ou qualquer nome de link (atual ou antigo). Devolve sempre o código interno.
    const slug = await resolveSellerSlug(String(req.params.slug));
    if (!slug) { res.status(404).json({ error: "NOT_FOUND" }); return; }
    const rows = await db.select({
      slug:     sellersTable.slug,
      whatsapp: sellersTable.whatsapp,
    }).from(sellersTable).where(eq(sellersTable.slug, slug));
    if (!rows[0]) { res.status(404).json({ error: "NOT_FOUND" }); return; }
    res.json(rows[0]);
  } catch {
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

function toAdminSeller(row: {
  slug: string;
  displayName?: string | null;
  whatsapp: string;
  hasCommission: boolean | null;
  commissionRate: string | number | null;
}, linkSlug: string | null = null) {
  const displayName = String(row.displayName ?? "");
  return {
    slug: row.slug,
    displayName,
    manualCode: sellerManualCode(row.slug, displayName),
    /** Nome no fim do link, quando foi trocado. Sem ele, o link é o próprio slug. */
    linkSlug: linkSlug && linkSlug !== row.slug ? linkSlug : null,
    whatsapp: row.whatsapp,
    hasCommission: row.hasCommission,
    commissionRate: Number(row.commissionRate ?? 0),
  };
}

/** GET /api/admin/sellers — admin only, returns full seller settings */
router.get("/admin/sellers", requirePrimaryAdmin, async (_req, res) => {
  try {
    const rows = await db.select({
      slug: sellersTable.slug,
      displayName: sellersTable.displayName,
      whatsapp: sellersTable.whatsapp,
      hasCommission: sellersTable.hasCommission,
      commissionRate: sellersTable.commissionRate,
    }).from(sellersTable);
    const linkNames = await currentSellerLinkNames();
    res.json({
      sellers: rows.map((s) => toAdminSeller(s, linkNames.get(String(s.slug).toLowerCase()) ?? null)),
    });
  } catch {
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** POST /api/admin/sellers — admin only, cria link ou atualiza comissão/WhatsApp */
router.post("/admin/sellers", requirePrimaryAdmin, async (req, res) => {
  try {
    const { slug, name, manualCode, whatsapp, hasCommission, commissionRate } = req.body as {
      slug?: string;
      name?: string;
      manualCode?: string;
      whatsapp?: string;
      hasCommission?: boolean;
      commissionRate?: number;
    };
    const wNum = (whatsapp || "").replace(/\D/g, "");
    const hasCommissionValue = hasCommission !== false;
    const normalizedRate = hasCommissionValue ? Math.max(0, Number(commissionRate ?? 5)) : 0;
    const creatingWithName = typeof name === "string" && name.trim().length > 0;

    if (creatingWithName) {
      const resolved = resolveSellerLinkSlug(name, manualCode);
      if (!resolved.ok) {
        res.status(400).json({ error: resolved.error });
        return;
      }
      const [existing] = await db.select({
        slug: sellersTable.slug,
      }).from(sellersTable).where(eq(sellersTable.slug, resolved.slug)).limit(1);
      if (existing || (await sellerLinkNameTaken(resolved.slug))) {
        res.status(409).json({ error: "SLUG_TAKEN" });
        return;
      }
      await db.insert(sellersTable).values({
        slug: resolved.slug,
        displayName: resolved.displayName,
        whatsapp: wNum,
        hasCommission: hasCommissionValue,
        commissionRate: String(normalizedRate),
        updatedAt: new Date(),
      });
      res.json({
        ok: true,
        seller: toAdminSeller({
          slug: resolved.slug,
          displayName: resolved.displayName,
          whatsapp: wNum,
          hasCommission: hasCommissionValue,
          commissionRate: normalizedRate,
        }),
      });
      return;
    }

    if (!slug?.trim()) { res.status(400).json({ error: "MISSING_SLUG" }); return; }
    const clean = slug.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
    if (!clean) { res.status(400).json({ error: "INVALID_SLUG" }); return; }
    const [current] = await db.select({
      displayName: sellersTable.displayName,
    }).from(sellersTable).where(eq(sellersTable.slug, clean)).limit(1);
    // Vendedor novo não pode usar nome de página da loja (ex.: /grupos). Quem já existe continua editável.
    if (!current && RESERVED_SELLER_LINK_NAMES.has(clean)) {
      res.status(400).json({ error: "RESERVED_LINK_NAME" });
      return;
    }
    // Não cria vendedor novo com o nome de link de outro vendedor.
    if (!current && (await sellerLinkNameTaken(clean))) {
      res.status(409).json({ error: "SLUG_TAKEN" });
      return;
    }
    await db
      .insert(sellersTable)
      .values({
        slug: clean,
        displayName: current?.displayName ?? "",
        whatsapp: wNum,
        hasCommission: hasCommissionValue,
        commissionRate: String(normalizedRate),
        updatedAt: new Date(),
      })
      .onDuplicateKeyUpdate({
        set: {
          whatsapp: wNum,
          hasCommission: hasCommissionValue,
          commissionRate: String(normalizedRate),
          updatedAt: new Date(),
        },
      });
    const linkNames = await currentSellerLinkNames();
    res.json({
      ok: true,
      seller: toAdminSeller({
        slug: clean,
        displayName: current?.displayName ?? "",
        whatsapp: wNum,
        hasCommission: hasCommissionValue,
        commissionRate: normalizedRate,
      }, linkNames.get(clean) ?? null),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("Duplicate") || message.includes("ER_DUP_ENTRY")) {
      res.status(409).json({ error: "SLUG_TAKEN" });
      return;
    }
    console.error("[Sellers] POST error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/**
 * POST /api/admin/sellers/:slug/link — admin only. Troca o nome no fim do link.
 * O código interno (pedidos, comissão, rodízio) não muda e os nomes antigos continuam abrindo a loja do vendedor.
 */
router.post("/admin/sellers/:slug/link", requirePrimaryAdmin, async (req, res) => {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    const result = await renameSellerLink(slug, (req.body as { linkName?: unknown } | undefined)?.linkName);
    if (!result.ok) {
      const status = result.error === "NOT_FOUND" ? 404 : result.error === "SLUG_TAKEN" ? 409 : 400;
      res.status(status).json({ error: result.error });
      return;
    }
    const [row] = await db.select({
      slug: sellersTable.slug,
      displayName: sellersTable.displayName,
      whatsapp: sellersTable.whatsapp,
      hasCommission: sellersTable.hasCommission,
      commissionRate: sellersTable.commissionRate,
    }).from(sellersTable).where(eq(sellersTable.slug, result.slug)).limit(1);
    if (!row) { res.status(404).json({ error: "NOT_FOUND" }); return; }
    console.log(`[Sellers] link de ${result.slug} agora é /${result.linkSlug ?? result.slug}`);
    res.json({ ok: true, seller: toAdminSeller(row, result.linkSlug) });
  } catch (err) {
    console.error("[Sellers] link rename error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/**
 * POST /api/admin/sellers/short-links — admin only. Link curto (Bitly) dos botões Loja e Pgto.
 * Body: { origin, slugs }. A URL longa é montada aqui, com o nome atual do link, nunca vem do navegador.
 * Já guardado: devolve. Faltando e com BITLY_ACCESS_TOKEN: cria no Bitly e guarda. Sem chave ou com erro: fica sem, e o admin copia o longo.
 */
router.post("/admin/sellers/short-links", requirePrimaryAdmin, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { origin?: unknown; slugs?: unknown };
    const origin = allowedStoreOrigin(body.origin);
    if (!origin) { res.status(400).json({ error: "INVALID_ORIGIN" }); return; }
    const requested = Array.isArray(body.slugs)
      ? [...new Set(body.slugs.map((v) => String(v ?? "").trim().toLowerCase()).filter(Boolean))]
      : [];
    if (requested.length === 0 || requested.length > MAX_SHORT_LINK_SLUGS) {
      res.status(400).json({ error: "INVALID_SLUGS" });
      return;
    }
    const rows = await db.select({ slug: sellersTable.slug }).from(sellersTable);
    const existing = new Set(rows.map((r) => String(r.slug).toLowerCase()));
    const linkNames = await currentSellerLinkNames();
    const plan: Array<{ slug: string; store: string; payment: string }> = [];
    for (const slug of requested) {
      if (!existing.has(slug)) continue;
      const publicLink = linkNames.get(slug) ?? slug;
      const store = sellerLongUrl(origin, publicLink, "store");
      const payment = sellerLongUrl(origin, publicLink, "payment");
      if (store.length > 512 || payment.length > 512) continue;
      plan.push({ slug, store, payment });
    }
    const result = await ensureShortLinks(plan.flatMap((p) => [p.store, p.payment]));
    const links: Record<string, { store: string | null; payment: string | null }> = {};
    for (const p of plan) {
      links[p.slug] = {
        store: result.links.get(p.store) ?? null,
        payment: result.links.get(p.payment) ?? null,
      };
    }
    res.json({ enabled: result.enabled, limited: result.limited, links });
  } catch (err) {
    console.error("[Sellers] short-links error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

/** DELETE /api/admin/sellers/:slug — admin only */
router.delete("/admin/sellers/:slug", requirePrimaryAdmin, async (req, res) => {
  try {
    const slug = String(req.params.slug);
    await db.delete(sellersTable).where(eq(sellersTable.slug, slug.toLowerCase()));
    await deleteSellerLinkNames(slug);
    res.json({ ok: true });
  } catch (err) {
    console.error("[Sellers] DELETE error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

export default router;
