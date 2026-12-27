import { Router, type IRouter } from "express";
import { db, ordersTable, productsTable, siteSettingsTable, couponsTable } from "@workspace/db";
import { and, eq, inArray } from "drizzle-orm";
import crypto from "crypto";
import { broadcastNotification } from "./notifications";
import { evaluateCouponForProducts, incrementCouponUse } from "./coupons";
import {
  createPixChargeWithProvider,
  buildCallbackUrl,
  genIdentifier,
  PIX_DURATION_MS,
} from "../gateway";
import { getCustomerSession } from "../middlewares/customer-auth";
import { applyAffiliateCreditToOrder, ensureOrderCommission, normalizeAffiliateCode, registerAffiliateLead, resolveAffiliateByCode } from "../lib/affiliates";
import { sendOutboundWebhook } from "../lib/outbound-webhook";
import { queueReportanaDraftComplete, queueReportanaOrderSync } from "../lib/reportana";
import { queueOrderPaidWhatsapp } from "../lib/order-paid-whatsapp";
import { recordOrderActivity } from "../lib/order-activity";
import { pixSecretBoundColumn, rememberIssuedPixTransaction } from "../lib/pix-issue";
import { issueChavePixForOrder, storePixChaveConfig } from "../lib/pix-chave-store";
import { reservationClientIp } from "../lib/client-ip";
import { lookupIpGeo } from "../lib/ip-geo";
import { isMotoboyShippingType, parseFreeShippingMinSubtotalSetting, pickFreeShippingMinSubtotal, resolveShippingCostWithFreeThreshold } from "../lib/free-shipping";
import { MOTOBOY_PIX_DELIVERY_ONLY_KEY, brl, motoboyFeeMatchesCoverage, parseMotoboyPixDeliveryOnly, splitMotoboyPixPayment } from "../lib/motoboy-pix-split";
import { lookupMotoboyCoverage } from "../lib/motoboy-coverage-lookup";
import { mysqlAffectedRows } from "../lib/mysql-affected-rows";
import { isCartEligibleForMotoboy, parseMotoboyEligibleProductIds } from "../lib/motoboy-eligible-products";
import { acceptSelectedVariants, buildVariantLabel, parseVariantGroups, resolveLineImage, snapshotSelectedVariants } from "../lib/variant-groups";
import { getChannelPixGateway, isChannelPaymentMethodEnabled } from "../lib/checkout-channel-settings";
import { normalizeStoredClientDocument } from "../lib/related-shipments";
import { resolveCheckoutSeller } from "../lib/assign-checkout-seller";
import { resolveCheckoutInsurance, computeInsuranceSnapshotForPlan } from "../lib/checkout-insurance";
import { getCheckoutInsuranceConfig } from "../lib/checkout-insurance-settings";
import { applyStoreCreditToOrder } from "../lib/store-credits";
import { consumePromoStockForPaidOrder } from "../lib/promo-stock";
import { PageStockPriceChangedError, loadPageStockViews, releasePageStockReservations } from "../lib/page-stock";
import {
  mainOrderLineQuantity,
  orderLinePrices,
  pageStockRunningTake,
  showPageStockLineQuantity,
  sentPriceMatchesLine,
  unitPriceForOrderLine,
  type PageStockCommitLine,
} from "../lib/page-stock-logic";
import { promoPriceStillApplies } from "../lib/promo-stock-logic";
import { isOrderProductBlocked } from "../lib/product-purchase";
import {
  FlashCheckoutError,
  FlashOfferExpiredError,
  insertOrderConsumingFlash,
  loadFlashLinePlan,
  type FlashLinePlan,
} from "../lib/flash-offer-checkout";
import { flashQuantityAllowed } from "../lib/flash-offer-logic";
import { loadActiveOrderBumps } from "../lib/order-bump-lookup";
import {
  INVALID_CHECKOUT_LINE_MESSAGE,
  anchorProductIdsFromLines,
  checkoutLineQuantity,
  checkoutLineSentPrice,
  priceChangeLineMarker,
  readBumpClaim,
  readClientLineKey,
  resolveCheckoutLineUnitPrice,
} from "../lib/order-bump-price";

const router: IRouter = Router();

type CheckoutProductInput = {
  id: string;
  name?: string;
  quantity: number;
  price: number;
  isBump?: boolean;
  selectedVariants?: Array<{ groupName?: string; option?: string }>;
  variantLabel?: string;
};

function normalizeOrderItemVariants(raw: unknown): Array<{ groupName: string; option: string }> {
  if (!Array.isArray(raw)) return [];

  return raw
    .map((item) => {
      const value = item as Record<string, unknown>;
      const groupName = String(value.groupName ?? "").trim();
      const option = String(value.option ?? "").trim();
      if (!groupName || !option) return null;
      return { groupName, option };
    })
    .filter((item): item is { groupName: string; option: string } => Boolean(item));
}

function resolveUnitPriceForQuantity(product: {
  price: string;
  promoPrice: string | null;
  promoEndsAt: Date | null;
  promoUntilStock?: boolean | null;
  promoStockLeft?: number | null;
  showPageStock?: boolean | null;
  bulkDiscountEnabled: boolean;
  bulkDiscountTiers: string | null;
}, quantity: number, pageStockAvailable: number | null): number {
  return unitPriceForOrderLine(product, quantity, pageStockAvailable);
}

