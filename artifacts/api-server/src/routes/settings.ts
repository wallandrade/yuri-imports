import { Router, type IRouter } from "express";
import { db, productsTable, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { replacePlaintextGatePassword, upgradeLegacyGatePasswords } from "../lib/site-password-migrate";
import { requirePrimaryAdmin } from "./admin-auth";
import { writeAdminAuditFromRequest } from "../lib/admin-audit";
import { clearSiteAccessCookie, passwordFingerprint, readRequestSiteAccess, setSiteAccessCookie } from "../lib/site-access-cookie";
import { passwordAttemptLimiter } from "../lib/site-password-attempts";
import { clientIpEnforceEnabled, selectRateLimitClient } from "../lib/client-ip";
import { hashSitePassword, legacyUnlockValue, matchSitePassword, sitePasswordSaveError } from "../lib/site-password-secret";
import { forbidSellerStaff } from "../lib/seller-staff-access";
import { getR2MissingConfig, isR2Configured, uploadSiteSettingImageToR2 } from "../lib/r2";
import {
  CHECKOUT_CARRIER_PRIORITY_KEY,
  checkoutCarrierPrioritySaveError,
  parseCheckoutCarrierPriority,
} from "../lib/checkout-carrier-priority";
import {
  SHIPPING_QUEUE_MANUAL_ENABLED_KEY,
  SHIPPING_QUEUE_MANUAL_HOURS_KEY,
} from "../lib/shipping-queue-deadline";
import { MOTOBOY_SLOT_HOURS_KEY, motoboySlotHoursSaveError } from "../lib/motoboy-slot-window";
import { isWhatsappGroupInviteKey, isWhatsappGroupInviteManualKey, isWhatsappGroupJoinOpenKey, manualKeyForInviteKey, normalizeWhatsappGroupInviteUrl, WHATSAPP_GROUP_INVITE_MANUAL_KEYS, WHATSAPP_GROUP_INVITE_URL_ERROR, WHATSAPP_GROUP_INVITE_URL_KEYS, WHATSAPP_GROUP_JOIN_OPEN_KEYS } from "../lib/whatsapp-group-invite";
import {
  WHATSAPP_GROUP_MEMBER_COUNT_KEYS,
  WHATSAPP_GROUP_MEMBER_COUNTS_UPDATED_AT_KEY,
} from "../lib/whatsapp-group-member-count";
import { supportMenuSaveError, WHATSAPP_SUPPORT_MENU_SETTING } from "../lib/whatsapp-support-menu";
import { N8N_POLY_INSTANCE_SETTING, POLY_N8N_SETTING_KEYS, polyInstanceIdSaveError } from "../lib/whatsapp-line";
import {
  WHATSAPP_CHANNEL_SETTING_KEYS,
  WHATSAPP_SUPPORT_DELIVERY_SETTING,
  normalizeSupportDelivery,
  normalizeWhatsappChannel,
  whatsappChannelSaveError,
  whatsappSupportDeliverySaveError,
} from "../lib/whatsapp-outbound-policy";
import {
  SHOPEE_ROUTE_MESSAGE_KEY,
  SHOPEE_ROUTE_PRODUCT_URL_KEY,
  normalizeShopeeProductUrl,
  parseShopeeRouteMessage,
} from "../lib/shopee-route-core";
import {
  decideSiteProtection,
  isSiteReleaseEnabled,
  normalizeSiteReleaseAt,
  normalizeSiteReleaseMessage,
  SITE_RELEASE_AT_KEY,
  SITE_RELEASE_ENABLED_KEY,
  SITE_RELEASE_KEYS,
  SITE_RELEASE_MESSAGE_KEY,
} from "../lib/site-release";
import { parseStoreCategoryGroups, STORE_CATEGORY_GROUPS_KEY } from "../lib/store-category-groups";

const router: IRouter = Router();

function normalizeStoreThemeColor(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  const full = /^#?([0-9a-fA-F]{6})$/.exec(value);
  if (full) return `#${full[1].toLowerCase()}`;
  const short = /^#?([0-9a-fA-F]{3})$/.exec(value);
  if (!short) return null;
  const [r, g, b] = short[1].split("");
  return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
}

const BANNER_PRODUCT_SETTING_KEYS = new Set([
  "banner_desktop_product_id",
  "banner_mobile_product_id",
  "catalog_banner_desktop_product_id",
  "catalog_banner_mobile_product_id",
]);

const PUBLIC_KEYS  = [
  "logo", "banner_desktop", "banner_mobile", "catalog_banner_desktop", "catalog_banner_mobile",
  ...BANNER_PRODUCT_SETTING_KEYS,
  "site_name", "site_protected", "payment_protected",
  "logo_scale_pct",
  "checkout_enable_pix", "checkout_enable_card", "checkout_enable_whatsapp", "checkout_pix_gateway", "checkout_free_shipping_min_subtotal", "checkout_free_shipping_min_motoboy",
  "motoboy_eligible_product_ids",
  // Motoboy: Pix só da entrega, resto pago quando o motoboy chega
  "checkout_motoboy_pix_delivery_only",
  "checkout_store_enable_pix", "checkout_store_enable_card", "checkout_store_enable_whatsapp", "checkout_store_pix_gateway",
  "checkout_store_whatsapp_number",
  "checkout_raffle_enable_pix", "checkout_raffle_enable_card", "checkout_raffle_enable_whatsapp", "checkout_raffle_pix_gateway",
  "checkout_raffle_whatsapp_number",
  "checkout_mode",
  "checkout_insurance_enabled", "checkout_insurance_percent", "checkout_insurance_label", "checkout_insurance_description",
  "checkout_insurance_product_percent", "checkout_insurance_product_ids", "checkout_insurance_keep_percent",
  "checkout_insurance_cashback_enabled",
  "checkout_insurance_full_enabled", "checkout_insurance_reduced_enabled", "checkout_insurance_reduced_percent",
  "checkout_insurance_full_label", "checkout_insurance_full_description",
  "checkout_insurance_reduced_label", "checkout_insurance_reduced_description",
  "promo_countdown_enabled", "promo_countdown_datetime", "promo_countdown_text",
  "flash_force_first_visit",
  "store_theme_preset",
  "store_theme_color",
  // Grupos do menu Categorias (tema Farmácia Compacta)
  STORE_CATEGORY_GROUPS_KEY,
  // Página compras-yu.com/grupos (Grupo 1 a Grupo 8)
  ...WHATSAPP_GROUP_INVITE_URL_KEYS,
  // Contagem de membros dos grupos da página /grupos (gravada pelo job, página só lê)
  ...WHATSAPP_GROUP_MEMBER_COUNT_KEYS,
  WHATSAPP_GROUP_MEMBER_COUNTS_UPDATED_AT_KEY,
  // Cadeado dos botões da página /grupos (admin libera; sem valor = trancado)
  ...WHATSAPP_GROUP_JOIN_OPEN_KEYS,
];
const ALLOWED_KEYS = [
  ...PUBLIC_KEYS,
  // Link manual dos grupos da página /grupos ("1" = a atualização automática não troca o link)
  ...WHATSAPP_GROUP_INVITE_MANUAL_KEYS,
  "motoboy_distance_enabled",
  "motoboy_origin_cep",
  "motoboy_distance_config",
  MOTOBOY_SLOT_HOURS_KEY,
  "site_password", "payment_password",
  ...SITE_RELEASE_KEYS,
  // Pix pela chave da loja (QR próprio); a chave fica no ambiente, não aqui
  "checkout_store_pix_chave_enabled",
  // Taxas do gateway permitidas
  "gateway_fee_percent",
  "gateway_fee_fixed",
  "gateway_fee_min",
  "gateway_withdraw_percent",
  "gateway_withdraw_fixed",
  // Webhook de saída (Pushcut/automations)
  "outbound_webhook_url",
  "outbound_webhook_url_order_paid",
  "outbound_webhook_url_order_cancelled",
  "outbound_webhook_secret",
  "outbound_webhook_enabled",
  "outbound_webhook_event_new_order",
  "outbound_webhook_event_order_paid",
  "outbound_webhook_event_order_cancelled",
  "n8n_order_paid_webhook_url",
  "n8n_filmagem_webhook_url",
  "n8n_tracking_webhook_url",
  "n8n_posted_webhook_url",
  "n8n_delivered_webhook_url",
  "n8n_out_for_delivery_webhook_url",
  "n8n_support_webhook_url",
  "n8n_support_menu_webhook_url",
  "n8n_delivery_correction_webhook_url",
  "supplier_price_collect_enabled",
  "supplier_price_collect_interval_hours",
  "supplier_price_draw_offset",
  "supplier_price_sales_window_days",
  "n8n_whatsapp_support_token",
  ...POLY_N8N_SETTING_KEYS,
  ...WHATSAPP_CHANNEL_SETTING_KEYS,
  WHATSAPP_SUPPORT_MENU_SETTING,
  // Admin helpers
  "admin_saved_brands",
  // EnvioEcom: nome genérico dos itens no create (nunca nome do catálogo)
  "envioecom_shipment_item_name",
  // EnvioEcom: qty e valor da etiqueta no create (nunca catálogo)
  "envioecom_shipment_item_qty",
  "envioecom_shipment_item_value",
  "envioecom_shipment_item_pool",
  "envioecom_shipment_item_pool_order",
  "envioecom_shipment_item_pool_cursor",
  "envioecom_shipment_item_value_min",
  "envioecom_shipment_item_value_max",
  SHIPPING_QUEUE_MANUAL_ENABLED_KEY,
  SHIPPING_QUEUE_MANUAL_HOURS_KEY,
  CHECKOUT_CARRIER_PRIORITY_KEY,
  SHOPEE_ROUTE_PRODUCT_URL_KEY,
  SHOPEE_ROUTE_MESSAGE_KEY,
];

const IMAGE_SETTING_KEYS = new Set([
  "logo",
  "banner_desktop",
  "banner_mobile",
  "catalog_banner_desktop",
  "catalog_banner_mobile",
]);

const ALLOW_INLINE_IMAGE_FALLBACK = String(process.env.ALLOW_INLINE_IMAGE_FALLBACK || "true").toLowerCase() === "true";
const SITE_SETTINGS_TEXT_LIMIT_BYTES = 64000;

/** GET /api/settings — public, returns only safe display keys */
router.get("/settings", async (_req, res) => {
  try {
    const rows = await db.select().from(siteSettingsTable);
    const out: Record<string, string> = {};
    for (const row of rows) {
      if (PUBLIC_KEYS.includes(row.key)) out[row.key] = row.value;
    }
    res.json(out);
  } catch {
    res.json({});
  }
});

/** GET /api/admin/settings — admin only, returns all allowed keys */
router.get("/admin/settings", requirePrimaryAdmin, async (_req, res) => {
  try {
    const rows = await db.select().from(siteSettingsTable);
    const out: Record<string, string> = {};
    for (const row of rows) {
      if (!ALLOWED_KEYS.includes(row.key)) continue;
      if (row.key === "site_password" || row.key === "payment_password") {
        if (String(row.value || "").length > 0) out[`${row.key}_set`] = "1";
        continue;
      }
      out[row.key] = row.value;
    }
    res.json(out);
  } catch {
    res.status(500).json({});
  }
});

/** PUT /api/admin/settings/:key — admin only, upsert a setting value */
router.put("/admin/settings/:key", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    const key = String(req.params.key);
    if (!ALLOWED_KEYS.includes(key)) {
      res.status(400).json({ error: "INVALID_KEY" });
      return;
    }
    const { value } = req.body as { value?: string };
    if (BANNER_PRODUCT_SETTING_KEYS.has(key)) {
      const productId = String(value ?? "").trim();
      if (!productId) {
        await db.delete(siteSettingsTable).where(eq(siteSettingsTable.key, key));
        res.json({ ok: true });
        return;
      }
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(productId)) {
        res.status(400).json({ error: "INVALID_VALUE", message: "Escolha um produto da loja." });
        return;
      }
      const [product] = await db
        .select({ id: productsTable.id })
        .from(productsTable)
        .where(eq(productsTable.id, productId))
        .limit(1);
      if (!product) {
        res.status(400).json({ error: "INVALID_VALUE", message: "Produto não encontrado." });
        return;
      }
      await db
        .insert(siteSettingsTable)
        .values({ key, value: productId, updatedAt: new Date() })
        .onDuplicateKeyUpdate({ set: { value: productId, updatedAt: new Date() } });
      res.json({ ok: true });
      return;
    }
    if (key === "store_theme_preset" && value) {
      const normalized = String(value).trim();
      if (normalized !== "pharma_compact" && normalized !== "default") {
        res.status(400).json({ error: "INVALID_VALUE", message: "Tema inválido." });
        return;
      }
    }
    let themeColor: string | null = null;
    if (key === "store_theme_color" && String(value ?? "").trim()) {
      themeColor = normalizeStoreThemeColor(value);
      if (!themeColor) {
        res.status(400).json({ error: "INVALID_VALUE", message: "Informe uma cor em hexadecimal, como #22c55e." });
        return;
      }
    }
    const blankThemeColor = key === "store_theme_color" && !String(value ?? "").trim();
    const isGatePassword = key === "site_password" || key === "payment_password";
    if (isGatePassword && !String(value ?? "").trim()) {
      res.json({ ok: true, kept: true });
      return;
    }
    if (isGatePassword) {
      const message = sitePasswordSaveError(value);
      if (message) {
        res.status(400).json({ error: "INVALID_VALUE", message });
        return;
      }
    }
    if (!value || blankThemeColor || (key === "store_theme_preset" && String(value).trim() === "default")) {
      await db.delete(siteSettingsTable).where(eq(siteSettingsTable.key, key));
      // Link do grupo apagado: o grupo volta a receber o link automático.
      const clearedManualKey = manualKeyForInviteKey(key);
      if (clearedManualKey) {
        await db.delete(siteSettingsTable).where(eq(siteSettingsTable.key, clearedManualKey));
      }
    } else {
      let storedValue = isGatePassword ? hashSitePassword(String(value)) : (themeColor ?? value);
      if ((WHATSAPP_CHANNEL_SETTING_KEYS as readonly string[]).includes(key) && key !== WHATSAPP_SUPPORT_DELIVERY_SETTING) {
        const message = whatsappChannelSaveError(String(value ?? ""));
        if (message) {
          res.status(400).json({ error: "INVALID_VALUE", message });
          return;
        }
        storedValue = normalizeWhatsappChannel(String(value));
      }
      if (key === WHATSAPP_SUPPORT_DELIVERY_SETTING) {
        const message = whatsappSupportDeliverySaveError(String(value ?? ""));
        if (message) {
          res.status(400).json({ error: "INVALID_VALUE", message });
          return;
        }
        storedValue = normalizeSupportDelivery(String(value));
      }
      if (key === "logo_scale_pct") {
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) {
          res.status(400).json({ error: "INVALID_VALUE", message: "logo_scale_pct deve ser numérico." });
          return;
        }
        const normalized = Math.min(180, Math.max(60, Math.round(parsed)));
        storedValue = String(normalized);
      }
      if (key === MOTOBOY_SLOT_HOURS_KEY) {
        const message = motoboySlotHoursSaveError(value);
        if (message) {
          res.status(400).json({ error: "INVALID_VALUE", message });
          return;
        }
      }
      if (key === SHIPPING_QUEUE_MANUAL_HOURS_KEY) {
        const parsed = Number(String(value).trim().replace(",", "."));
        if (!Number.isFinite(parsed)) {
          res.status(400).json({ error: "INVALID_VALUE", message: "Informe as horas do prazo manual." });
          return;
        }
        const normalized = Math.min(999, Math.max(1, Math.round(parsed)));
        storedValue = String(normalized);
      }
      if (key === CHECKOUT_CARRIER_PRIORITY_KEY) {
        const message = checkoutCarrierPrioritySaveError(value);
        if (message) {
          res.status(400).json({ error: "INVALID_VALUE", message });
          return;
        }
        storedValue = JSON.stringify(parseCheckoutCarrierPriority(value));
      }
      if (key === N8N_POLY_INSTANCE_SETTING) {
        const parsed = polyInstanceIdSaveError(value);
        if ("error" in parsed) {
          res.status(400).json({ error: "INVALID_VALUE", message: parsed.error });
          return;
        }
        storedValue = parsed.id;
      }
      if (key === SHOPEE_ROUTE_PRODUCT_URL_KEY) {
        const normalized = normalizeShopeeProductUrl(value);
        if (!normalized) {
          res.status(400).json({ error: "INVALID_VALUE", message: "O link da Shopee precisa ser https, sem usuário na URL." });
          return;
        }
        storedValue = normalized;
      }
      if (isWhatsappGroupInviteKey(key)) {
        const normalized = normalizeWhatsappGroupInviteUrl(value);
        if (!normalized) {
          res.status(400).json({ error: "INVALID_VALUE", message: WHATSAPP_GROUP_INVITE_URL_ERROR });
          return;
        }
        storedValue = normalized;
      }
      if (isWhatsappGroupJoinOpenKey(key)) {
          storedValue = String(value ?? "").trim() === "1" ? "1" : "0";
      }
      if (isWhatsappGroupInviteManualKey(key)) {
        storedValue = String(value ?? "").trim() === "1" ? "1" : "0";
      }
      if (key === SHOPEE_ROUTE_MESSAGE_KEY) {
        const parsed = parseShopeeRouteMessage(value);
        if (!parsed.ok) {
          res.status(400).json({ error: "INVALID_VALUE", message: parsed.message });
          return;
        }
        if (!parsed.value) {
          await db.delete(siteSettingsTable).where(eq(siteSettingsTable.key, key));
          res.json({ ok: true });
          return;
        }
        storedValue = parsed.value;
      }
      if (key === SITE_RELEASE_ENABLED_KEY) {
        storedValue = isSiteReleaseEnabled(value) ? "1" : "0";
      }
      if (key === SITE_RELEASE_AT_KEY) {
        const parsed = normalizeSiteReleaseAt(value);
        if (!parsed.ok) {
          res.status(400).json({ error: "INVALID_VALUE", message: parsed.message });
          return;
        }
        storedValue = parsed.value;
      }
      if (key === SITE_RELEASE_MESSAGE_KEY) {
        const parsed = normalizeSiteReleaseMessage(value);
        if (!parsed.ok) {
          res.status(400).json({ error: "INVALID_VALUE", message: parsed.message });
          return;
        }
        if (!parsed.value) {
          await db.delete(siteSettingsTable).where(eq(siteSettingsTable.key, key));
          res.json({ ok: true });
          return;
        }
        storedValue = parsed.value;
      }
      if (key === STORE_CATEGORY_GROUPS_KEY) {
        const parsed = parseStoreCategoryGroups(value);
        if (!parsed.ok) {
          res.status(400).json({ error: "INVALID_VALUE", message: parsed.message });
          return;
        }
        if (parsed.groups.length === 0) {
          await db.delete(siteSettingsTable).where(eq(siteSettingsTable.key, key));
          res.json({ ok: true });
          return;
        }
        storedValue = JSON.stringify(parsed.groups);
      }
      if (key === WHATSAPP_SUPPORT_MENU_SETTING) {
        const parsed = supportMenuSaveError(value);
        if (!parsed.menu) {
          res.status(400).json({ error: "INVALID_VALUE", message: parsed.error || "Menu inválido." });
          return;
        }
        storedValue = JSON.stringify(parsed.menu);
      }
      if (IMAGE_SETTING_KEYS.has(key) && value.startsWith("data:image/")) {
        if (isR2Configured()) {
          try {
            storedValue = await uploadSiteSettingImageToR2({ dataUrl: value, settingKey: key });
          } catch (err) {
            if (!ALLOW_INLINE_IMAGE_FALLBACK) {
              throw err;
            }
            console.warn("[Settings] R2 upload falhou, usando fallback inline.", err);
            storedValue = value;
          }
        } else {
          if (!ALLOW_INLINE_IMAGE_FALLBACK) {
            res.status(503).json({
              error: "R2_NOT_CONFIGURED",
              message: "Cloudflare R2 não está configurado no servidor.",
              missing: getR2MissingConfig(),
            });
            return;
          }
          storedValue = value;
        }

        if (Buffer.byteLength(storedValue, "utf8") > SITE_SETTINGS_TEXT_LIMIT_BYTES) {
          res.status(413).json({
            error: "IMAGE_TOO_LARGE_INLINE",
            message: "Imagem muito grande para salvar sem R2. Comprima a imagem ou ajuste o R2.",
          });
          return;
        }
      }
      // Link do grupo salvo à mão no admin: marca como manual ANTES de gravar o link,
      // para a atualização de 30 min (que só grava se o link não mudou) não trocar o link salvo.
      const inviteManualKey = manualKeyForInviteKey(key);
      if (inviteManualKey) {
        await db
          .insert(siteSettingsTable)
          .values({ key: inviteManualKey, value: "1", updatedAt: new Date() })
          .onDuplicateKeyUpdate({ set: { value: "1", updatedAt: new Date() } });
      }
      await db
        .insert(siteSettingsTable)
        .values({ key, value: storedValue, updatedAt: new Date() })
        .onDuplicateKeyUpdate({
          set: { value: storedValue, updatedAt: new Date() },
        });
      if (isGatePassword) {
        const session = (req as { adminSession?: { username?: string; role?: string } }).adminSession;
        void writeAdminAuditFromRequest(req, {
          actorUsername: session?.username || "admin",
          actorRole: session?.role || "admin",
          action: "senha_definida",
          entityType: "site_settings",
          entityId: key,
          before: null,
          after: { set: true },
        });
        clearSiteAccessCookie(res, key === "payment_password" ? "payment" : "site");
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("[Settings] Error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

function rateClient(req: { get(name: string): string | undefined; ip?: string }) {
  return selectRateLimitClient({
    get: (name) => req.get(name),
    reqIp: req.ip,
    secret: process.env.STOREFRONT_PROXY_SECRET,
    enforce: clientIpEnforceEnabled(),
  });
}

/** POST /api/verify-password — public endpoint to verify site or payment password */
router.post("/verify-password", async (req, res) => {
  try {
    const { type, password } = req.body as { type?: string; password?: string };
    if (!type || !password) { res.status(400).json({ ok: false }); return; }
    await upgradeLegacyGatePasswords();
    const kind = type === "payment" ? "payment" : "site";
    const key = kind === "payment" ? "payment_password" : "site_password";
    const who = rateClient(req);
    const ip = who.limitIp;
    const limiter = passwordAttemptLimiter(ip, who.enforce);
    const row = await db.select().from(siteSettingsTable).where(eq(siteSettingsTable.key, key));
    const stored = row[0]?.value;
    if (!stored) { res.json({ ok: true, protected: false }); return; }
    const match = matchSitePassword(password, stored);
    if (!match.ok) {
      const failure = limiter.fail(ip, Date.now());
      if (failure.blocked) {
        res.setHeader("Retry-After", String(failure.retryAfterSec));
        res.status(429).json({ ok: false, error: "RATE_LIMITED", retryAfterSec: failure.retryAfterSec });
        return;
      }
      res.json({ ok: false, protected: true });
      return;
    }
    let storedForCookie = stored;
    if (match.legacy) {
      let wrote = false;
      let next = stored;
      try {
        next = hashSitePassword(password);
        wrote = await replacePlaintextGatePassword(key, stored, next);
      } catch {
        wrote = false;
      }
      let fresh: string | null = null;
      let freshOk = false;
      if (!wrote) {
        try {
          const [row] = await db.select().from(siteSettingsTable).where(eq(siteSettingsTable.key, key));
          fresh = row?.value ?? null;
          freshOk = Boolean(fresh && matchSitePassword(password, fresh).ok);
        } catch {
          fresh = null;
        }
      }
      const plan = legacyUnlockValue({ stored, nextHash: next, wrote, fresh, freshOk });
      if (plan.warn) {
        console.warn("[site-password] texto puro permanece; conversão não gravou", { key });
      }
      if (plan.reject) {
        const failure = limiter.fail(ip, Date.now());
        if (failure.blocked) {
          res.setHeader("Retry-After", String(failure.retryAfterSec));
          res.status(429).json({ ok: false, error: "RATE_LIMITED", retryAfterSec: failure.retryAfterSec });
          return;
        }
        res.json({ ok: false, protected: true });
        return;
      }
      storedForCookie = plan.value;
    }
    limiter.succeed(ip);
    if (!setSiteAccessCookie(res, kind, passwordFingerprint(storedForCookie))) {
      res.status(503).json({ ok: false, error: "SITE_ACCESS_UNAVAILABLE" });
      return;
    }
    res.json({ ok: true, protected: true });
  } catch {
    res.status(500).json({ ok: false });
  }
});

/** GET /api/is-protected — check if site/payment is password protected */
router.get("/is-protected", async (req, res) => {
  try {
    const rows = await db.select().from(siteSettingsTable);
    const settings: Record<string, string> = {};
    for (const row of rows) settings[row.key] = row.value;
    const decision = decideSiteProtection(settings, new Date());
    const siteFp = settings.site_password ? passwordFingerprint(settings.site_password) : "";
    const paymentFp = settings.payment_password ? passwordFingerprint(settings.payment_password) : "";
    const siteOpen = !decision.site || readRequestSiteAccess(req, "site", siteFp);
    const paymentOpen = !decision.payment || readRequestSiteAccess(req, "payment", paymentFp);
    res.set("Cache-Control", "no-store");
    res.json({
      site: !siteOpen,
      payment: !paymentOpen,
      configuredSite: decision.site,
      configuredPayment: decision.payment,
      release: siteOpen ? null : decision.release,
    });
  } catch {
    res.set("Cache-Control", "no-store");
    res.json({
      site: true,
      payment: true,
      configuredSite: true,
      configuredPayment: true,
      release: null,
      unavailable: true,
    });
  }
});

/** DELETE /api/admin/settings/:key — remove a setting (restore default) */
router.delete("/admin/settings/:key", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    const key = String(req.params.key);
    if (!ALLOWED_KEYS.includes(key)) {
      res.status(400).json({ error: "INVALID_KEY" });
      return;
    }
    await db.delete(siteSettingsTable).where(eq(siteSettingsTable.key, key));
    // Link do grupo apagado: o grupo volta a receber o link automático.
    const inviteManualKey = manualKeyForInviteKey(key);
    if (inviteManualKey) {
      await db.delete(siteSettingsTable).where(eq(siteSettingsTable.key, inviteManualKey));
    }
    if (key === "site_password" || key === "payment_password") {
      const session = (req as { adminSession?: { username?: string; role?: string } }).adminSession;
      void writeAdminAuditFromRequest(req, {
        actorUsername: session?.username || "admin",
        actorRole: session?.role || "admin",
        action: "senha_removida",
        entityType: "site_settings",
        entityId: key,
        before: null,
        after: { set: false },
      });
      clearSiteAccessCookie(res, key === "payment_password" ? "payment" : "site");
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("[Settings] Delete error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

export default router;