function normalizeIp(raw?: string | null): string {
  return String(raw || "")
    .trim()
    .replace(/^::ffff:/, "")
    .replace(/^\[|\]$/g, "");
}

function getHeaderValue(value: unknown): string {
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = String(item || "").trim();
      if (text) return text;
    }
    return "";
  }
  return String(value || "").trim();
}

function pickFirstForwardedIp(value: unknown): string {
  const raw = getHeaderValue(value);
  if (!raw) return "";
  return raw.split(",")[0]?.trim() || "";
}

function getPurchaseIp(req: { ip?: string; headers?: Record<string, unknown> }): string | null {
  const headers = req.headers || {};
  const candidates = [
    pickFirstForwardedIp(headers["cf-connecting-ip"]),
    pickFirstForwardedIp(headers["x-real-ip"]),
    pickFirstForwardedIp(headers["x-forwarded-for"]),
    pickFirstForwardedIp(headers["x-client-ip"]),
    pickFirstForwardedIp(headers["x-original-forwarded-for"]),
    pickFirstForwardedIp(headers["fastly-client-ip"]),
    String(req.ip || "").trim(),
  ];

  const ip = candidates.find((candidate) => candidate && candidate.toLowerCase() !== "unknown") || "";
  return ip ? normalizeIp(ip) : null;
}

async function getFreeShippingThresholds(): Promise<{ standardMin: number | null; motoboyMin: number | null; motoboyPixDeliveryOnly: boolean }> {
  const rows = await db
    .select({ key: siteSettingsTable.key, value: siteSettingsTable.value })
    .from(siteSettingsTable)
    .where(inArray(siteSettingsTable.key, [
      "checkout_free_shipping_min_subtotal",
      "checkout_free_shipping_min_motoboy",
      MOTOBOY_PIX_DELIVERY_ONLY_KEY,
    ]));

  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    standardMin: parseFreeShippingMinSubtotalSetting(map["checkout_free_shipping_min_subtotal"] ?? ""),
    motoboyMin: parseFreeShippingMinSubtotalSetting(map["checkout_free_shipping_min_motoboy"] ?? ""),
    // Motoboy com Pix só da entrega ligado: o motoboy nunca sai grátis.
    motoboyPixDeliveryOnly: parseMotoboyPixDeliveryOnly(map[MOTOBOY_PIX_DELIVERY_ONLY_KEY] ?? ""),
  };
}

async function getMotoboyEligibleProductIds(): Promise<string[]> {
  const rows = await db
    .select({ value: siteSettingsTable.value })
    .from(siteSettingsTable)
    .where(eq(siteSettingsTable.key, "motoboy_eligible_product_ids"))
    .limit(1);
  return parseMotoboyEligibleProductIds(rows[0]?.value ?? "");
}

// ---------------------------------------------------------------------------
// POST /api/checkout/pix
// Atomically creates an order and generates a PIX charge.
// Replaces the two-step POST /api/orders + POST /api/pix/generate flow to
// eliminate the gap where the client might disconnect between the two calls.
// ---------------------------------------------------------------------------
router.post("/checkout/pix", async (req, res) => {
  const requestId = crypto.randomBytes(4).toString("hex");
  const purchaseIp = getPurchaseIp(req) || "IP_NAO_ENCONTRADO";

  // Log the FULL request payload immediately — before any validation
  console.log(`[CHECKOUT/PIX:${requestId}] Request received`, {
    shippingType: req.body?.shippingType || null,
    sellerCode: req.body?.sellerCode || null,
    hasAddress: !!req.body?.address,
    products: Array.isArray(req.body?.products) ? req.body.products.length : 0,
  });

  try {
    const pixEnabled = await isChannelPaymentMethodEnabled("store", "pix");
    if (!pixEnabled) {
      res.status(403).json({
        error: "PAYMENT_METHOD_DISABLED",
        message: "Pagamento via PIX está temporariamente indisponível.",
      });
      return;
    }

    const customerSession = getCustomerSession(req);
    const guestAccessToken = customerSession ? null : crypto.randomBytes(24).toString("hex");

    const {
      client, address, products, shippingType, includeInsurance,
      insurancePlan,
      shippingCost,
      sellerCode,       couponCode,
      useAffiliateCredit,
      useStoreCredit,
      draftId,
    } = req.body as {
      client: { name: string; email: string; phone: string; document: string };
      address?: {
        cep?: string; street?: string; number?: string; complement?: string;
        neighborhood?: string; city?: string; state?: string;
      };
      products?: CheckoutProductInput[];
      shippingType?: string;
      includeInsurance?: boolean;
      insurancePlan?: string;
      shippingCost?: number;
      insuranceAmount?: number;
      sellerCode?: string;
      couponCode?: string;
      useAffiliateCredit?: boolean;
      useStoreCredit?: boolean;
      draftId?: string;
    };

    const normalizedAffiliateCode = normalizeAffiliateCode(req.body?.affiliateCode);
    const affiliate = normalizedAffiliateCode
      ? await resolveAffiliateByCode(normalizedAffiliateCode)
      : null;
    const affiliateUserId = affiliate?.userId && affiliate.userId !== customerSession?.userId
      ? affiliate.userId
      : null;

    // ── Validate client fields ────────────────────────────────────────────
    if (!client?.name || !client?.email || !client?.phone || !client?.document) {
      console.warn(`[CHECKOUT/PIX:${requestId}] Validation failed — missing client fields:`, {
        name: !client?.name, email: !client?.email,
        phone: !client?.phone, document: !client?.document,
      });
      res.status(400).json({ error: "INVALID_INPUT", message: "Nome, e-mail, telefone e CPF são obrigatórios." });
      return;
    }

    // ── Create the order record ───────────────────────────────────────────
    const orderId = crypto.randomBytes(8).toString("hex");

    const productItems = Array.isArray(products) ? products : [];
    if (productItems.length === 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Carrinho vazio." });
      return;
    }
    const productIds = Array.from(new Set(productItems.map((p) => String(p?.id || "")).filter(Boolean)));
    let productRows = new Map<string, typeof productsTable.$inferSelect>();
    if (productIds.length > 0) {
      const rows = await db.select().from(productsTable).where(inArray(productsTable.id, productIds));
      productRows = new Map(rows.map((row) => [row.id, row]));
    }
    for (const item of productItems) {
      const productId = String(item?.id || "").trim();
      const product = productRows.get(productId);
      if (!product?.showPageStock) continue;
      if (!showPageStockLineQuantity(item?.quantity).ok) {
        res.status(400).json({
          error: "INVALID_QUANTITY",
          message: "Informe uma quantidade inteira de 1 até 9999 neste produto.",
        });
        return;
      }
    }

    const flashReservationId = String(req.body?.flashReservationId || "").trim();
    const flashVisitorId = String(req.body?.flashVisitorId || "").trim();
    let flashPlan: FlashLinePlan | null = null;
    if (flashReservationId) {
      try {
        flashPlan = await loadFlashLinePlan({
          reservationId: flashReservationId,
          visitorId: flashVisitorId,
          userId: customerSession?.userId ?? null,
        });
      } catch (err) {
        if (err instanceof FlashCheckoutError) {
          res.status(err.status).json({ error: err.code, message: err.message });
          return;
        }
        throw err;
      }
      if (couponCode?.trim()) {
        res.status(400).json({
          error: "FLASH_COUPON",
          message: "Cupom não combina com a oferta relâmpago.",
        });
        return;
      }
    }

    let pageStockViews: Awaited<ReturnType<typeof loadPageStockViews>> | null = null;
    const flaggedIds = [...productRows.values()].filter((row) => row.showPageStock).map((row) => row.id);
    if (flaggedIds.length > 0) {
      try {
        pageStockViews = await loadPageStockViews(flaggedIds);
      } catch (err) {
        console.error("[checkout] leitura do estoque da página", err);
        pageStockViews = null;
      }
    }
    const pageStockLines: PageStockCommitLine[] = [];
    const pageStockLeft = new Map<string, number>();

    const unavailableProducts: string[] = [];
    const variantErrors: string[] = [];
    const priceChanges: Array<{ id: string; name: string; sentPrice: number; currentPrice: number; quantity: number; lineKey?: string; bumpLine?: boolean }> = [];
    let flashUnits = 0;
    let rejectedLine = false;
    const anyLineMarkedFlash = productItems.some((item) => {
      const row = item as { flashOffer?: boolean; isBump?: boolean };
      return row.flashOffer === true && row.isBump !== true;
    });
    const anchorIds = anchorProductIdsFromLines(productItems);
    const bumps = productItems.some((item) => item?.isBump === true)
      ? await loadActiveOrderBumps(anchorIds)
      : [];
    const anchorSet = new Set(anchorIds);
    const usedBumpIds = new Set<string>();
    const orderProducts = productItems
      .map((item) => {
        const productId = String(item?.id || "").trim();
        const quantity = checkoutLineQuantity(item?.quantity);
        const sentUnitPrice = checkoutLineSentPrice(item?.price);
        if (!item || !productId || quantity == null || sentUnitPrice == null) {
          rejectedLine = true;
          return null;
        }

        const current = productRows.get(productId);
        if (!current || isOrderProductBlocked(current)) {
          unavailableProducts.push(productId);
          return null;
        }

        const stockKey = productId.toLowerCase();
        if (current.showPageStock && pageStockViews && !pageStockLeft.has(stockKey)) {
          pageStockLeft.set(stockKey, pageStockViews.get(current.id)?.available ?? pageStockViews.get(stockKey)?.available ?? 0);
        }
        const pageAvailable = !current.showPageStock || !pageStockViews ? null : (pageStockLeft.get(stockKey) ?? 0);
        const claim = readBumpClaim(item);
        const clientLineKey = readClientLineKey((item as { lineKey?: unknown }).lineKey);
        const decision = resolveCheckoutLineUnitPrice({
          quantity,
          sentUnitPrice,
          claimedBump: claim.claimedBump,
          lineProductId: productId,
          bumpOfferId: claim.bumpOfferId,
          bumpAnchorProductId: claim.bumpAnchorProductId,
          bumpTierQty: claim.bumpTierQty,
          anchorProductIds: anchorSet,
          bumps,
          listPrice: Number(current.price),
          catalogUnitPrice: resolveUnitPriceForQuantity(current, quantity, pageAvailable),
          catalogUnitPriceForQuantity: (qty) => resolveUnitPriceForQuantity(current, qty, pageAvailable),
          chargeListPrice: false,
          usedBumpIds,
          flash: flashPlan
            ? {
                planProductId: flashPlan.productId,
                unitPrice: flashPlan.unitPrice,
                lineMarkedFlash: (item as { flashOffer?: boolean }).flashOffer === true,
                anyLineMarkedFlash,
              }
            : null,
        });
        if (!decision.ok) {
          rejectedLine = true;
          return null;
        }
        const isBump = decision.isBump;
        if (current.showPageStock && pageAvailable != null) {
          const used = pageStockRunningTake(current, quantity, pageAvailable);
          pageStockLeft.set(stockKey, Math.max(0, pageAvailable - used));
        }
        const rawSelectedVariants = normalizeOrderItemVariants(item.selectedVariants);
        const groups = parseVariantGroups(current.variantGroups);
        let selectedVariants = rawSelectedVariants;
        if (!isBump && groups.length > 0) {
          const accepted = acceptSelectedVariants(groups, rawSelectedVariants);
          if (!accepted.ok) {
            variantErrors.push(accepted.message);
            return null;
          }
          selectedVariants = accepted.selected;
        }
        const variantSnapshots = snapshotSelectedVariants(groups, selectedVariants);
        const variantLabel = String(item.variantLabel || "").trim() || buildVariantLabel(selectedVariants);
        const rawName = String(item.name || current.name || "Produto");
        const productName = variantLabel && !rawName.includes(variantLabel)
          ? `${rawName} - ${variantLabel}`
          : rawName;

        if (isBump || decision.isFlashLine) {
          pageStockLines.push({
            productId,
            quantity,
            unitPrice: decision.segments[0]?.serverUnitPrice ?? sentUnitPrice,
            name: current.name,
            skipPriceCheck: true,
          });
          return decision.segments.map((segment) => {
            if (segment.isFlashLine) flashUnits += segment.quantity;
            if (segment.priceChanged) {
              priceChanges.push({
                id: productId,
                name: current.name,
                sentPrice: sentUnitPrice,
                currentPrice: segment.serverUnitPrice,
                quantity: segment.quantity,
                ...priceChangeLineMarker(claim.claimedBump, clientLineKey),
              });
            }
            return {
              id: productId,
              name: productName,
              quantity: segment.quantity,
              price: segment.serverUnitPrice,
              costPrice: Number(current.costPrice || 0),
              image: resolveLineImage(current.image, current.variantGroups, selectedVariants),
              selectedVariants: variantSnapshots.length > 0 ? variantSnapshots : undefined,
              variantLabel: variantLabel || undefined,
              flashOffer: segment.isFlashLine ? true as const : undefined,
            };
          });
        }

        const promoStill = promoPriceStillApplies(current);
        const priced = orderLinePrices({
          quantity,
          available: pageAvailable,
          showPageStock: current.showPageStock === true,
          promoUnit: promoStill ? Number(current.promoPrice) : null,
          regularUnit: Number(current.price || 0),
          reserve: current.showPageStock === true && pageAvailable != null,
        });
        const catalogUnit = unitPriceForOrderLine(current, quantity, pageAvailable);
        const useBulk = current.bulkDiscountEnabled === true && Math.abs(catalogUnit - priced.compareUnit) > 0.001;
        const pricedUnit = useBulk ? catalogUnit : priced.compareUnit;
        const mixed = !useBulk && priced.slices.length > 1;
        if (!sentPriceMatchesLine(sentUnitPrice, pricedUnit, mixed)) {
          priceChanges.push({
            id: productId,
            name: current.name,
            sentPrice: sentUnitPrice,
            currentPrice: pricedUnit,
            quantity,
            ...priceChangeLineMarker(claim.claimedBump, clientLineKey),
          });
        }
        pageStockLines.push({
          productId,
          quantity,
          unitPrice: pricedUnit,
          name: current.name,
          skipPriceCheck: false,
        });
        const slices = useBulk
          ? [{ quantity, unitPrice: pricedUnit }]
          : priced.slices;
        return slices.map((slice) => ({
          id: productId,
          name: productName,
          quantity: slice.quantity,
          price: slice.unitPrice,
          costPrice: Number(current.costPrice || 0),
          image: resolveLineImage(current.image, current.variantGroups, selectedVariants),
          selectedVariants: variantSnapshots.length > 0 ? variantSnapshots : undefined,
          variantLabel: variantLabel || undefined,
        }));
      })
      .flatMap((item) => item ?? []);

    if (rejectedLine) {
      res.status(400).json({
        error: "INVALID_INPUT",
        message: INVALID_CHECKOUT_LINE_MESSAGE,
      });
      return;
    }

    if (variantErrors.length > 0) {
      res.status(400).json({
        error: "INVALID_VARIANT",
        message: variantErrors[0],
      });
      return;
    }

    if (unavailableProducts.length > 0) {
      res.status(400).json({
        error: "UNAVAILABLE_PRODUCT",
        message: "Um ou mais produtos não estão mais disponíveis.",
      });
      return;
    }

    if (priceChanges.length > 0) {
      res.status(409).json({
        error: "PRICE_CHANGED",
        message: "Os preços do carrinho foram atualizados. Revise e tente novamente.",
        items: priceChanges,
      });
      return;
    }

    if (flashPlan && !flashQuantityAllowed(flashUnits)) {
      res.status(400).json({
        error: "FLASH_QUANTITY",
        message: "Inclua o produto da oferta relâmpago no pedido.",
      });
      return;
    }

    if (isMotoboyShippingType(shippingType)) {
      const eligibleIds = await getMotoboyEligibleProductIds();
      const cartIds = orderProducts.map((p) => p.id);
      if (!isCartEligibleForMotoboy(cartIds, eligibleIds)) {
        res.status(400).json({
          error: "MOTOBOY_NOT_ELIGIBLE",
          message: "Um ou mais produtos do carrinho não podem ser entregues por Motoboy. Escolha o frete padrão da loja.",
        });
        return;
      }
    }

    const computedSubtotal = orderProducts.reduce((acc, p) => acc + (Number(p.quantity) || 0) * (Number(p.price) || 0), 0);
    const shippingBaseCost = Math.max(0, Number(shippingCost) || 0);
    const freeShippingThresholds = await getFreeShippingThresholds();
    const freeShippingMinSubtotal = pickFreeShippingMinSubtotal({
      shippingType,
      standardMin: freeShippingThresholds.standardMin,
      motoboyMin: freeShippingThresholds.motoboyMin,
      motoboyNeverFree: freeShippingThresholds.motoboyPixDeliveryOnly,
    });
    const computedShippingCost = resolveShippingCostWithFreeThreshold({
      subtotal: computedSubtotal,
      shippingBaseCost,
      freeShippingMinSubtotal,
    });
    const insuranceConfig = await getCheckoutInsuranceConfig();
    const computedInsurance = resolveCheckoutInsurance({
      ...insuranceConfig,
      includeInsurance: Boolean(includeInsurance),
      insurancePlan,
      subtotal: computedSubtotal,
      items: orderProducts.map((p) => ({ id: p.id, quantity: p.quantity, price: p.price })),
    });
    const computedInsuranceAmount = computedInsurance.insuranceAmount;
    const resolvedIncludeInsurance = computedInsurance.includeInsurance;
    const resolvedInsurancePlan = computedInsurance.insurancePlan;
    const insuranceSnapshot = computeInsuranceSnapshotForPlan({
      plan: resolvedInsurancePlan,
      subtotal: computedSubtotal,
      insuranceAmount: computedInsuranceAmount,
      keepPercent: insuranceConfig.keepPercent,
      cashbackEnabled: insuranceConfig.cashbackEnabled,
    });
    const computedBaseTotal = computedSubtotal + computedShippingCost + computedInsuranceAmount;

    let normalizedCouponCode: string | null = null;
    let computedDiscountAmount = 0;

    if (couponCode?.trim()) {
      const cleanCouponCode = String(couponCode).trim().toUpperCase();
      const [coupon] = await db.select().from(couponsTable).where(eq(couponsTable.code, cleanCouponCode));
      if (!coupon) {
        res.status(400).json({ error: "INVALID_COUPON", message: "Cupom não encontrado." });
        return;
      }
      const evaluation = evaluateCouponForProducts(coupon, orderProducts, computedBaseTotal);
      if (!evaluation.valid) {
        res.status(400).json({
          error: evaluation.error || "INVALID_COUPON",
          message: evaluation.message || "Cupom inválido para este carrinho.",
        });
        return;
      }
      normalizedCouponCode = cleanCouponCode;
      computedDiscountAmount = evaluation.discountAmount;

      console.warn(`[CHECKOUT/PIX:${requestId}] Coupon applied`, {
        code: cleanCouponCode,
        orderValue: computedBaseTotal,
        eligibleSubtotal: evaluation.eligibleSubtotal,
        discountAmount: evaluation.discountAmount,
        productsCount: orderProducts.length,
        purchaseIp,
        customerEmail: client?.email || null,
      });
    }

    const amount = Math.max(0, computedBaseTotal - computedDiscountAmount);
    if (!amount || amount <= 0) {
      console.warn(`[CHECKOUT/PIX:${requestId}] Validation failed — invalid computed amount: ${amount}`);
      res.status(400).json({ error: "INVALID_INPUT", message: "Valor inválido. Deve ser maior que zero." });
      return;
    }

    // ── Motoboy: Pix só da entrega — confere a taxa antes de gravar ──────
    // A taxa vem do navegador. Com o botão ligado, a API confere com a
    // cobertura do endereço: taxa diferente da cobertura volta 409 (o cliente
    // escolhe o frete de novo), para o checkout nunca mostrar uma divisão que
    // a API não faz. Cobertura sem resposta (fora do ar ou demorou): não
    // divide e o Pix cobra o pedido inteiro.
    let motoboyFeeConfirmed = false;
    if (
      freeShippingThresholds.motoboyPixDeliveryOnly
      && isMotoboyShippingType(shippingType)
      && computedShippingCost >= 0.01
    ) {
      try {
        const coverage = await lookupMotoboyCoverage({
          cep: address?.cep ?? null,
          bairro: address?.neighborhood ?? null,
          cidade: address?.city ?? null,
        });
        // Cotação por distância que estourou o tempo pode cair na faixa de
        // CEP com outro preço: aí não recusa (o cliente ficaria preso), só
        // não divide e o Pix cobra tudo.
        const coveragePrice = coverage.distanceTimedOut ? null : coverage.match?.price ?? null;
        if (coveragePrice != null && !motoboyFeeMatchesCoverage(computedShippingCost, coveragePrice)) {
          console.warn(`[CHECKOUT/PIX:${requestId}] Motoboy fee ${computedShippingCost} differs from coverage ${coveragePrice}`);
          res.status(409).json({
            error: "SHIPPING_CHANGED",
            message: "O valor do Motoboy para este endereço mudou. Escolha o frete de novo e finalize.",
          });
          return;
        }
        motoboyFeeConfirmed = motoboyFeeMatchesCoverage(computedShippingCost, coveragePrice);
        if (!motoboyFeeConfirmed) {
          console.warn(`[CHECKOUT/PIX:${requestId}] Motoboy split skipped: ${coverage.distanceTimedOut ? "distance quote timed out" : "no coverage match"}`);
        }
      } catch (err) {
        console.warn(`[CHECKOUT/PIX:${requestId}] Motoboy split skipped: coverage lookup failed`, err instanceof Error ? err.message : err);
      }
    }

    const assignedSeller = await resolveCheckoutSeller(sellerCode);
    const resolvedSellerCode = assignedSeller.sellerCode;
    const sellerCommissionRateSnapshot = assignedSeller.commissionRateSnapshot;

    try {
      await insertOrderConsumingFlash({
      id:                  orderId,
      userId:              customerSession?.userId ?? null,
      guestAccessToken,
      affiliateUserId,
      affiliateCode:       affiliateUserId ? normalizedAffiliateCode : null,
      clientName:          client.name,
      clientEmail:         client.email,
      clientPhone:         client.phone,
      clientDocument:      normalizeStoredClientDocument(client.document),
      purchaseIp,
      addressCep:          address?.cep          || null,
      addressStreet:       address?.street       || null,
      addressNumber:       address?.number       || null,
      addressComplement:   address?.complement   || null,
      addressNeighborhood: address?.neighborhood || null,
      addressCity:         address?.city         || null,
      addressState:        address?.state        || null,
      products:            orderProducts,
      shippingType:        shippingType || "Frete",
      includeInsurance:    resolvedIncludeInsurance,
      insurancePlan:       resolvedInsurancePlan === "none" ? null : resolvedInsurancePlan,
      subtotal:            String(computedSubtotal),
      shippingCost:        String(computedShippingCost),
      insuranceAmount:     String(computedInsuranceAmount),
      insuranceKeepAmount: String(insuranceSnapshot.keepAmount),
      insuranceCashbackAmount: String(insuranceSnapshot.cashbackAmount),
      insuranceClaimStatus: "none",
      insuranceReshipCount: 0,
      insuranceCashbackGranted: false,
      total:               String(amount),
      status:              "pending",
      paymentMethod:       "pix",
      pixSecretBound:      pixSecretBoundColumn(),
      sellerCode:          resolvedSellerCode,
      sellerCommissionRateSnapshot: String(sellerCommissionRateSnapshot),
      couponCode:          normalizedCouponCode,
      discountAmount:      computedDiscountAmount > 0 ? String(computedDiscountAmount) : null,
    }, flashPlan?.reservationId ?? null, { lines: pageStockLines, clientIp: reservationClientIp({ get: (name) => req.get(name), secret: process.env.STOREFRONT_PROXY_SECRET }) });
    } catch (err) {
      if (err instanceof FlashOfferExpiredError) {
        res.status(409).json({ error: "FLASH_EXPIRED", message: "Essa oferta expirou." });
        return;
      }
      if (err instanceof PageStockPriceChangedError) {
        res.status(409).json({
          error: "PRICE_CHANGED",
          message: "Os preços do carrinho foram atualizados. Revise e tente novamente.",
          items: err.items,
        });
        return;
      }
      throw err;
    }

    const [createdOrderRow] = await db
      .select({ orderNumber: ordersTable.orderNumber })
      .from(ordersTable)
      .where(eq(ordersTable.id, orderId))
      .limit(1);
    const orderNumber = createdOrderRow?.orderNumber ?? null;

    let affiliateCreditUsed = 0;
    let storeCreditUsed = 0;
    if (useAffiliateCredit === true && customerSession?.userId) {
      affiliateCreditUsed = await applyAffiliateCreditToOrder({
        userId: customerSession.userId,
        orderId,
        requestedAmount: amount,
      });
    }
    if (useStoreCredit === true && customerSession?.userId) {
      storeCreditUsed = await applyStoreCreditToOrder({
        userId: customerSession.userId,
        orderId,
        requestedAmount: Math.max(0, amount - affiliateCreditUsed),
      });
    }

    const creditsUsed = affiliateCreditUsed + storeCreditUsed;
    if (creditsUsed > 0) {
      const payableAmount = Math.max(0, amount - creditsUsed);
      const method = payableAmount <= 0
        ? (storeCreditUsed > 0 && affiliateCreditUsed <= 0 ? "store_credit" : "affiliate_credit")
        : "pix";
      await db
        .update(ordersTable)
        .set({
          total: String(payableAmount),
          affiliateCreditUsed: affiliateCreditUsed > 0 ? String(affiliateCreditUsed) : null,
          storeCreditUsed: storeCreditUsed > 0 ? String(storeCreditUsed) : null,
          paymentMethod: method,
          status: payableAmount <= 0 ? "paid" : "pending",
          updatedAt: new Date(),
        })
        .where(eq(ordersTable.id, orderId));
    }

    if (affiliateUserId) {
      await registerAffiliateLead({
        affiliateUserId,
        referredUserId: customerSession?.userId ?? null,
        referredEmail: client?.email ?? null,
      });
    }

    console.log(`[CHECKOUT/PIX:${requestId}] Order created: ${orderId} (sellerCode=${resolvedSellerCode || "none"})`);

    // Geo lookup — fire and forget, não bloqueia a resposta
    lookupIpGeo(purchaseIp).then((geo) => {
      if (!geo) return;
      db.update(ordersTable)
        .set({ ipCity: geo.city, ipRegion: geo.region, ipIsp: geo.isp, ipIsProxy: geo.isProxy })
        .where(eq(ordersTable.id, orderId))
        .catch(() => {});
    }).catch(() => {});

    broadcastNotification({
      type: "new_order",
      data: {
        id:            orderId,
        clientName:    client.name,
        total:         amount,
        paymentMethod: "pix",
        sellerCode:    resolvedSellerCode,
        createdAt:     new Date().toISOString(),
      },
    });
    void sendOutboundWebhook("new_order", {
      id: orderId,
      clientName: client.name,
      total: amount,
      paymentMethod: "pix",
      sellerCode: resolvedSellerCode,
      createdAt: new Date().toISOString(),
    });
    void recordOrderActivity({
      orderId,
      type: "created",
      label: "Pedido criado",
      actorType: "customer",
      actorName: String(client.name || "").trim() || null,
      detail: "PIX",
    });

    // Increment coupon usage if applicable
    if (normalizedCouponCode) {
      try { await incrementCouponUse(normalizedCouponCode); } catch { /* non-fatal */ }
    }

    let payableAmount = Math.max(0, amount - affiliateCreditUsed - storeCreditUsed);

    // ── Motoboy: Pix só da entrega (ligado no admin) ─────────────────────
    // O Pix cobra a taxa do motoboy; o resto fica para pagar quando o
    // motoboy chega. O total do pedido passa a ser o valor do Pix (como o
    // saldo da loja já faz) e o saldo fica em amount_due_on_delivery. A taxa
    // foi conferida com a cobertura antes de gravar o pedido. Taxa zero,
    // cobertura sem resposta ou carrinho que não passa da taxa: o Pix cobra
    // tudo, como antes.
    let amountDueOnDelivery = 0;
    if (payableAmount > 0 && isMotoboyShippingType(shippingType) && freeShippingThresholds.motoboyPixDeliveryOnly) {
      const split = splitMotoboyPixPayment({
        enabled: true,
        isMotoboy: true,
        shippingCost: computedShippingCost,
        payable: payableAmount,
      });
      if (split && motoboyFeeConfirmed) {
        const splitResult = await db
          .update(ordersTable)
          .set({
            total: String(split.pixAmount),
            amountDueOnDelivery: String(split.dueOnDelivery),
            updatedAt: new Date(),
          })
          .where(and(eq(ordersTable.id, orderId), eq(ordersTable.status, "pending")));
        // Só cobra a taxa se o pedido foi mesmo gravado assim; senão o Pix
        // cobra o pedido inteiro, como antes.
        if (mysqlAffectedRows(splitResult) === 1) {
          payableAmount = split.pixAmount;
          amountDueOnDelivery = split.dueOnDelivery;
          void recordOrderActivity({
            orderId,
            type: "motoboy_pix_split",
            label: "Motoboy: Pix só da entrega",
            actorType: "system",
            actorName: "Checkout",
            detail: `Pix de ${brl(split.pixAmount)} (entrega) · ${brl(split.dueOnDelivery)} na entrega`,
          });
        } else {
          console.warn(`[CHECKOUT/PIX:${requestId}] Motoboy split not applied for order ${orderId}`);
        }
      }
    }
    const amountDueOnDeliveryField = amountDueOnDelivery > 0 ? amountDueOnDelivery : null;

    if (payableAmount <= 0) {
      await ensureOrderCommission(orderId);
      await consumePromoStockForPaidOrder(orderId);
      broadcastNotification({ type: "order_paid", data: { id: orderId, status: "paid" } });
      void sendOutboundWebhook("order_paid", {
        id: orderId,
        status: "paid",
        clientName: client.name,
        total: amount,
        coveredByAffiliateCredit: affiliateCreditUsed > 0,
        coveredByStoreCredit: storeCreditUsed > 0,
      });
      await queueOrderPaidWhatsapp(orderId, true);
      void recordOrderActivity({
        orderId,
        type: "status",
        label: storeCreditUsed > 0 ? "Pago (saldo da loja)" : "Pago (crédito afiliado)",
        actorType: "system",
        actorName: "Sistema",
      });
      queueReportanaOrderSync(orderId);
      queueReportanaDraftComplete(draftId, orderId);
      res.json({
        orderId,
        orderNumber,
        affiliateCode: affiliateUserId ? normalizedAffiliateCode : null,
        guestAccessToken,
        isGuestOrder: !customerSession,
        status: "paid",
        coveredByAffiliateCredit: affiliateCreditUsed > 0 && payableAmount <= 0,
        coveredByStoreCredit: storeCreditUsed > 0 && payableAmount <= 0,
        affiliateCreditUsed,
        storeCreditUsed,
        remainingToPay: 0,
        sellerCode: resolvedSellerCode,
        sellerWhatsapp: assignedSeller.whatsapp,
        sellerName: assignedSeller.name,
      });
      return;
    }

    // ── Pix pela chave da loja (QR próprio, sem gateway) ───────────────────
    // Ligado no painel e com a chave no ambiente: valor exato com desconto de
    // identificação (centavos únicos), pra o Pix achar o pedido no extrato lido pelo Banco MCP.
    const chaveConfig = await storePixChaveConfig().catch((err) => {
      console.error(`[CHECKOUT/PIX:${requestId}] Pix chave config error:`, err instanceof Error ? err.message : err);
      return null;
    });
    if (chaveConfig) {
      let issued;
      try {
        issued = await issueChavePixForOrder({
          config: chaveConfig,
          orderId,
          orderNumber,
          baseCents: Math.round(payableAmount * 100),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Erro ao gerar pagamento PIX.";
        console.error(`[CHECKOUT/PIX:${requestId}] Pix chave error for order ${orderId}:`, msg);
        await db.update(ordersTable)
          .set({ status: "cancelled", updatedAt: new Date() })
          .where(eq(ordersTable.id, orderId))
          .catch(() => {});
        await releasePageStockReservations(orderId, "cancelled");
        queueReportanaOrderSync(orderId);
        res.status(400).json({ error: "GATEWAY_ERROR", message: "Não foi possível gerar o PIX. Tente novamente." });
        return;
      }
      queueReportanaOrderSync(orderId);
      queueReportanaDraftComplete(draftId, orderId);
      const chargedAmount = issued.amountCents / 100;
      console.log(`[CHECKOUT/PIX:${requestId}] Pix chave for order ${orderId} amount=${chargedAmount} uniqueCents=${issued.uniqueCents ?? "none"}`);
      res.json({
        orderId,
        orderNumber,
        affiliateCode: affiliateUserId ? normalizedAffiliateCode : null,
        guestAccessToken,
        isGuestOrder: !customerSession,
        gatewayProvider: "chave",
        transactionId: issued.transactionId,
        status: "PENDING",
        affiliateCreditUsed,
        remainingToPay: chargedAmount,
        amountDueOnDelivery: amountDueOnDeliveryField,
        pixAmount: chargedAmount,
        pixUniqueCents: issued.uniqueCents,
        pixCode: issued.pixCode,
        pixBase64: issued.qrDataUrl,
        pixImage: "",
        expiresAt: new Date(Date.now() + PIX_DURATION_MS).toISOString(),
        sellerCode: resolvedSellerCode,
        sellerWhatsapp: assignedSeller.whatsapp,
        sellerName: assignedSeller.name,
      });
      return;
    }

    // ── Generate PIX charge ───────────────────────────────────────────────
    const gatewayProvider = await getChannelPixGateway("store");
    const identifier  = genIdentifier();
    const webhookSecret = String(process.env.WEBHOOK_SHARED_SECRET || "").trim();
    const callbackBase = buildCallbackUrl(req as never, "/webhook/pix");
    const callbackUrl = webhookSecret
      ? `${callbackBase}${callbackBase.includes("?") ? "&" : "?"}whsec=${encodeURIComponent(webhookSecret)}`
      : callbackBase;
    console.log(`[CHECKOUT/PIX:${requestId}] Generating PIX for order ${orderId} via ${gatewayProvider} amount=${payableAmount}`);

    let gatewayData;
    try {
      gatewayData = await createPixChargeWithProvider({
        identifier,
        amount: payableAmount,
        provider: gatewayProvider,
        client: {
          name:     client.name,
          email:    client.email,
          phone:    client.phone,
          document: client.document,
        },
        metadata: {
          orderId,
          shippingType:     shippingType || "normal",
          includeInsurance: String(resolvedIncludeInsurance),
          insurancePlan: resolvedInsurancePlan,
        },
        callbackUrl,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Erro ao gerar pagamento PIX.";
      console.error(`[CHECKOUT/PIX:${requestId}] Gateway error for order ${orderId}:`, msg);
      // Order was created but PIX failed — mark as failed so admin knows
      await db.update(ordersTable)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(eq(ordersTable.id, orderId))
        .catch(() => {});
      await releasePageStockReservations(orderId, "cancelled");
      queueReportanaOrderSync(orderId);
      res.status(400).json({ error: "GATEWAY_ERROR", message: msg });
      return;
    }

    const expiresAt = new Date(Date.now() + PIX_DURATION_MS).toISOString();

    await rememberIssuedPixTransaction(gatewayData.transactionId);
    await db.update(ordersTable)
      .set({
        transactionId: gatewayData.transactionId,
        pixCode: gatewayData.pix?.code || null,
        status: "awaiting_payment",
        updatedAt: new Date(),
      })
      .where(eq(ordersTable.id, orderId));
    queueReportanaOrderSync(orderId);
    queueReportanaDraftComplete(draftId, orderId);

    console.log(`[CHECKOUT/PIX:${requestId}] PIX generated — transactionId: ${gatewayData.transactionId}`);

    res.json({
      orderId,
      orderNumber,
      affiliateCode: affiliateUserId ? normalizedAffiliateCode : null,
      guestAccessToken,
      isGuestOrder: !customerSession,
      gatewayProvider: gatewayData.gatewayProvider || gatewayProvider,
      transactionId: gatewayData.transactionId,
      status:        gatewayData.status,
      affiliateCreditUsed,
      remainingToPay: payableAmount,
      amountDueOnDelivery: amountDueOnDeliveryField,
      pixCode:       gatewayData.pix?.code   || "",
      pixBase64:     gatewayData.pix?.base64 || "",
      pixImage:      gatewayData.pix?.image  || "",
      expiresAt,
      sellerCode: resolvedSellerCode,
      sellerWhatsapp: assignedSeller.whatsapp,
      sellerName: assignedSeller.name,
    });
  } catch (err) {
    console.error(`[CHECKOUT/PIX:${requestId}] Unexpected error:`, err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro interno ao processar pedido. Tente novamente." });
  }
});

export default router;
