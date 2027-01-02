import { Router, type IRouter, type Request, type Response } from "express";
import { db, pool, ordersTable, customChargesTable, productsTable, siteSettingsTable, reshipmentsTable, couponsTable, motoboyBookingsTable, customerUsersTable, orderShipmentsTable, sellersTable, sellerCommissionBatchesTable, orderActivityTable, type OrderShipment } from "@workspace/db";
import { allocateShippingSlot, releaseShippingSlot, reallocateShippingSlot, isStandardShipping } from "../lib/shipping-queue-allocator";
import { desc, and, gte, lte, eq, inArray, isNull, ne, notInArray, sql, not, type SQL } from "drizzle-orm";
import crypto from "crypto";
import { getAdminScope, requireAdminAuth, requirePrimaryAdmin, verifyCurrentAdminPassword } from "./admin-auth";
import { forbidSellerStaff, requireOrderEditGrant } from "../lib/seller-staff-access";
import { broadcastNotification } from "./notifications";
import { evaluateCouponForProducts, incrementCouponUse } from "./coupons";
import {
  createPixChargeWithProvider,
  buildCallbackUrl,
  genIdentifier,
  PIX_DURATION_MS,
} from "../gateway";
import { getCustomerSession, requireCustomerAuth } from "../middlewares/customer-auth";
import { pixSecretBoundColumn, rememberIssuedPixTransaction } from "../lib/pix-issue";
import { adminProofDataError } from "../lib/admin-proof-data";
import { paymentProofSha256 } from "../lib/duplicate-order-payment";
import {
  duplicateErrorCode,
  duplicateHttpStatus,
  DuplicateHoldSignal,
  loadDuplicateDecision,
  readOpenHoldAmount,
  recheckDuplicateLocked,
  recordPaymentProofHash,
  releasePaymentHold,
} from "../lib/duplicate-order-payment-store";
import { inspectPaymentProof } from "../lib/payment-proof";
import { acceptSelectedVariants, buildVariantLabel, parseVariantGroups, resolveLineImage, resolveOrderEditLineVariants, snapshotSelectedVariants, variantImageUrl } from "../lib/variant-groups";
import {
  ensureOrderCommission,
  normalizeAffiliateCode,
  registerAffiliateLead,
  resolveAffiliateByCode,
} from "../lib/affiliates";
import { getReshipmentByOrderIds } from "../lib/reshipments";
import {
  debitOrderInventoryOnce,
  inventoryPoolLabel,
  isInventoryPoolChangeAllowed,
  itemsForPoolRelease,
  parseInventoryPool,
  pickOrderInventoryDebit,
  resolveOrderInventoryItems,
  swapOrderInventoryPool,
  type InventoryPoolKind,
  type ResolvedOrderInventoryItem,
} from "../lib/order-inventory-debit";
import { inventoryOrderLabel } from "../lib/inventory-movement-reason";
import {
  authorizeInventoryExit,
  inventoryExitPasswordApplies,
  readPasswordFromBody,
} from "../lib/inventory-exit-access";
import {
  attachShipmentsToMappedOrders,
  ensurePackageInventoryDebited,
  getOrderShipment,
  listOrderShipments,
  listOrderShipmentsByOrderIds,
  mapOrderShipmentPublic,
  OrderShipmentError,
  rollupOrderFromPackages,
  saveOrderShipmentAllocation,
  syncOrderShipmentItems,
  updateOrderShipment,
} from "../lib/order-shipments";
import { isOpenShippingListOrder } from "../lib/order-shipments-logic";
import { attachCarrierLossFlags } from "../lib/carrier-loss-store";
import { lookupIpGeo } from "../lib/ip-geo";
import { listEnvioEcomAccountsPublic, resolveEnvioEcomInventoryPool } from "../lib/envioecom-accounts";
import {
  RELATED_SHIPMENTS_SCAN_LIMIT,
  buildRelatedShipments,
  cpfForRelatedShipments,
  emptyRelatedShipments,
  fillRelatedShipmentCatalogImages,
  normalizeStoredClientDocument,
  relatedShipmentProductIdsMissingImage,
} from "../lib/related-shipments";
import { getR2MissingConfig, isR2Configured, uploadOrderTrackingLabelToR2 } from "../lib/r2";
import { sendOutboundWebhook } from "../lib/outbound-webhook";
import { queueReportanaDraftComplete, queueReportanaOrderSync } from "../lib/reportana";
import { queueOrderPaidWhatsapp } from "../lib/order-paid-whatsapp";
import { scheduleFilmagemPaidNotice } from "../lib/order-filmagem-whatsapp";
import { announceTrackingCode } from "../lib/order-tracking-whatsapp";
import { customerVisibleObservation, isObservationVisibleToCustomer } from "../lib/order-observation-visibility";
import { formatShippingForecastDateBR, normalizeShippingForecastDate } from "../lib/shipping-forecast";
import { listOrderActivity, recordAdminActivity, recordOrderActivity } from "../lib/order-activity";
import { costRefreshDetail, fillMissingItemCosts, missingCostProductIds } from "../lib/order-cost-refresh";
import { parseShippingVia } from "../lib/shipping-via";
import { mysqlAffectedRows } from "../lib/mysql-affected-rows";
import {
  commissionAlreadyPaid,
  commissionRateSnapshotForSeller,
  normalizeReassignSellerCode,
  openBatchAfterRemovingOrder,
  parseBatchOrderIds,
} from "../lib/reassign-order-seller";
import { diffEditedOrderProducts, snapshotProductImage, type OrderEditProductLine } from "../lib/order-activity-format";
import { clampLineDiscount, lineNetAmount } from "../lib/line-discount";
import { isMotoboyShippingType, parseFreeShippingMinSubtotalSetting, pickFreeShippingMinSubtotal, resolveShippingCostWithFreeThreshold, shippingTypeAfterMotoboyToNormal } from "../lib/free-shipping";
import { MOTOBOY_PIX_DELIVERY_ONLY_KEY, deliveryBalanceAfterEdit, isDeliveryBalanceOrder, orderDueOnDelivery, orderSaleValue, parseMotoboyPixDeliveryOnly } from "../lib/motoboy-pix-split";
import { reservationClientIp } from "../lib/client-ip";
import { isCartEligibleForMotoboy, parseMotoboyEligibleProductIds } from "../lib/motoboy-eligible-products";
import { getChannelPixGateway, isChannelPaymentMethodEnabled } from "../lib/checkout-channel-settings";
import { resolveCheckoutSeller } from "../lib/assign-checkout-seller";
import { claimGuestOrdersForCustomer } from "../lib/claim-guest-orders";
import { consumePromoStockForPaidOrder } from "../lib/promo-stock";
import { PageStockPriceChangedError, loadPageStockViews, openPageStockHeldByOrder, releasePageStockReservations, syncPageStockReservationsToLines } from "../lib/page-stock";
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
import { resolveCheckoutInsurance, computeInsuranceSnapshotForPlan, parseInsurancePlan } from "../lib/checkout-insurance";
import { getCheckoutInsuranceConfig } from "../lib/checkout-insurance-settings";
import { creditOrderEditSurplus, resolveCustomerUserIdForOrder } from "../lib/order-edit-surplus";
import { applyStoreCredit } from "../lib/store-credits";
import { lockOrderForWallet, type StoreCreditTx } from "../lib/store-credits";
import {
  extraQuantityForItem,
  extraQuantityVsParent,
  isReshipmentChildOrder,
  parseReshipmentProducts,
  qtyByProductId,
} from "../lib/reshipment-profit";
import {
  appendPaymentProof,
  listPaymentProofs,
  coverageInputFromOrderRow,
  hasEditDifferenceMarker,
  shippingBlockedByOpenDifference,
  OPEN_BALANCE_HOLD_MESSAGE,
  nextSurplusCreditFreeze,
  openEditBalance,
  orderEditLineDiscountSource,
  pendingNetEditSettlement,
  planOrderEditSurplusDisposition,
  planSellerOrderItemEdit,
  planSurplusPayout,
  resolveOrderEditContactWrite,
  resolveOrderEditDiscount,
  classifyLimitedEditLines,
  limitedLineDiscountsForEdit,
  surplusCreditTarget,
  surplusPayoutReturnPatch,
  proofConfirmedPaidAmount,
  manualPaidAuditDetail,
  proofUploadKeepsOpenDifference,
  recomputeLockedOrderEdit,
  limitedEditAddsHiddenProduct,
  pixUniqueCentsAmount,
  reconcileManualPaidAmount,
  roundOrderMoney,
  orderEditWillCreditWallet,
  saveOrderEditWithSurplus,
  shouldFillMissingPaidAmount,
  WalletCreditFailed,
} from "../lib/order-edit-surplus-policy";
import {
  debitStoreCreditForOrder,
  loadStoreCreditBalancesForOrders,
  resolveStoreCreditUserId,
} from "../lib/order-store-credit";
import {
  nextTotalsAfterStoreCreditApply,
  storeCreditOutcomeAfterDebit,
  remainingOrderPayable,
} from "../lib/order-store-credit-policy";

const router: IRouter = Router();

let priorityColumnCache: { checkedAt: number; available: boolean } = { checkedAt: 0, available: false };
const SLA_PRIORITY_BUSINESS_MS = 48 * 60 * 60 * 1000;
const SAO_PAULO_UTC_OFFSET_MS = -3 * 60 * 60 * 1000;
const holidayCacheByYear = new Map<number, Set<string>>();

function toDateKey(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function getEasterSunday(year: number): { month: number; day: number } {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
}

function addDaysFrom(year: number, month: number, day: number, deltaDays: number): { year: number; month: number; day: number } {
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

function getBrazilHolidayKeys(year: number): Set<string> {
  const cached = holidayCacheByYear.get(year);
  if (cached) return cached;

  const holidays = new Set<string>([
    toDateKey(year, 1, 1),
    toDateKey(year, 4, 21),
    toDateKey(year, 5, 1),
    toDateKey(year, 9, 7),
    toDateKey(year, 10, 12),
    toDateKey(year, 11, 2),
    toDateKey(year, 11, 15),
    toDateKey(year, 11, 20),
    toDateKey(year, 12, 25),
  ]);

  const easter = getEasterSunday(year);
  const carnivalMonday = addDaysFrom(year, easter.month, easter.day, -48);
  const carnivalTuesday = addDaysFrom(year, easter.month, easter.day, -47);
  const goodFriday = addDaysFrom(year, easter.month, easter.day, -2);
  const corpusChristi = addDaysFrom(year, easter.month, easter.day, 60);

  holidays.add(toDateKey(carnivalMonday.year, carnivalMonday.month, carnivalMonday.day));
  holidays.add(toDateKey(carnivalTuesday.year, carnivalTuesday.month, carnivalTuesday.day));
  holidays.add(toDateKey(goodFriday.year, goodFriday.month, goodFriday.day));
  holidays.add(toDateKey(year, easter.month, easter.day));
  holidays.add(toDateKey(corpusChristi.year, corpusChristi.month, corpusChristi.day));

  holidayCacheByYear.set(year, holidays);
  return holidays;
}

function getSaoPauloDateParts(utcMs: number): { year: number; month: number; day: number; weekDay: number } {
  const shifted = new Date(utcMs + SAO_PAULO_UTC_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    weekDay: shifted.getUTCDay(),
  };
}

function isBusinessWeekdayInSaoPaulo(utcMs: number): boolean {
  const parts = getSaoPauloDateParts(utcMs);
  if (parts.weekDay < 1 || parts.weekDay > 5) return false;
  const dateKey = toDateKey(parts.year, parts.month, parts.day);
  return !getBrazilHolidayKeys(parts.year).has(dateKey);
}

function nextSaoPauloMidnightUtcMs(utcMs: number): number {
  const shifted = new Date(utcMs + SAO_PAULO_UTC_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  const d = shifted.getUTCDate();
  const nextMidnightShiftedUtc = Date.UTC(y, m, d + 1, 0, 0, 0, 0);
  return nextMidnightShiftedUtc - SAO_PAULO_UTC_OFFSET_MS;
}

function elapsedBusinessMsSince(createdAt: Date | null | undefined, now: Date = new Date()): number {
  if (!createdAt) return 0;
  const start = createdAt.getTime();
  const end = now.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;

  let cursor = start;
  let businessMs = 0;
  while (cursor < end) {
    const segmentEnd = Math.min(end, nextSaoPauloMidnightUtcMs(cursor));
    if (isBusinessWeekdayInSaoPaulo(cursor)) {
      businessMs += Math.max(0, segmentEnd - cursor);
    }
    cursor = segmentEnd;
  }
  return businessMs;
}

function shouldAutoPrioritizeOrder(order: { status?: string | null; enviado?: boolean | null; createdAt?: Date | null }): boolean {
  if (!order.createdAt) return false;
  if (order.enviado) return false;

  const normalizedStatus = String(order.status || "").trim().toLowerCase();
  if (!normalizedStatus || normalizedStatus === "cancelled") return false;
  if (normalizedStatus !== "paid" && normalizedStatus !== "completed") return false;

  return elapsedBusinessMsSince(order.createdAt) >= SLA_PRIORITY_BUSINESS_MS;
}

async function isOrderPriorityColumnAvailable(force = false): Promise<boolean> {
  const now = Date.now();
  if (!force && now - priorityColumnCache.checkedAt < 60_000) {
    return priorityColumnCache.available;
  }

  try {
    const [rows] = await pool.query(
      `
        SELECT 1
        FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'orders'
          AND COLUMN_NAME = 'is_prioridade'
        LIMIT 1
      `,
    );
    const available = Array.isArray(rows) && rows.length > 0;
    priorityColumnCache = { checkedAt: now, available };
    return available;
  } catch {
    priorityColumnCache = { checkedAt: now, available: false };
    return false;
  }
}

async function loadOrderPriorityMap(orderIds: string[]): Promise<Map<string, boolean>> {
  const map = new Map<string, boolean>();
  if (orderIds.length === 0) return map;

  const available = await isOrderPriorityColumnAvailable();
  if (!available) return map;

  try {
    const placeholders = orderIds.map(() => "?").join(",");
    const [rows] = await pool.query(
      `SELECT id, is_prioridade FROM orders WHERE id IN (${placeholders})`,
      orderIds,
    );

    if (Array.isArray(rows)) {
      for (const row of rows as Array<{ id?: string; is_prioridade?: number | boolean | null }>) {
        const id = String(row?.id || "").trim();
        if (!id) continue;
        map.set(id, !!row?.is_prioridade);
      }
    }
  } catch (err) {
    const message = String((err as { message?: string })?.message || "").toLowerCase();
    if (message.includes("unknown column") || message.includes("is_prioridade")) {
      priorityColumnCache = { checkedAt: Date.now(), available: false };
      return map;
    }
    throw err;
  }

  return map;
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

type OrderProductInput = {
  id: string;
  name?: string;
  quantity: number;
  price: number;
  isBump?: boolean;
  flashOffer?: boolean;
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

type TrackingParseResult = {
  rawText: string;
  trackingCode: string | null;
  detectedName: string | null;
  detectedAddress: string | null;
  detectedCep: string | null;
};

type TrackingVisionResult = TrackingParseResult & {
  confidence: number | null;
  source: "ocr" | "openai" | "manual";
};

type TrackingMatchCandidateInput = {
  id: string;
  clientName?: string | null;
  clientPhone?: string | null;
  clientDocument?: string | null;
  addressCep?: string | null;
  addressStreet?: string | null;
  addressNumber?: string | null;
  addressComplement?: string | null;
  addressNeighborhood?: string | null;
  addressCity?: string | null;
  addressState?: string | null;
  status?: string | null;
  enviado?: boolean;
};

function extractTrackingCode(text: string): string | null {
  const upper = String(text || "").toUpperCase();
  if (!upper) return null;

  const patterns = [
    /\b([A-Z]{2}\d{9}[A-Z]{2})\b/g,
    /\b(BR[0-9A-Z]{8,24})\b/g,
    /(?:RASTREIO|TRACK(?:ING)?|OBJETO|CODIGO)\s*[:#-]?\s*([A-Z0-9-]{8,30})/g,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(upper);
    if (match?.[1]) {
      return match[1].replace(/\s+/g, "").trim() || null;
    }
  }

  const candidates = upper.match(/\b[A-Z0-9]{10,25}\b/g) || [];
  const mixed = candidates.find((value) => /[A-Z]/.test(value) && /\d/.test(value));
  return mixed || null;
}

function extractNameAndAddress(text: string): { detectedName: string | null; detectedAddress: string | null; detectedCep: string | null } {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const full = lines.join("\n");
  const cepMatch = full.match(/\b(\d{5})[-\s]?(\d{3})\b/);
  const detectedCep = cepMatch ? `${cepMatch[1]}-${cepMatch[2]}` : null;

  let detectedName: string | null = null;
  const nameLabelIdx = lines.findIndex((line) => /DESTINATARIO|RECEBEDOR|NOME/i.test(line));
  if (nameLabelIdx >= 0 && lines[nameLabelIdx + 1]) {
    detectedName = lines[nameLabelIdx + 1] || null;
  }
  if (!detectedName) {
    detectedName =
      lines.find((line) => {
        const plain = line.replace(/[^A-Za-zÀ-ÿ\s]/g, " ").trim();
        const words = plain.split(/\s+/).filter(Boolean);
        return words.length >= 2 && plain.length >= 8 && plain.length <= 80;
      }) || null;
  }

  const addressLine = lines.find((line) => /\b(RUA|AV\.?|AVENIDA|TRAVESSA|ALAMEDA|LOGRADOURO|N[ÚU]MERO|BAIRRO|CEP)\b/i.test(line));
  const detectedAddress = addressLine || (detectedCep ? lines.find((line) => line.includes(detectedCep.replace("-", "")) || line.includes(detectedCep)) || null : null);

  return {
    detectedName: detectedName ? detectedName.slice(0, 255) : null,
    detectedAddress: detectedAddress ? detectedAddress.slice(0, 500) : null,
    detectedCep,
  };
}

function parseTrackingText(rawText: string): TrackingParseResult {
  const limitedText = String(rawText || "").slice(0, 20000);
  const trackingCode = extractTrackingCode(limitedText);
  const { detectedName, detectedAddress, detectedCep } = extractNameAndAddress(limitedText);
  return { rawText: limitedText, trackingCode, detectedName, detectedAddress, detectedCep };
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const raw = String(text || "").trim();
  if (!raw) return null;

  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
}

function normalizeConfidence(value: unknown): number | null {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  if (num < 0) return 0;
  if (num > 1) return 1;
  return num;
}

function parseVisionTrackingPayload(rawText: string): TrackingVisionResult {
  const fallback: TrackingVisionResult = {
    rawText: String(rawText || "").slice(0, 20000),
    trackingCode: null,
    detectedName: null,
    detectedAddress: null,
    detectedCep: null,
    confidence: null,
    source: "manual",
  };

  const obj = extractJsonObject(rawText);
  if (!obj) return fallback;

  const trackingCode = normalizeTrackingCode(obj.trackingCode ?? obj.tracking ?? obj.codigoRastreio ?? obj.codigo ?? "");
  const detectedName = String(obj.detectedName ?? obj.name ?? obj.destinatario ?? obj.nome ?? "").trim() || null;
  const detectedAddress = String(obj.detectedAddress ?? obj.address ?? obj.endereco ?? obj.addressLine ?? "").trim() || null;
  const detectedCep = String(obj.detectedCep ?? obj.cep ?? "").trim() || null;
  const confidence = normalizeConfidence(obj.confidence ?? obj.score ?? obj.trust);

  return {
    rawText: fallback.rawText,
    trackingCode: trackingCode || null,
    detectedName: detectedName ? detectedName.slice(0, 255) : null,
    detectedAddress: detectedAddress ? detectedAddress.slice(0, 500) : null,
    detectedCep: detectedCep ? detectedCep.slice(0, 32) : null,
    confidence,
    source: "openai",
  };
}

function normalizeForMatching(value: unknown): string {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function buildCandidateAddress(candidate: TrackingMatchCandidateInput): string {
  const cityState = [candidate.addressCity || "", candidate.addressState || ""].filter(Boolean).join("/");
  return [
    candidate.addressStreet,
    candidate.addressNumber,
    candidate.addressComplement,
    candidate.addressNeighborhood,
    cityState,
    candidate.addressCep ? `CEP ${candidate.addressCep}` : "",
  ].filter(Boolean).join(", ");
}

function scoreTrackingCandidateMatch(parsed: TrackingVisionResult, candidate: TrackingMatchCandidateInput): number {
  let score = 0;
  const parsedName = normalizeForMatching(parsed.detectedName);
  const parsedAddress = normalizeForMatching(parsed.detectedAddress);
  const parsedCep = normalizeTrackingCode(parsed.detectedCep || "").replace(/\D/g, "");

  const candidateName = normalizeForMatching(candidate.clientName);
  const candidateAddress = normalizeForMatching(buildCandidateAddress(candidate));
  const candidateCep = normalizeTrackingCode(candidate.addressCep || "").replace(/\D/g, "");

  if (parsedCep && candidateCep) {
    if (parsedCep === candidateCep) score += 200;
    else if (parsedCep.slice(0, 5) === candidateCep.slice(0, 5)) score += 80;
    else if (parsedCep.slice(0, 3) === candidateCep.slice(0, 3)) score += 30;
  }

  if (parsedName && candidateName) {
    const parsedTokens = parsedName.split(" ").filter(Boolean);
    if (parsedTokens.length > 0) {
      const exactMatch = parsedTokens.some((token) => token.length >= 3 && candidateName.includes(token));
      if (exactMatch) score += 120;

      const partialTokens = parsedTokens.filter((token) => token.length >= 2 && candidateName.includes(token));
      score += Math.min(60, partialTokens.length * 15);
    }
  }

  if (parsedAddress && candidateAddress) {
    const parsedTokens = parsedAddress.split(" ").filter(Boolean);
    const hitCount = parsedTokens.filter((token) => token.length >= 3 && candidateAddress.includes(token)).length;
    score += Math.min(45, hitCount * 9);
  }

  if (candidate.enviado) score -= 200;
  if (String(candidate.status || "").toLowerCase() === "cancelled") score -= 300;

  return score;
}

function rankTrackingCandidates(parsed: TrackingVisionResult, candidates: TrackingMatchCandidateInput[]): TrackingMatchCandidateInput[] {
  const scored = candidates.map((candidate) => {
    const score = scoreTrackingCandidateMatch(parsed, candidate);
    return { candidate, score };
  });

  return scored.sort((a, b) => b.score - a.score).map((row) => row.candidate);
}

async function runOpenAIMatchTrackingOrderOnImageDataUrl(params: {
  imageData: string;
  parsed: TrackingVisionResult;
  candidates: TrackingMatchCandidateInput[];
}): Promise<{ matchedOrderId: string | null; confidence: number | null; reason: string | null } | null> {
  const apiKey = String(process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) return null;

  const model = String(process.env.OPENAI_VISION_MODEL || "gpt-4o-mini").trim() || "gpt-4o-mini";
  const rankedCandidates = rankTrackingCandidates(params.parsed, params.candidates).slice(0, 20);
  if (rankedCandidates.length === 0) return null;

  const candidateList = rankedCandidates.map((candidate, index) => {
    return [
      `${index + 1}. id=${candidate.id}`,
      `nome=${candidate.clientName || "-"}`,
      `endereco=${buildCandidateAddress(candidate) || "-"}`,
      `cep=${candidate.addressCep || "-"}`,
      `telefone=${candidate.clientPhone || "-"}`,
      `documento=${candidate.clientDocument || "-"}`,
      `status=${candidate.status || "-"}`,
      `enviado=${candidate.enviado ? "sim" : "nao"}`,
    ].join(" | ");
  }).join("\n");

  const prompt = [
    "A imagem mostra uma etiqueta de envio. Compare a etiqueta com a lista de pedidos em aberto e escolha o pedido mais provável.",
    "Retorne SOMENTE JSON válido neste formato:",
    '{"matchedOrderId":"string|null","confidence":0.0,"reason":"string|null"}',
    "Use apenas os pedidos listados abaixo. Se nenhum parecer compatível, retorne matchedOrderId null.",
    `Dados extraídos da etiqueta: ${JSON.stringify({
      trackingCode: params.parsed.trackingCode,
      detectedName: params.parsed.detectedName,
      detectedAddress: params.parsed.detectedAddress,
      detectedCep: params.parsed.detectedCep,
      confidence: params.parsed.confidence,
      source: params.parsed.source,
    })}`,
    "Pedidos candidatos:",
    candidateList,
  ].join(" ");

  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: "Você é um assistente que compara etiquetas de envio com pedidos em aberto e escolhe o pedido correto com base em nome, endereço, CEP e rastreio.",
          },
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: params.imageData, detail: "high" } },
            ],
          },
        ],
      }),
    });

    if (!response.ok) return null;

    const payload = await response.json().catch(() => ({})) as { choices?: Array<{ message?: { content?: string | null } }> };
    const content = String(payload?.choices?.[0]?.message?.content || "").trim();
    if (!content) return null;

    const obj = extractJsonObject(content);
    if (!obj) return null;

    const matchedOrderId = String(obj.matchedOrderId ?? obj.orderId ?? obj.id ?? "").trim() || null;
    const allowedIds = new Set(rankedCandidates.map((candidate) => candidate.id));
    const confidence = normalizeConfidence(obj.confidence ?? obj.score);
    const reason = String(obj.reason ?? obj.explanation ?? "").trim() || null;

    return {
      matchedOrderId: matchedOrderId && allowedIds.has(matchedOrderId) ? matchedOrderId : null,
      confidence,
      reason,
    };
  } catch {
    return null;
  }
}

function normalizeTrackingCode(raw: unknown): string {
  return String(raw || "")
    .toUpperCase()
    .replace(/\s+/g, "")
    .trim();
}

function isTrackingCodeValid(value: string): boolean {
  if (!value) return false;
  if (/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(value)) return true;
  if (/^BR[0-9A-Z]{8,24}$/.test(value)) return true;
  if (/^[A-Z0-9-]{8,30}$/.test(value) && /\d/.test(value)) return true;
  return false;
}

async function runOcrOnImageDataUrl(imageData: string): Promise<string> {
  const apiKey = String(process.env.OCR_SPACE_API_KEY || "").trim();
  if (!apiKey) return "";

  try {
    const response = await fetch("https://api.ocr.space/parse/image", {
      method: "POST",
      headers: {
        apikey: apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        base64Image: imageData,
        language: "por",
        detectOrientation: true,
        scale: true,
        isOverlayRequired: false,
      }),
    });

    if (!response.ok) return "";

    const payload = (await response.json().catch(() => ({}))) as {
      ParsedResults?: Array<{ ParsedText?: string | null }>;
      IsErroredOnProcessing?: boolean;
    };

    if (payload.IsErroredOnProcessing) return "";

    return (payload.ParsedResults || [])
      .map((entry) => String(entry?.ParsedText || ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  } catch {
    return "";
  }
}

async function runOpenAIVisionOnImageDataUrl(imageData: string): Promise<TrackingVisionResult | null> {
  const apiKey = String(process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) return null;

  const model = String(process.env.OPENAI_VISION_MODEL || "gpt-4o-mini").trim() || "gpt-4o-mini";

  const prompt = [
    "Analise a etiqueta de envio na imagem.",
    "Extraia apenas dados que estiverem visíveis com alta confiança.",
    "Retorne SOMENTE JSON válido, sem texto adicional, no formato:",
    '{"trackingCode":"string|null","detectedName":"string|null","detectedAddress":"string|null","detectedCep":"string|null","confidence":0.0}',
    "O trackingCode normalmente fica abaixo do código de barras/QR e pode começar com BR.",
    "Se não tiver certeza, use null.",
  ].join(" ");

  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: "Você é um extrator de dados de etiquetas de envio. Responda apenas em JSON válido.",
          },
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: imageData, detail: "high" } },
            ],
          },
        ],
      }),
    });

    if (!response.ok) return null;

    const payload = await response.json().catch(() => ({})) as {
      choices?: Array<{ message?: { content?: string | null } }>;
    };

    const content = String(payload?.choices?.[0]?.message?.content || "").trim();
    if (!content) return null;

    const parsed = parseVisionTrackingPayload(content);
    const normalizedTracking = parsed.trackingCode ? normalizeTrackingCode(parsed.trackingCode) : "";
    return {
      ...parsed,
      trackingCode: isTrackingCodeValid(normalizedTracking) ? normalizedTracking : null,
      source: "openai",
    };
  } catch {
    return null;
  }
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

function buildGuestAccessToken(): string {
  return crypto.randomBytes(24).toString("hex");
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

function normalizeIp(raw?: string | null): string {
  const normalized = String(raw || "")
    .trim()
    .replace(/^::ffff:/, "")
    .replace(/^\[|\]$/g, "");

  const lowered = normalized.toLowerCase();
  if (!normalized || lowered === "ip_nao_encontrado" || lowered === "unknown") {
    return "";
  }

  return normalized;
}

function ensureSellerScopeOnOrderQuery(
  req: Request,
  res: Response,
): { hasGlobalAccess: boolean; sellerCode: string | null } | null {
  const scope = getAdminScope(req);
  if (!scope) {
    res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
    return null;
  }
  if (!scope.hasGlobalAccess && !scope.sellerCode) {
    res.status(403).json({ error: "FORBIDDEN", message: "Usuário sem seller vinculado." });
    return null;
  }
  return { hasGlobalAccess: scope.hasGlobalAccess, sellerCode: scope.sellerCode };
}

function buildAdminOrderWhere(orderId: string, scope: { hasGlobalAccess: boolean; sellerCode: string | null }) {
  if (scope.hasGlobalAccess) return eq(ordersTable.id, orderId);
  return and(eq(ordersTable.id, orderId), eq(ordersTable.sellerCode, scope.sellerCode!));
}

function buildOpenTrackingCandidatesWhere(scope: { hasGlobalAccess: boolean; sellerCode: string | null }) {
  if (scope.hasGlobalAccess) {
    return and(
      inArray(ordersTable.status, ["paid", "completed"]),
      eq(ordersTable.enviado, false),
    );
  }
  return and(
    eq(ordersTable.sellerCode, scope.sellerCode!),
    inArray(ordersTable.status, ["paid", "completed"]),
    eq(ordersTable.enviado, false),
  );
}

async function fetchOpenTrackingCandidates(scope: { hasGlobalAccess: boolean; sellerCode: string | null }): Promise<TrackingMatchCandidateInput[]> {
  const dbCandidates = await db
    .select({
      id: ordersTable.id,
      clientName: ordersTable.clientName,
      clientPhone: ordersTable.clientPhone,
      clientDocument: ordersTable.clientDocument,
      addressCep: ordersTable.addressCep,
      addressStreet: ordersTable.addressStreet,
      addressNumber: ordersTable.addressNumber,
      addressComplement: ordersTable.addressComplement,
      addressNeighborhood: ordersTable.addressNeighborhood,
      addressCity: ordersTable.addressCity,
      addressState: ordersTable.addressState,
      status: ordersTable.status,
      enviado: ordersTable.enviado,
    })
    .from(ordersTable)
    .where(buildOpenTrackingCandidatesWhere(scope))
    .orderBy(desc(ordersTable.createdAt))
    .limit(2000);

  return dbCandidates
    .map((row) => ({
      id: row.id,
      clientName: row.clientName,
      clientPhone: row.clientPhone,
      clientDocument: row.clientDocument,
      addressCep: row.addressCep,
      addressStreet: row.addressStreet,
      addressNumber: row.addressNumber,
      addressComplement: row.addressComplement,
      addressNeighborhood: row.addressNeighborhood,
      addressCity: row.addressCity,
      addressState: row.addressState,
      status: row.status,
      enviado: !!row.enviado,
    }))
    .filter((candidate) => candidate && typeof candidate.id === "string")
    .filter((candidate) => candidate.enviado !== true)
    .filter((candidate) => String(candidate.status || "").toLowerCase() !== "cancelled");
}

function pickDeterministicTrackingMatch(
  parsed: TrackingVisionResult,
  candidates: TrackingMatchCandidateInput[],
): { matchedOrderId: string | null; confidence: number | null; reason: string | null } | null {
  if (!candidates.length) return null;

  const ranked = rankTrackingCandidates(parsed, candidates).slice(0, 2);
  const best = ranked[0];
  if (!best) return null;

  const bestScore = scoreTrackingCandidateMatch(parsed, best);
  const secondBestScore = ranked[1] ? scoreTrackingCandidateMatch(parsed, ranked[1]) : null;

  const parsedName = normalizeForMatching(parsed.detectedName);
  const parsedAddress = normalizeForMatching(parsed.detectedAddress);
  const parsedCep = normalizeTrackingCode(parsed.detectedCep || "").replace(/\D/g, "");
  const bestName = normalizeForMatching(best.clientName);
  const bestAddress = normalizeForMatching(buildCandidateAddress(best));
  const bestCep = normalizeTrackingCode(best.addressCep || "").replace(/\D/g, "");

  const exactCepMatch = parsedCep && bestCep && parsedCep === bestCep;
  const strongNameMatch = parsedName && bestName && parsedName.split(" ").some((token) => token.length >= 3 && bestName.includes(token));
  const strongAddressMatch = parsedAddress && bestAddress && parsedAddress.split(" ").some((token) => token.length >= 4 && bestAddress.includes(token));
  const clearGap = secondBestScore == null || bestScore >= secondBestScore + 50;

  if (bestScore >= 200 && clearGap) {
    return {
      matchedOrderId: best.id,
      confidence: Math.min(0.99, bestScore / 250),
      reason: exactCepMatch
        ? "Match determinístico por CEP"
        : strongNameMatch
          ? "Match determinístico por nome do destinatário"
          : strongAddressMatch
            ? "Match determinístico por endereço"
            : "Match determinístico por heurística",
    };
  }

  return null;
}

async function attachLegacyGuestOrdersToCustomer(userId: string, email: string): Promise<void> {
  if (!userId) return;
  try {
    const [user] = await db
      .select({ document: customerUsersTable.document })
      .from(customerUsersTable)
      .where(eq(customerUsersTable.id, userId))
      .limit(1);
    await claimGuestOrdersForCustomer({
      userId,
      email,
      document: user?.document,
    });
  } catch (err) {
    console.warn("[orders] claim guest orders failed", userId, err);
  }
}

// ---------------------------------------------------------------------------
// CSV field escaper — wraps in quotes, escapes internal quotes, strips newlines
// ---------------------------------------------------------------------------
function csvField(value: unknown): string {
  const str = String(value ?? "")
    .replace(/\r?\n/g, " ")   // no newlines inside a field
    .replace(/\r/g, " ");
  // Always wrap in quotes and double any internal quotes
  return `"${str.replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------------------
// POST /api/orders  — create a new order
// ---------------------------------------------------------------------------
router.post("/orders", async (req, res) => {
  try {
    const purchaseIp = getPurchaseIp(req) || "IP_NAO_ENCONTRADO";
    const customerSession = getCustomerSession(req);
    const guestAccessToken = customerSession ? null : buildGuestAccessToken();

    const {
      client, address, products, shippingType, includeInsurance,
      shippingCost,
      paymentMethod, cardInstallments, sellerCode,
    } = req.body;

    const normalizedAffiliateCode = normalizeAffiliateCode(req.body?.affiliateCode);
    const affiliate = normalizedAffiliateCode
      ? await resolveAffiliateByCode(normalizedAffiliateCode)
      : null;
    const affiliateUserId = affiliate?.userId && affiliate.userId !== customerSession?.userId
      ? affiliate.userId
      : null;

    if (!client || !products || !shippingType) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Campos obrigatórios ausentes." });
      return;
    }

    const id     = crypto.randomBytes(8).toString("hex");
    const method = paymentMethod || "pix";

    if (method === "pix") {
      const pixEnabled = await isChannelPaymentMethodEnabled("store", "pix");
      if (!pixEnabled) {
        res.status(403).json({
          error: "PAYMENT_METHOD_DISABLED",
          message: "Pagamento via PIX está temporariamente indisponível.",
        });
        return;
      }
    }

    if (method === "card_simulation") {
      const cardEnabled = await isChannelPaymentMethodEnabled("store", "card");
      if (!cardEnabled) {
        res.status(403).json({
          error: "PAYMENT_METHOD_DISABLED",
          message: "Pagamento via cartão está temporariamente indisponível.",
        });
        return;
      }
    }

    if (method === "whatsapp_pix") {
      const whatsappEnabled = await isChannelPaymentMethodEnabled("store", "whatsapp");
      if (!whatsappEnabled) {
        res.status(403).json({
          error: "PAYMENT_METHOD_DISABLED",
          message: "Pagamento via WhatsApp está temporariamente indisponível.",
        });
        return;
      }
    }

    const productItems = Array.isArray(products) ? (products as OrderProductInput[]) : [];
    if (productItems.length === 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Carrinho vazio." });
      return;
    }
    const productIds = Array.from(new Set(productItems.map((p: { id?: string }) => String(p?.id || "")).filter(Boolean)));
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
    const rawCouponEarly = req.body?.couponCode ? String(req.body.couponCode).trim() : "";
    let flashPlan: FlashLinePlan | null = null;
    if (flashReservationId && method !== "card_simulation") {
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
    }
    if (flashReservationId && rawCouponEarly) {
      res.status(400).json({
        error: "FLASH_COUPON",
        message: "Cupom não combina com a oferta relâmpago.",
      });
      return;
    }

    let pageStockViews: Awaited<ReturnType<typeof loadPageStockViews>> | null = null;
    const flaggedIds = [...productRows.values()].filter((row) => row.showPageStock).map((row) => row.id);
    if (flaggedIds.length > 0) {
      try {
        pageStockViews = await loadPageStockViews(flaggedIds);
      } catch (err) {
        console.error("[orders] leitura do estoque da página", err);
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
    const anyLineMarkedFlash = productItems.some((item) => item.flashOffer === true && item.isBump !== true);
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
          chargeListPrice: method === "card_simulation",
          usedBumpIds,
          flash: flashPlan
            ? {
                planProductId: flashPlan.productId,
                unitPrice: flashPlan.unitPrice,
                lineMarkedFlash: item.flashOffer === true,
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
      const cartIds = orderProducts.map((p: { id: string }) => p.id);
      if (!isCartEligibleForMotoboy(cartIds, eligibleIds)) {
        res.status(400).json({
          error: "MOTOBOY_NOT_ELIGIBLE",
          message: "Um ou mais produtos do carrinho não podem ser entregues por Motoboy. Escolha o frete padrão da loja.",
        });
        return;
      }
    }

    const computedSubtotal = orderProducts.reduce((acc: number, p: { quantity?: number; price?: number }) => {
      const qty = Number(p.quantity) || 0;
      const price = Number(p.price) || 0;
      return acc + qty * price;
    }, 0);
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
      insurancePlan: req.body?.insurancePlan,
      subtotal: computedSubtotal,
      items: orderProducts.map((p: { id: string; quantity?: number; price?: number }) => ({
        id: p.id,
        quantity: Number(p.quantity) || 0,
        price: Number(p.price) || 0,
      })),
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
    const rawCouponCode = req.body.couponCode ? String(req.body.couponCode).trim().toUpperCase() : "";
    if (rawCouponCode) {
      const [coupon] = await db.select().from(couponsTable).where(eq(couponsTable.code, rawCouponCode));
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
      normalizedCouponCode = rawCouponCode;
      computedDiscountAmount = evaluation.discountAmount;
    }

    const computedTotal = Math.max(0, computedBaseTotal - computedDiscountAmount);
    if (!computedTotal || computedTotal <= 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Valor inválido. Deve ser maior que zero." });
      return;
    }

    const assignedSeller = await resolveCheckoutSeller(sellerCode);
    const resolvedSellerCode = assignedSeller.sellerCode;
    const sellerCommissionRateSnapshot = assignedSeller.commissionRateSnapshot;

    try {
      await insertOrderConsumingFlash({
      id,
      userId: customerSession?.userId ?? null,
      guestAccessToken,
      affiliateUserId,
      affiliateCode: affiliateUserId ? normalizedAffiliateCode : null,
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
      products: orderProducts,
      shippingType,
      includeInsurance:  resolvedIncludeInsurance,
      insurancePlan:     resolvedInsurancePlan === "none" ? null : resolvedInsurancePlan,
      subtotal:          String(computedSubtotal),
      shippingCost:      String(computedShippingCost),
      insuranceAmount:   String(computedInsuranceAmount),
      insuranceKeepAmount: String(insuranceSnapshot.keepAmount),
      insuranceCashbackAmount: String(insuranceSnapshot.cashbackAmount),
      insuranceClaimStatus: "none",
      insuranceReshipCount: 0,
      insuranceCashbackGranted: false,
      total:             String(computedTotal),
      status:            method === "card_simulation" ? "awaiting_payment" : "pending",
      paymentMethod:     method,
      cardInstallments:  cardInstallments ? Number(cardInstallments) : null,
      sellerCode:        resolvedSellerCode,
      sellerCommissionRateSnapshot: String(sellerCommissionRateSnapshot),
      couponCode:        normalizedCouponCode,
      discountAmount:    computedDiscountAmount > 0 ? String(computedDiscountAmount) : null,
    }, method === "card_simulation" ? null : flashPlan?.reservationId ?? null, { lines: pageStockLines, clientIp: reservationClientIp({ get: (name) => req.get(name), secret: process.env.STOREFRONT_PROXY_SECRET }) });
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

    // Geo lookup — fire and forget, não bloqueia a resposta
    lookupIpGeo(purchaseIp).then((geo) => {
      if (!geo) return;
      db.update(ordersTable)
        .set({ ipCity: geo.city, ipRegion: geo.region, ipIsp: geo.isp, ipIsProxy: geo.isProxy })
        .where(eq(ordersTable.id, id))
        .catch(() => {});
    }).catch(() => {});

    if (affiliateUserId) {
      await registerAffiliateLead({
        affiliateUserId,
        referredUserId: customerSession?.userId ?? null,
        referredEmail: client?.email ?? null,
      });
    }

    broadcastNotification({
      type: "new_order",
      data: {
        id,
        clientName: client.name,
        total: computedTotal,
        paymentMethod: method,
        sellerCode: resolvedSellerCode,
        createdAt: new Date().toISOString(),
      },
    });
    void sendOutboundWebhook("new_order", {
      id,
      clientName: client.name,
      total: computedTotal,
      paymentMethod: method,
      sellerCode: resolvedSellerCode,
      createdAt: new Date().toISOString(),
    });
    queueReportanaOrderSync(id);
    queueReportanaDraftComplete(req.body?.draftId, id);
    void recordOrderActivity({
      orderId: id,
      type: "created",
      label: "Pedido criado",
      actorType: "customer",
      actorName: String(client.name || "").trim() || null,
      detail: method ? `Pagamento: ${method}` : null,
    });

    const [createdOrderRow] = await db
      .select({ orderNumber: ordersTable.orderNumber })
      .from(ordersTable)
      .where(eq(ordersTable.id, id))
      .limit(1);
    const orderNumber = createdOrderRow?.orderNumber ?? null;

    res.status(201).json({
      orderNumber,
      id, client, address: address || null, products: orderProducts, shippingType,
      includeInsurance: resolvedIncludeInsurance,
      subtotal: computedSubtotal,
      shippingCost: computedShippingCost,
      insuranceAmount: computedInsuranceAmount,
      total: computedTotal,
      status:        method === "card_simulation" ? "awaiting_payment" : "pending",
      paymentMethod: method,
      sellerCode:    resolvedSellerCode,
      sellerWhatsapp: assignedSeller.whatsapp,
      sellerName: assignedSeller.name,
      affiliateCode: affiliateUserId ? normalizedAffiliateCode : null,
      guestAccessToken,
      isGuestOrder: !customerSession,
      createdAt:     new Date().toISOString(),
    });
  } catch (err) {
    console.error("Create order error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao criar pedido. Tente novamente." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/me/orders  (protected customer route)
// ---------------------------------------------------------------------------
router.get("/me/orders", requireCustomerAuth, async (req, res) => {
  try {
    const customerSession = getCustomerSession(req);
    if (!customerSession) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }

    await attachLegacyGuestOrdersToCustomer(customerSession.userId, customerSession.email);

    const orders = await db
      .select()
      .from(ordersTable)
      .where(eq(ordersTable.userId, customerSession.userId))
      .orderBy(desc(ordersTable.createdAt));

    const visible = orders.filter((row) => {
      if (!String(row.parentOrderId || "").trim()) return true;
      return !isCancelledCustomerOrderStatus(row.status);
    });

    const withPackages = await presentCustomerOrders(visible);
    res.json({ orders: withPackages });
  } catch (err) {
    console.error("Customer orders error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao buscar pedidos." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/me/orders/:id  (protected customer route)
// ---------------------------------------------------------------------------
router.get("/me/orders/:id", requireCustomerAuth, async (req, res) => {
  try {
    const customerSession = getCustomerSession(req);
    if (!customerSession) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }

    await attachLegacyGuestOrdersToCustomer(customerSession.userId, customerSession.email);

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    let orderId = id;
    if (Array.isArray(orderId)) orderId = orderId[0];
    const rows = await db
      .select()
      .from(ordersTable)
      .where(and(eq(ordersTable.id, orderId), eq(ordersTable.userId, customerSession.userId)))
      .limit(1);

    if (!rows[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const [withPackages] = await presentCustomerOrders(rows);
    res.json({ order: withPackages });
  } catch (err) {
    console.error("Customer order detail error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao buscar pedido." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/orders/guest/:id?token=...  (public guest route)
// ---------------------------------------------------------------------------
router.get("/orders/guest/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const token = String((req.query as Record<string, string>).token || "").trim();

    if (!token) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Token de acesso é obrigatório." });
      return;
    }

    const rows = await db
      .select()
      .from(ordersTable)
      .where(and(eq(ordersTable.id, id), eq(ordersTable.guestAccessToken, token)))
      .limit(1);

    if (!rows[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const [withPackages] = await presentCustomerOrders(rows);
    res.json({ order: withPackages });
  } catch (err) {
    console.error("Guest order access error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao buscar pedido." });
  }
});

const PINNED_SHIPPING_ID_CHUNK = 400;
const CLOSED_RESHIPMENT_FOR_PIN = new Set(["reenvio_enviado", "reenvio_resolvido_sem_entrada", "reenvio_cancelado"]);

async function loadReshipmentStatusByOrderIds(orderIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (orderIds.length === 0) return map;
  for (let i = 0; i < orderIds.length; i += PINNED_SHIPPING_ID_CHUNK) {
    const rows = await db
      .select({ orderId: reshipmentsTable.orderId, status: reshipmentsTable.status })
      .from(reshipmentsTable)
      .where(inArray(reshipmentsTable.orderId, orderIds.slice(i, i + PINNED_SHIPPING_ID_CHUNK)));
    for (const row of rows) {
      const prev = map.get(row.orderId);
      if (!prev || CLOSED_RESHIPMENT_FOR_PIN.has(prev)) map.set(row.orderId, row.status);
    }
  }
  return map;
}

async function loadShipmentsForPin(orderIds: string[]) {
  const map = new Map<string, OrderShipment[]>();
  for (let i = 0; i < orderIds.length; i += PINNED_SHIPPING_ID_CHUNK) {
    const part = await listOrderShipmentsByOrderIds(orderIds.slice(i, i + PINNED_SHIPPING_ID_CHUNK));
    for (const [id, rows] of part) map.set(id, rows);
  }
  return map;
}

/** Pedidos que ainda faltam enviar, ignorando createdAt. Outros filtros (status, vendedor) continuam. */
async function loadPinnedUnshippedOrders(
  nonDateConditions: SQL[],
  dateConditions: SQL[],
  alreadyIncludedIds: Set<string>,
) {
  const dateWindow = dateConditions.length > 0 ? and(...dateConditions) : undefined;
  const scopeParts: SQL[] = [
    sql`lower(${ordersTable.status}) not in ('cancelled', 'cancelado', 'canceled')`,
    inArray(ordersTable.status, ["paid", "completed"]),
  ];
  scopeParts.push(...nonDateConditions);
  if (dateWindow) scopeParts.push(not(dateWindow));
  const scope = and(...scopeParts);
  if (!scope) return [];

  const directRows = await db
    .select()
    .from(ordersTable)
    .where(and(scope, eq(ordersTable.enviado, false)))
    .orderBy(desc(ordersTable.createdAt));

  const directIds = directRows.map((row) => row.id).filter((id) => !alreadyIncludedIds.has(id));
  const shipmentMap = await loadShipmentsForPin(directIds);
  const reshipmentStatus = await loadReshipmentStatusByOrderIds(directIds);

  const pinned = directRows.filter((row) => {
    if (alreadyIncludedIds.has(row.id)) return false;
    const packages = shipmentMap.get(row.id) || [];
    return isOpenShippingListOrder({
      ...coverageInputFromOrderRow(row),
      enviado: row.enviado,
      envioecomStatus: row.envioecomStatus,
      envioecomLabelUrl: row.envioecomLabelUrl,
      superfreteStatus: row.superfreteStatus,
      reshipmentStatus: reshipmentStatus.get(row.id) || null,
      packages: packages.length > 0 ? packages : undefined,
    });
  });

  const seen = new Set([...alreadyIncludedIds, ...directRows.map((row) => row.id)]);
  const openPackageRows = await db
    .select({ orderId: orderShipmentsTable.orderId })
    .from(orderShipmentsTable)
    .where(and(
      eq(orderShipmentsTable.enviado, false),
      sql`trim(coalesce(${orderShipmentsTable.envioecomLabelUrl}, '')) = ''`,
    ));
  const splitCandidateIds = Array.from(new Set(openPackageRows.map((row) => row.orderId))).filter((id) => !seen.has(id));
  if (splitCandidateIds.length === 0) return pinned;

  const splitOrders: typeof directRows = [];
  for (let i = 0; i < splitCandidateIds.length; i += PINNED_SHIPPING_ID_CHUNK) {
    const slice = splitCandidateIds.slice(i, i + PINNED_SHIPPING_ID_CHUNK);
    const rows = await db
      .select()
      .from(ordersTable)
      .where(and(scope, eq(ordersTable.enviado, true), inArray(ordersTable.id, slice)));
    splitOrders.push(...rows);
  }

  const splitIds = splitOrders.map((row) => row.id);
  const splitShipments = await loadShipmentsForPin(splitIds);
  const splitReshipment = await loadReshipmentStatusByOrderIds(splitIds);
  const splitPinned = splitOrders.filter((row) => {
    const packages = splitShipments.get(row.id) || [];
    if (packages.length < 2) return false;
    return isOpenShippingListOrder({
      ...coverageInputFromOrderRow(row),
      enviado: row.enviado,
      envioecomStatus: row.envioecomStatus,
      envioecomLabelUrl: row.envioecomLabelUrl,
      superfreteStatus: row.superfreteStatus,
      reshipmentStatus: splitReshipment.get(row.id) || null,
      packages,
    });
  });

  return [...pinned, ...splitPinned];
}

// ---------------------------------------------------------------------------
// GET /api/admin/orders  (protected)
// ---------------------------------------------------------------------------
router.get("/admin/orders", requireAdminAuth, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    const { dateFrom, dateTo, status, paymentMethod, sellerCode, whatsappGroup, pinReshipments } = req.query as Record<string, string>;
    const shouldPinReshipments = pinReshipments !== "0";

    // São Paulo = UTC-3: midnight SP = 03:00 UTC; end-of-day SP 23:59:59 = next day 02:59:59 UTC
    const SP_OFFSET_MS = 3 * 60 * 60 * 1000;
    const dateConditions = [];
    const nonDateConditions = [];
    if (dateFrom) {
      const from = new Date(dateFrom + "T00:00:00.000Z");
      from.setTime(from.getTime() + SP_OFFSET_MS);
      dateConditions.push(gte(ordersTable.createdAt, from));
    }
    if (dateTo) {
      const to = new Date(dateTo + "T23:59:59.999Z");
      to.setTime(to.getTime() + SP_OFFSET_MS);
      dateConditions.push(lte(ordersTable.createdAt, to));
    }
    if (status && status !== "all") {
      if (status === "paid") nonDateConditions.push(inArray(ordersTable.status, ["paid", "completed"]));
      else nonDateConditions.push(eq(ordersTable.status, status));
    }
    if (paymentMethod && paymentMethod !== "all") nonDateConditions.push(eq(ordersTable.paymentMethod, paymentMethod));
    if (whatsappGroup && whatsappGroup !== "all") nonDateConditions.push(eq(ordersTable.whatsappGroup, whatsappGroup));
    if (!adminScope.hasGlobalAccess) {
      if (sellerCode && sellerCode !== "all" && sellerCode !== adminScope.sellerCode) {
        res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para acessar outro seller." });
        return;
      }
      nonDateConditions.push(eq(ordersTable.sellerCode, adminScope.sellerCode!));
    } else if (sellerCode && sellerCode !== "all") {
      nonDateConditions.push(eq(ordersTable.sellerCode, sellerCode));
    }

    const conditions = [...dateConditions, ...nonDateConditions];

    const baseOrders = await db
      .select()
      .from(ordersTable)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(ordersTable.createdAt));

    // Reenvio ativo e pedido que ainda falta enviar ficam na lista mesmo fora do intervalo de data.
    let orders = baseOrders;
    if (shouldPinReshipments && dateConditions.length > 0) {
      const seenIds = new Set<string>(baseOrders.map((o) => String(o.id)));
      const extras: typeof baseOrders = [];

      const activeReshipments = await db
        .select({ orderId: reshipmentsTable.orderId })
        .from(reshipmentsTable)
        .where(inArray(reshipmentsTable.status, ["reenvio_aguardando_estoque", "reenvio_pronto_para_envio"]));

      const activeOrderIds = Array.from(new Set(activeReshipments.map((r) => r.orderId))).filter((id) => !seenIds.has(id));

      if (activeOrderIds.length > 0) {
        const extraWhere = nonDateConditions.length > 0
          ? and(inArray(ordersTable.id, activeOrderIds), ...nonDateConditions)
          : inArray(ordersTable.id, activeOrderIds);

        const extraOrders = await db
          .select()
          .from(ordersTable)
          .where(extraWhere)
          .orderBy(desc(ordersTable.createdAt));

        for (const row of extraOrders) {
          if (seenIds.has(row.id)) continue;
          seenIds.add(row.id);
          extras.push(row);
        }
      }

      const pinnedUnshipped = await loadPinnedUnshippedOrders(nonDateConditions, dateConditions, seenIds);
      for (const row of pinnedUnshipped) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
        extras.push(row);
      }

      if (extras.length > 0) orders = [...baseOrders, ...extras];
    }

    const reshipmentByOrder = await getReshipmentByOrderIds(orders.map((o) => o.id));
    const priorityByOrder = await loadOrderPriorityMap(orders.map((o) => o.id));
    const motoboyBookingByOrder = await loadMotoboyBookingMap(orders.map((o) => o.id));
    let walletByOrderId = new Map<string, number>();
    try {
      walletByOrderId = await loadStoreCreditBalancesForOrders(orders);
    } catch (walletErr) {
      console.error("Admin orders store-credit balances:", walletErr);
    }

    const enriched = orders.map((order) => {
      const manualPriority = priorityByOrder.get(order.id) ?? false;
      const automaticPriority = shouldAutoPrioritizeOrder({
        status: order.status,
        enviado: !!order.enviado,
        createdAt: order.createdAt,
      });
      const ipCity   = String((order as any).ipCity   || "").trim().toLowerCase();
      const ipRegion = String((order as any).ipRegion || "").trim().toLowerCase();
      const addrCity = String(order.addressCity  || "").trim().toLowerCase();
      const addrState= String(order.addressState || "").trim().toLowerCase();
      const hasGeo   = ipCity !== "" || ipRegion !== "";
      const hasAddr  = addrCity !== "" || addrState !== "";

      let purchaseRisk: "low" | "medium" | "high";
      let purchaseRiskReason: string;

      if (!hasGeo || !hasAddr) {
        // Sem dados de geolocalização ou endereço — não é possível comparar
        purchaseRisk = "medium";
        purchaseRiskReason = !hasGeo
          ? "Geolocalização do IP indisponível"
          : "Endereço do pedido não informado";
      } else {
        const cityMatch  = ipCity   !== "" && addrCity  !== "" && (addrCity.includes(ipCity)  || ipCity.includes(addrCity));
        const stateMatch = ipRegion !== "" && addrState !== "" && (ipRegion.includes(addrState) || addrState.includes(ipRegion));

        if (cityMatch) {
          purchaseRisk = "low";
          purchaseRiskReason = `Cidade do IP bate com o endereço (${(order as any).ipCity} / ${order.addressCity})`;
        } else if (stateMatch) {
          purchaseRisk = "medium";
          purchaseRiskReason = `Estado bate, cidade diverge (IP: ${(order as any).ipCity || ipRegion}, pedido: ${order.addressCity})`;
        } else {
          purchaseRisk = "high";
          purchaseRiskReason = `Localização não bate com o endereço (IP: ${(order as any).ipCity || (order as any).ipRegion}, pedido: ${order.addressCity}/${order.addressState})`;
        }
      }

      const motoboyBooking = motoboyBookingByOrder.get(order.id) || null;
      return {
        ...mapOrder(order),
        customerStoreCreditBalance: walletByOrderId.get(order.id) || 0,
        isPrioridade: manualPriority || automaticPriority,
        priorityManual: manualPriority,
        priorityAutomatic: automaticPriority,
        prioritySource: manualPriority ? "manual" : automaticPriority ? "automatic" : null,
        purchaseRisk,
        purchaseRiskReason,
        reshipment: reshipmentByOrder.get(order.id) || null,
        motoboySlotDate: motoboyBooking?.slotDate ?? null,
        motoboySlotTime: motoboyBooking?.slotTime ?? null,
        motoboySlotIntervalHours: motoboyBooking?.intervalHours ?? null,
      };
    });

    // Prioritize cards that still need resend handling at the top of the list.
    const prioritized = [...enriched].sort((a, b) => {
      const aActive = a.reshipment?.status === "reenvio_aguardando_estoque" || a.reshipment?.status === "reenvio_pronto_para_envio";
      const bActive = b.reshipment?.status === "reenvio_aguardando_estoque" || b.reshipment?.status === "reenvio_pronto_para_envio";
      if (aActive !== bActive) return bActive ? 1 : -1;

      const aPriority = !!a.isPrioridade;
      const bPriority = !!b.isPrioridade;
      if (aPriority !== bPriority) return bPriority ? 1 : -1;

      const aTime = Date.parse(a.createdAt || "");
      const bTime = Date.parse(b.createdAt || "");
      return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
    });

    const withPackages = await attachShipmentsToMappedOrders(prioritized);
    const withExtra = await attachReshipmentExtraQuantities(withPackages);
    const withVariantPhotos = await enrichSelectedVariantImages(withExtra);
    const withLossFlags = await attachCarrierLossFlags(withVariantPhotos);
    res.json({ orders: withLossFlags });
  } catch (err) {
    console.error("Admin orders error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao buscar pedidos." });
  }
});

// ---------------------------------------------------------------------------
// POST /api/admin/orders/:id/apply-store-credit  (protected)
// ---------------------------------------------------------------------------
router.post("/admin/orders/:id/apply-store-credit", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];

    const current = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    if (!current[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const order = current[0];
    if (orderDueOnDelivery(order) > 0) {
      // Motoboy com Pix só da entrega: o Pix cobra só a taxa e o resto o
      // cliente paga ao motoboy. O saldo da loja não abate esse resto aqui.
      res.status(400).json({
        error: "DELIVERY_BALANCE_ORDER",
        message: "Pedido Motoboy com Pix só da entrega: o restante é pago ao motoboy na chegada e o saldo da loja não abate aqui.",
      });
      return;
    }
    const remaining = remainingOrderPayable(coverageInputFromOrderRow(order));
    if (remaining <= 0) {
      res.status(400).json({
        error: "NOTHING_TO_APPLY",
        message: "Este pedido já está pago, cancelado ou não tem valor pendente para abater.",
      });
      return;
    }

    const userId = await resolveStoreCreditUserId({
      userId: order.userId,
      clientEmail: order.clientEmail,
      clientDocument: order.clientDocument,
    });
    if (!userId) {
      res.status(400).json({
        error: "NO_ACCOUNT",
        message: "Cliente sem conta na loja — o saldo só existe depois do cadastro.",
      });
      return;
    }

    const wasAlreadyPaid = order.status === "paid" || order.status === "completed" || Number(order.paidAmount || 0) > 0;
    const settled = await db.transaction(async (tx) => {
      await lockOrderForWallet(tx, id);
      const [locked] = await tx.select().from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
      if (!locked) return { applied: 0, balance: 0, alreadyCovered: false as const };
      const freshRemaining = remainingOrderPayable(coverageInputFromOrderRow(locked));
      if (freshRemaining <= 0) return { applied: 0, balance: 0, alreadyCovered: true as const };
      const debit = await debitStoreCreditForOrder({
        userId,
        orderId: id,
        requestedAmount: freshRemaining,
        tx,
      });
      if (debit.applied <= 0) return { ...debit, alreadyCovered: false as const };
      const priced = nextTotalsAfterStoreCreditApply({
        remaining: freshRemaining,
        availableBalance: debit.applied,
        currentTotal: Number(locked.total),
        currentStoreCreditUsed: Number(locked.storeCreditUsed || 0),
        affiliateCreditUsed: Number(locked.affiliateCreditUsed || 0),
        currentPaymentMethod: locked.paymentMethod,
        currentStatus: locked.status,
        paidAmount: locked.paidAmount != null ? Number(locked.paidAmount) : null,
        storeCreditFromEdit: locked.storeCreditFromEdit != null ? Number(locked.storeCreditFromEdit) : null,
        storeCreditWithheldFromEdit: locked.storeCreditWithheldFromEdit != null ? Number(locked.storeCreditWithheldFromEdit) : null,
        subtotal: locked.subtotal != null ? Number(locked.subtotal) : null,
        shippingCost: locked.shippingCost != null ? Number(locked.shippingCost) : null,
        insuranceAmount: locked.insuranceAmount != null ? Number(locked.insuranceAmount) : null,
        discountAmount: locked.discountAmount != null ? Number(locked.discountAmount) : null,
      });
      const next = storeCreditOutcomeAfterDebit({ before: locked, next: priced });
      if (
        next.fullyCovered
        && locked.status !== "paid"
        && locked.status !== "completed"
      ) {
        const freshDuplicate = await recheckDuplicateLocked(tx, {
          orderId: id,
          actor: "trusted_mark_paid",
          actorIsPrimary: Boolean(getAdminScope(req)?.isPrimary),
        });
        if (freshDuplicate && (freshDuplicate.outcome === "hold" || freshDuplicate.outcome === "block_same_proof")) {
          throw new DuplicateHoldSignal(freshDuplicate);
        }
      }
      const updates: Record<string, unknown> = {
        total: next.nextTotal.toFixed(2),
        storeCreditUsed: next.nextStoreCreditUsed.toFixed(2),
        paymentMethod: next.nextPaymentMethod,
        status: next.nextStatus,
        updatedAt: new Date(),
        ...(next.clearMarker ? { editDifferenceOpen: false } : {}),
      };
      if (!order.userId) updates.userId = userId;
      await tx.update(ordersTable).set(updates).where(buildAdminOrderWhere(id, adminScope));
      return { ...debit, next };
    });
    if ("alreadyCovered" in settled && settled.alreadyCovered) {
      res.status(400).json({
        error: "NOTHING_TO_APPLY",
        message: "Este pedido já está pago, cancelado ou não tem valor pendente para abater.",
      });
      return;
    }
    if (settled.applied <= 0) {
      res.status(400).json({
        error: "NO_BALANCE",
        message: "Este cliente não tem saldo na carteira para abater.",
      });
      return;
    }
    if (!("next" in settled) || !settled.next) {
      res.status(400).json({
        error: "NO_BALANCE",
        message: "Este cliente não tem saldo na carteira para abater.",
      });
      return;
    }
    const { applied, balance, next } = settled;

    if (next.fullyCovered && !wasAlreadyPaid) {
      await ensureOrderCommission(id);
      await consumePromoStockForPaidOrder(id);
      if (isStandardShipping(String(order.shippingType || ""))) {
        void allocateShippingSlot(id);
      }
      broadcastNotification({ type: "order_status_updated", data: { id, status: "paid" } });
      void sendOutboundWebhook("order_paid", {
        id,
        status: "paid",
        clientName: order.clientName,
        total: next.nextStoreCreditUsed,
        source: "admin_store_credit",
        coveredByStoreCredit: true,
      });
      await queueOrderPaidWhatsapp(id, true);
    }
    queueReportanaOrderSync(id);

    const remainingAfter = next.remainingAfter;
    recordAdminActivity(
      req,
      id,
      "store_credit",
      "Abateu saldo da carteira",
      next.fullyCovered
        ? `R$ ${applied.toFixed(2)} · pedido pago`
        : `R$ ${applied.toFixed(2)} · resta R$ ${remainingAfter.toFixed(2)}`,
    );

    const [updated] = await db.select().from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
    const [mapped] = await attachShipmentsToMappedOrders([
      {
        ...mapOrder(updated || order),
        customerStoreCreditBalance: balance,
      },
    ]);
    res.json({
      ok: true,
      applied,
      balance,
      remainingToPay: remainingAfter,
      fullyCovered: next.fullyCovered,
      order: mapped,
    });
  } catch (err) {
    if (err instanceof DuplicateHoldSignal) {
      res.status(409).json({
        ok: false,
        error: duplicateErrorCode(err.decision),
        message: err.decision.message,
        conflicts: err.decision.conflicts,
        held: err.decision.outcome === "hold",
      });
      return;
    }
    console.error("Apply store credit error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao abater saldo do cliente." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/orders/:id/activity  (protected)
// ---------------------------------------------------------------------------
router.get("/admin/orders/:id/activity", requireAdminAuth, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];

    const existing = await db
      .select({ id: ordersTable.id })
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);
    if (!existing[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const events = await listOrderActivity(id);
    res.json({ events });
  } catch (err) {
    console.error("Admin order activity error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao buscar histórico do pedido." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/status  (protected)
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/status", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const { status, cardInstallmentsActual, cardInstallmentValue, cardTotalActual, adminPassword, releaseLegitimate } = req.body as {
      status: string;
      cardInstallmentsActual?: number;
      cardInstallmentValue?: number;
      cardTotalActual?: number;
      adminPassword?: string;
      releaseLegitimate?: boolean;
    };

    const allowed = ["pending", "awaiting_payment", "paid", "cancelled", "completed"];
    if (!allowed.includes(status)) {
      res.status(400).json({ error: "INVALID_STATUS", message: "Status inválido." });
      return;
    }

    const updates: Record<string, unknown> = { status, updatedAt: new Date() };
    if (status === "cancelled") updates.aguardandoEstoque = false;
    if (cardInstallmentsActual !== undefined) updates.cardInstallmentsActual = Number(cardInstallmentsActual);
    if (cardInstallmentValue !== undefined) updates.cardInstallmentValue = String(cardInstallmentValue);
    if (cardTotalActual !== undefined) updates.cardTotalActual = String(cardTotalActual);

    const existing = await db
      .select({
        status: ordersTable.status,
        couponCode: ordersTable.couponCode,
        total: ordersTable.total,
        paidAmount: ordersTable.paidAmount,
        storeCreditUsed: ordersTable.storeCreditUsed,
        storeCreditFromEdit: ordersTable.storeCreditFromEdit,
        storeCreditWithheldFromEdit: ordersTable.storeCreditWithheldFromEdit,
        subtotal: ordersTable.subtotal,
        shippingCost: ordersTable.shippingCost,
        insuranceAmount: ordersTable.insuranceAmount,
        discountAmount: ordersTable.discountAmount,
        editDifferenceOpen: ordersTable.editDifferenceOpen,
        clientName: ordersTable.clientName,
        shippingType: ordersTable.shippingType,
      })
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);
    if (!existing[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const currentStatus = String(existing[0]?.status || "").trim().toLowerCase();
    const nextStatus = String(status || "").trim().toLowerCase();
    const wasAlreadyPaid = currentStatus === "paid" || currentStatus === "completed";
    const isBeingPaid = nextStatus === "paid" || nextStatus === "completed";

    if (wasAlreadyPaid && !isBeingPaid) {
      const providedPassword = String(adminPassword || "").trim();
      if (!providedPassword) {
        res.status(403).json({ error: "PASSWORD_REQUIRED", message: "Senha do admin é obrigatória para desfazer status pago." });
        return;
      }
      const passwordOk = await verifyCurrentAdminPassword(req, providedPassword);
      if (!passwordOk) {
        res.status(403).json({ error: "INVALID_ADMIN_PASSWORD", message: "Senha do admin inválida." });
        return;
      }
      console.warn("[SECURITY] Status rollback autorizado por senha", {
        orderId: id,
        fromStatus: currentStatus,
        toStatus: nextStatus,
        admin: (req as any).adminSession?.username || "unknown",
      });
    }

    let confirmedDifference = 0;
    let paidFromStatus = currentStatus;
    type PaidCommit = {
      rowsAffected: number;
      effects: boolean;
      wasAlreadyPaid: boolean;
      couponCode: string | null;
      clientName: string | null;
      total: string | number | null;
      shippingType: string | null;
    };
    let paidCommit: PaidCommit | null = null;
    let duplicateConflicts: Array<{ orderId: string; orderNumber: string | number | null; sellerName: string; state: string }> = [];
    let duplicateMessage = "";
    const isPrimaryAdmin = Boolean(getAdminScope(req)?.isPrimary);
    const statusMoneyColumns = {
      status: ordersTable.status,
      couponCode: ordersTable.couponCode,
      total: ordersTable.total,
      paidAmount: ordersTable.paidAmount,
      storeCreditUsed: ordersTable.storeCreditUsed,
      storeCreditFromEdit: ordersTable.storeCreditFromEdit,
      storeCreditWithheldFromEdit: ordersTable.storeCreditWithheldFromEdit,
      subtotal: ordersTable.subtotal,
      shippingCost: ordersTable.shippingCost,
      insuranceAmount: ordersTable.insuranceAmount,
      discountAmount: ordersTable.discountAmount,
      editDifferenceOpen: ordersTable.editDifferenceOpen,
      surplusPendingReturn: ordersTable.surplusPendingReturn,
      shopeeReturnedAmount: ordersTable.shopeeReturnedAmount,
      shopeeWalletCreditedAt: ordersTable.shopeeWalletCreditedAt,
      shopeeSurplusQueuedAt: ordersTable.shopeeSurplusQueuedAt,
      clientName: ordersTable.clientName,
      shippingType: ordersTable.shippingType,
    };

    if (isBeingPaid) {
      if (!wasAlreadyPaid) {
        const duplicate = await loadDuplicateDecision({
          orderId: id,
          actor: "trusted_mark_paid",
          actorIsPrimary: isPrimaryAdmin,
          releaseLegitimate: releaseLegitimate === true,
        });
        if (duplicate) {
          const blocked = duplicateHttpStatus(duplicate);
          if (blocked) {
            recordAdminActivity(req, id, "status", "Pagamento segurado", duplicate.message);
            res.status(blocked).json({
              ok: false,
              error: duplicateErrorCode(duplicate),
              message: duplicate.message,
              conflicts: duplicate.conflicts,
              held: duplicate.outcome === "hold",
            });
            return;
          }
          duplicateConflicts = duplicate.conflicts;
          duplicateMessage = duplicate.message;
        }
      }
      const decided = await db.transaction(async (tx) => {
        await lockOrderForWallet(tx, id);
        const [locked] = await tx.select(statusMoneyColumns).from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
        if (!locked) return null;
        const fromStatus = String(locked.status || "").trim().toLowerCase();
        const lockedWasPaid = fromStatus === "paid" || fromStatus === "completed";
        const order = coverageInputFromOrderRow(locked);
        const reconciled = reconcileManualPaidAmount({ isPrimary: isPrimaryAdmin, order });
        if (reconciled.blocked) return { blocked: true as const, rowsAffected: 0, fromStatus };
        const markerOn = hasEditDifferenceMarker(locked.editDifferenceOpen);
        const paidToCompleted = fromStatus === "paid" && nextStatus === "completed";
        if (paidToCompleted && markerOn && !isPrimaryAdmin) {
          return { blocked: true as const, rowsAffected: 0, fromStatus };
        }
        const openDue = reconciled.confirmedDifference > 0.01;
        const cardFields: Record<string, unknown> = {};
        if (cardInstallmentsActual !== undefined) cardFields.cardInstallmentsActual = Number(cardInstallmentsActual);
        if (cardInstallmentValue !== undefined) cardFields.cardInstallmentValue = String(cardInstallmentValue);
        if (cardTotalActual !== undefined) cardFields.cardTotalActual = String(cardTotalActual);
        let rowsAffected = 0;
        let effects = false;
        if (!lockedWasPaid) {
          const freshDuplicate = await recheckDuplicateLocked(tx, {
            orderId: id,
            actor: "trusted_mark_paid",
            actorIsPrimary: isPrimaryAdmin,
            releaseLegitimate: releaseLegitimate === true,
          });
          if (freshDuplicate && (freshDuplicate.outcome === "hold" || freshDuplicate.outcome === "block_same_proof")) {
            return {
              blocked: false as const,
              duplicateHeld: freshDuplicate,
              rowsAffected: 0,
              effects: false,
              moneyChanged: false,
              wasAlreadyPaid: false,
              couponCode: null,
              clientName: locked.clientName,
              total: locked.total,
              shippingType: locked.shippingType,
              confirmedDifference: 0,
              fromStatus,
            };
          }
          const patch: Record<string, unknown> = {
            status,
            editDifferenceOpen: reconciled.editDifferenceOpen,
            updatedAt: new Date(),
            ...cardFields,
          };
          if (reconciled.paidAmount != null) patch.paidAmount = String(reconciled.paidAmount);
          if (releaseLegitimate === true) {
            const heldAmount = await readOpenHoldAmount(id);
            if (heldAmount) patch.paidAmount = heldAmount;
          }
          const updateResult = await tx.update(ordersTable).set(patch).where(and(
            buildAdminOrderWhere(id, adminScope),
            notInArray(ordersTable.status, ["paid", "completed"]),
          ));
          rowsAffected = mysqlAffectedRows(updateResult);
          effects = rowsAffected === 1;
        } else if (paidToCompleted && !markerOn) {
          const updateResult = await tx.update(ordersTable).set({
            status: "completed",
            updatedAt: new Date(),
            ...cardFields,
          }).where(and(
            buildAdminOrderWhere(id, adminScope),
            eq(ordersTable.status, "paid"),
          ));
          rowsAffected = mysqlAffectedRows(updateResult);
          effects = false;
        } else if (paidToCompleted && markerOn && isPrimaryAdmin) {
          const patch: Record<string, unknown> = {
            status: "completed",
            editDifferenceOpen: false,
            updatedAt: new Date(),
            ...cardFields,
          };
          if (reconciled.paidAmount != null) patch.paidAmount = String(reconciled.paidAmount);
          const updateResult = await tx.update(ordersTable).set(patch).where(and(
            buildAdminOrderWhere(id, adminScope),
            eq(ordersTable.status, "paid"),
          ));
          rowsAffected = mysqlAffectedRows(updateResult);
          effects = false;
        } else if (openDue && isPrimaryAdmin && reconciled.paidAmount != null) {
          const updateResult = await tx.update(ordersTable).set({
            paidAmount: String(reconciled.paidAmount),
            editDifferenceOpen: false,
            updatedAt: new Date(),
          }).where(and(
            buildAdminOrderWhere(id, adminScope),
            eq(ordersTable.status, locked.status),
          ));
          rowsAffected = mysqlAffectedRows(updateResult);
        }
        return {
          blocked: false as const,
          rowsAffected,
          effects,
          moneyChanged: openDue && rowsAffected !== 1,
          wasAlreadyPaid: lockedWasPaid,
          couponCode: effects ? (locked.couponCode || null) : null,
          clientName: locked.clientName,
          total: locked.total,
          shippingType: locked.shippingType,
          confirmedDifference: rowsAffected === 1 ? reconciled.confirmedDifference : 0,
          fromStatus,
        };
      });
      if (!decided) {
        res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
        return;
      }
      if ("duplicateHeld" in decided && decided.duplicateHeld) {
        recordAdminActivity(req, id, "status", "Pagamento segurado", decided.duplicateHeld.message);
        res.status(409).json({
          ok: false,
          error: duplicateErrorCode(decided.duplicateHeld),
          message: decided.duplicateHeld.message,
          conflicts: decided.duplicateHeld.conflicts,
          held: true,
        });
        return;
      }
      if (decided.blocked) {
        res.status(409).json({ error: "OPEN_BALANCE", message: OPEN_BALANCE_HOLD_MESSAGE });
        return;
      }
      if (decided.moneyChanged && decided.rowsAffected !== 1) {
        res.status(409).json({
          error: "OPEN_BALANCE",
          message: "A diferença continua aberta. Não foi possível confirmar o pagamento.",
        });
        return;
      }
      if (decided.rowsAffected !== 1) {
        res.json({ ok: true, id, status: decided.fromStatus || status, duplicate: true });
        return;
      }
      paidCommit = decided;
      confirmedDifference = decided.confirmedDifference;
      paidFromStatus = decided.fromStatus;
    } else {
      const updateResult = await db.update(ordersTable).set(updates).where(buildAdminOrderWhere(id, adminScope));
      if ((updateResult as { rowsAffected?: number }).rowsAffected === 0) {
        res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
        return;
      }
    }

    if (paidCommit?.couponCode) {
      await incrementCouponUse(paidCommit.couponCode);
    }

    if (paidCommit && paidCommit.effects) {
      await ensureOrderCommission(id);
      if (releaseLegitimate === true) {
        const who = String((req as { adminSession?: { username?: string } }).adminSession?.username || "").trim();
        await releasePaymentHold(id, who || "admin");
      }
      if (!paidCommit.wasAlreadyPaid) await consumePromoStockForPaidOrder(id);
      const orderShippingType = String(paidCommit.shippingType ?? "");
      if (!paidCommit.wasAlreadyPaid && isStandardShipping(orderShippingType)) {
        void allocateShippingSlot(id);
      }
    }

    // Release queue slot when order is cancelled or unpaid
    const isBeingCancelled = nextStatus === "cancelled" || nextStatus === "cancelado";
    const wasAlreadyCancelled = currentStatus === "cancelled" || currentStatus === "cancelado";
    if (isBeingCancelled && wasAlreadyPaid) {
      void releaseShippingSlot(id);
    }

    broadcastNotification({ type: "order_status_updated", data: { id, status } });
    if (paidCommit && paidCommit.rowsAffected === 1 && !paidCommit.wasAlreadyPaid) {
      void sendOutboundWebhook("order_paid", {
        id,
        status: nextStatus,
        clientName: paidCommit.clientName,
        total: paidCommit.total,
        source: "admin_manual",
      });
      await queueOrderPaidWhatsapp(id, true);
    }
    if (isBeingCancelled && !wasAlreadyCancelled) {
      await releasePageStockReservations(id, "cancelled");
      void sendOutboundWebhook("order_cancelled", {
        id,
        status: nextStatus,
        clientName: existing[0]?.clientName,
        total: existing[0]?.total,
        source: "admin_manual",
      });
    }
    if (currentStatus !== nextStatus) queueReportanaOrderSync(id);
    const statusLabels: Record<string, string> = {
      paid: "Marcou como pago",
      completed: "Marcou como concluído",
      cancelled: "Cancelou o pedido",
      pending: "Marcou como pendente",
      awaiting_payment: "Marcou aguardando pagamento",
    };
    const who = String((req as { adminSession?: { username?: string } }).adminSession?.username || "").trim();
    const detail = manualPaidAuditDetail({
      confirmedDifference,
      who,
      fromStatus: paidFromStatus,
      toStatus: nextStatus,
    });
    if (detail) {
      recordAdminActivity(req, id, "status", statusLabels[nextStatus] || `Status: ${nextStatus}`, detail);
    }
    res.json({
      ok: true,
      id,
      status,
      ...(duplicateConflicts.length ? { conflicts: duplicateConflicts, message: duplicateMessage } : {}),
    });
  } catch (err) {
    console.error("Update order status error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao atualizar status." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/observation  (protected)
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/observation", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const { observation, observationVisibleToCustomer } = req.body as {
      observation?: string;
      observationVisibleToCustomer?: unknown;
    };
    const visibleInBody = observationVisibleToCustomer !== undefined;
    const visible = isObservationVisibleToCustomer(observationVisibleToCustomer);
    await db.update(ordersTable)
      .set({
        observation: observation?.trim() || null,
        ...(visibleInBody ? { observationVisibleToCustomer: visible } : {}),
        updatedAt: new Date(),
      })
      .where(buildAdminOrderWhere(id, adminScope));
    recordAdminActivity(
      req,
      id,
      "observation",
      visibleInBody
        ? (visible ? "Alterou observações (visível na conta)" : "Alterou observações (interno)")
        : "Alterou observações",
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("Update observation error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao salvar observação." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/whatsapp-group  (protected)
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/whatsapp-group", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];

    const rawGroup = req.body?.whatsappGroup;
    let normalizedGroup: string | null = null;
    if (rawGroup !== undefined && rawGroup !== null) {
      const parsed = String(rawGroup).trim().toLowerCase().replace(/\s+/g, "_");
      if (parsed.length > 0) {
        if (!/^[a-z0-9_-]{1,64}$/.test(parsed)) {
          res.status(400).json({ error: "INVALID_INPUT", message: "Grupo inválido. Use apenas letras, números, _ ou -." });
          return;
        }
        normalizedGroup = parsed;
      }
    }

    const existing = await db.select({ id: ordersTable.id }).from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    if (!existing[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    await db
      .update(ordersTable)
      .set({ whatsappGroup: normalizedGroup, updatedAt: new Date() })
      .where(buildAdminOrderWhere(id, adminScope));

    const updated = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    if (!updated[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    recordAdminActivity(
      req,
      id,
      "whatsapp_group",
      normalizedGroup ? `Grupo WhatsApp: ${normalizedGroup}` : "Removeu grupo WhatsApp",
    );
    res.json({ ok: true, order: mapOrder(updated[0]) });
  } catch (err) {
    console.error("Update whatsapp group error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao salvar grupo do pedido." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/seller  (admin principal)
// A comissão pendente passa para o vendedor novo, na taxa dele.
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/seller", requirePrimaryAdmin, async (req, res) => {
  try {
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];

    const nextSellerCode = normalizeReassignSellerCode((req.body as { sellerCode?: unknown } | undefined)?.sellerCode);
    if (!nextSellerCode) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Escolha o vendedor." });
      return;
    }

    const sellerRows = await db
      .select({
        slug: sellersTable.slug,
        hasCommission: sellersTable.hasCommission,
        commissionRate: sellersTable.commissionRate,
      })
      .from(sellersTable)
      .where(eq(sellersTable.slug, nextSellerCode))
      .limit(1);
    const seller = sellerRows[0];
    if (!seller) {
      res.status(404).json({ error: "SELLER_NOT_FOUND", message: "Vendedor não encontrado." });
      return;
    }
    const nextRate = commissionRateSnapshotForSeller(seller);

    const result = await db.transaction(async (tx) => {
      const rows = await tx.select().from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
      const order = rows[0];
      if (!order) {
        throw Object.assign(new Error("Pedido não encontrado."), { status: 404, code: "NOT_FOUND" });
      }

      const currentSeller = normalizeReassignSellerCode(order.sellerCode);
      if (currentSeller === nextSellerCode) {
        return { order, changed: false as const, previousSeller: currentSeller, nextRate };
      }

      const batchId = String(order.sellerCommissionBatchId || "").trim();
      let batchStatus: string | null = null;
      if (batchId) {
        const batchRows = await tx
          .select()
          .from(sellerCommissionBatchesTable)
          .where(eq(sellerCommissionBatchesTable.id, batchId))
          .limit(1);
        batchStatus = batchRows[0] ? String(batchRows[0].status || "") : null;
        if (commissionAlreadyPaid({ paidAt: order.sellerCommissionPaidAt, batchStatus })) {
          throw Object.assign(
            new Error("A comissão deste pedido já foi paga. Não dá para trocar o vendedor."),
            { status: 409, code: "COMMISSION_ALREADY_PAID" },
          );
        }
        const batch = batchRows[0];
        if (batch) {
          const leftoverIds = parseBatchOrderIds(batch.orderIds).filter((entry) => entry !== id);
          const remaining = leftoverIds.length === 0
            ? []
            : await tx
              .select({
                id: ordersTable.id,
                total: ordersTable.total,
                amountDueOnDelivery: ordersTable.amountDueOnDelivery,
                rate: ordersTable.sellerCommissionRateSnapshot,
              })
              .from(ordersTable)
              .where(inArray(ordersTable.id, leftoverIds));
          const nextBatch = openBatchAfterRemovingOrder({
            batchOrderIds: batch.orderIds,
            removedOrderId: id,
            remainingOrders: remaining.map((row) => ({
              id: row.id,
              // Motoboy com Pix só da entrega: comissão sobre o pedido inteiro.
              total: orderSaleValue(row),
              rate: row.rate,
            })),
          });
          if (!nextBatch) {
            await tx.delete(sellerCommissionBatchesTable).where(eq(sellerCommissionBatchesTable.id, batchId));
          } else {
            await tx
              .update(sellerCommissionBatchesTable)
              .set({
                orderIds: nextBatch.orderIds,
                orderCount: nextBatch.orderCount,
                totalAmount: nextBatch.totalAmount.toFixed(2),
                updatedAt: new Date(),
              })
              .where(eq(sellerCommissionBatchesTable.id, batchId));
          }
        }
      } else if (commissionAlreadyPaid({ paidAt: order.sellerCommissionPaidAt, batchStatus: null })) {
        throw Object.assign(
          new Error("A comissão deste pedido já foi paga. Não dá para trocar o vendedor."),
          { status: 409, code: "COMMISSION_ALREADY_PAID" },
        );
      }

      const now = new Date();
      const updated = await tx
        .update(ordersTable)
        .set({
          sellerCode: nextSellerCode,
          sellerCommissionRateSnapshot: nextRate.toFixed(2),
          sellerCommissionBatchId: null,
          updatedAt: now,
        })
        .where(and(eq(ordersTable.id, id), isNull(ordersTable.sellerCommissionPaidAt)));
      if (mysqlAffectedRows(updated) === 0) {
        throw Object.assign(
          new Error("A comissão deste pedido já foi paga. Não dá para trocar o vendedor."),
          { status: 409, code: "COMMISSION_ALREADY_PAID" },
        );
      }

      await tx
        .update(customChargesTable)
        .set({ sellerCode: nextSellerCode, updatedAt: now })
        .where(eq(customChargesTable.orderId, id));

      const fresh = await tx.select().from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
      return { order: fresh[0] ?? order, changed: true as const, previousSeller: currentSeller, nextRate };
    });

    if (result.changed) {
      recordAdminActivity(
        req,
        id,
        "seller",
        `Vendedor: ${result.previousSeller || "nenhum"} → ${nextSellerCode}`,
        `Comissão ${result.nextRate}%`,
      );
    }

    res.json({ ok: true, order: mapOrder(result.order) });
  } catch (err) {
    const status = Number((err as { status?: number })?.status || 0);
    if (status >= 400 && status < 500) {
      res.status(status).json({
        error: (err as { code?: string })?.code || "INVALID_STATE",
        message: (err as Error)?.message || "Não foi possível trocar o vendedor.",
      });
      return;
    }
    console.error("Reassign seller error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao trocar o vendedor." });
  }
});

// ---------------------------------------------------------------------------
// POST /api/admin/orders/:id/refresh-cost  (admin principal)
// Preenche o custo dos itens sem custo (zero ou ausente) com o custo atual do
// catálogo. Não mexe em item que já tem custo, nem em preço, total ou comissão.
// ---------------------------------------------------------------------------
router.post("/admin/orders/:id/refresh-cost", requirePrimaryAdmin, async (req, res) => {
  try {
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    id = String(id || "").trim();
    if (!id) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Pedido inválido." });
      return;
    }

    const result = await db.transaction(async (tx) => {
      const rows = await tx.select().from(ordersTable).where(eq(ordersTable.id, id)).for("update").limit(1);
      const order = rows[0];
      if (!order) {
        throw Object.assign(new Error("Pedido não encontrado."), { status: 404, code: "NOT_FOUND" });
      }

      let items: Array<Record<string, unknown>> = [];
      if (Array.isArray(order.products)) {
        items = order.products as Array<Record<string, unknown>>;
      } else if (typeof order.products === "string") {
        try {
          const parsed = JSON.parse(order.products);
          if (Array.isArray(parsed)) items = parsed as Array<Record<string, unknown>>;
        } catch {
          items = [];
        }
      }

      const missingIds = missingCostProductIds(items);
      if (missingIds.length === 0) {
        return { order, changes: [] as ReturnType<typeof fillMissingItemCosts>["changes"] };
      }

      const catalogRows = await tx
        .select({ id: productsTable.id, costPrice: productsTable.costPrice })
        .from(productsTable)
        .where(inArray(productsTable.id, missingIds));
      const catalogCostById = new Map(catalogRows.map((row) => [String(row.id), Number(row.costPrice || 0)] as const));

      const filled = fillMissingItemCosts(items, catalogCostById);
      if (filled.changes.length === 0) {
        return { order, changes: filled.changes };
      }

      await tx
        .update(ordersTable)
        .set({ products: filled.items, updatedAt: new Date() })
        .where(eq(ordersTable.id, id));
      const fresh = await tx.select().from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
      return { order: fresh[0] ?? order, changes: filled.changes };
    });

    if (result.changes.length > 0) {
      recordAdminActivity(
        req,
        id,
        "cost_refresh",
        "Recalculou custo dos produtos",
        costRefreshDetail(result.changes),
      );
    }

    res.json({
      ok: true,
      updatedItems: result.changes.length,
      changes: result.changes.map((c) => ({ id: c.id, newCost: c.newCost })),
      order: mapOrder(result.order),
    });
  } catch (err) {
    const status = Number((err as { status?: number })?.status || 0);
    if (status >= 400 && status < 500) {
      res.status(status).json({
        error: (err as { code?: string })?.code || "INVALID_STATE",
        message: (err as Error)?.message || "Não foi possível recalcular o custo.",
      });
      return;
    }
    console.error("Refresh order cost error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao recalcular o custo." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/proof  (protected)
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/proof", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const { proofData } = req.body as { proofData: string };

    const proofError = adminProofDataError(proofData);
    if (proofError) {
      res.status(400).json({ error: "INVALID_INPUT", message: proofError });
      return;
    }

    const existing = await db
      .select({
        proofUrl: ordersTable.proofUrl,
        proofUrls: ordersTable.proofUrls,
        total: ordersTable.total,
        paidAmount: ordersTable.paidAmount,
        status: ordersTable.status,
        storeCreditUsed: ordersTable.storeCreditUsed,
        storeCreditFromEdit: ordersTable.storeCreditFromEdit,
        storeCreditWithheldFromEdit: ordersTable.storeCreditWithheldFromEdit,
        subtotal: ordersTable.subtotal,
        shippingCost: ordersTable.shippingCost,
        insuranceAmount: ordersTable.insuranceAmount,
        discountAmount: ordersTable.discountAmount,
        editDifferenceOpen: ordersTable.editDifferenceOpen,
        surplusPendingReturn: ordersTable.surplusPendingReturn,
        shopeeReturnedAmount: ordersTable.shopeeReturnedAmount,
        shopeeWalletCreditedAt: ordersTable.shopeeWalletCreditedAt,
        shopeeSurplusQueuedAt: ordersTable.shopeeSurplusQueuedAt,
        clientName: ordersTable.clientName,
      })
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);
    if (!existing[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const inspectedProof = inspectPaymentProof(proofData);
    const proofBytes = inspectedProof.ok
      ? inspectedProof.buffer
      : (() => {
        const match = String(proofData || "").match(/base64,([A-Za-z0-9+/=\s]+)$/i);
        if (!match) return null;
        const decoded = Buffer.from(match[1].replace(/\s/g, ""), "base64");
        return decoded.length ? decoded : null;
      })();
    const proofHash = proofBytes ? paymentProofSha256(proofBytes) : null;
    const currentProofStatus = String(existing[0].status || "").trim().toLowerCase();
    const proofAlreadyPaid = currentProofStatus === "paid" || currentProofStatus === "completed";
    if (proofHash) {
      const duplicate = await loadDuplicateDecision({
        orderId: id,
        actor: "proof_upload",
        incomingProofHash: proofHash,
        actorIsPrimary: Boolean(getAdminScope(req)?.isPrimary),
      });
      if (duplicate) {
        const blocked = duplicateHttpStatus(duplicate);
        const blocksThisUpload = duplicate.outcome === "block_same_proof"
          || (!proofAlreadyPaid && duplicate.outcome === "hold");
        if (blocked && blocksThisUpload) {
          res.status(blocked).json({
            ok: false,
            error: duplicateErrorCode(duplicate),
            message: duplicate.message,
            conflicts: duplicate.conflicts,
            held: duplicate.outcome === "hold",
          });
          return;
        }
      }
    }

    const proofSave = await db.transaction(async (tx) => {
      await lockOrderForWallet(tx, id);
      if (!proofAlreadyPaid) {
        const freshDuplicate = await recheckDuplicateLocked(tx, {
          orderId: id,
          actor: "proof_upload",
          incomingProofHash: proofHash,
          actorIsPrimary: Boolean(getAdminScope(req)?.isPrimary),
        });
        if (freshDuplicate && (freshDuplicate.outcome === "hold" || freshDuplicate.outcome === "block_same_proof")) {
          return { duplicateHeld: freshDuplicate } as const;
        }
      }
      const [proofRow] = await tx.select({
        proofUrl: ordersTable.proofUrl,
        proofUrls: ordersTable.proofUrls,
        total: ordersTable.total,
        paidAmount: ordersTable.paidAmount,
        status: ordersTable.status,
        storeCreditUsed: ordersTable.storeCreditUsed,
        storeCreditFromEdit: ordersTable.storeCreditFromEdit,
        storeCreditWithheldFromEdit: ordersTable.storeCreditWithheldFromEdit,
        subtotal: ordersTable.subtotal,
        shippingCost: ordersTable.shippingCost,
        insuranceAmount: ordersTable.insuranceAmount,
        discountAmount: ordersTable.discountAmount,
        editDifferenceOpen: ordersTable.editDifferenceOpen,
        surplusPendingReturn: ordersTable.surplusPendingReturn,
        shopeeReturnedAmount: ordersTable.shopeeReturnedAmount,
        shopeeWalletCreditedAt: ordersTable.shopeeWalletCreditedAt,
        shopeeSurplusQueuedAt: ordersTable.shopeeSurplusQueuedAt,
        clientName: ordersTable.clientName,
      }).from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
      if (!proofRow) return null;
      const mergedProofs = appendPaymentProof(proofRow, proofData);
      const proofCover = coverageInputFromOrderRow(proofRow);
      const keepOpenDifference = proofUploadKeepsOpenDifference(proofCover);
      const confirmedPaid = keepOpenDifference ? null : proofConfirmedPaidAmount(proofCover);
      await tx.update(ordersTable)
        .set({
          proofUrl: mergedProofs.proofUrl,
          proofUrls: JSON.stringify(mergedProofs.proofUrls),
          ...(keepOpenDifference ? {} : {
            status: "completed",
            ...(confirmedPaid != null ? { paidAmount: String(confirmedPaid) } : {}),
          }),
          updatedAt: new Date(),
        })
        .where(buildAdminOrderWhere(id, adminScope));
      return { urls: mergedProofs.proofUrls, keepOpenDifference, clientName: proofRow.clientName, status: proofRow.status, total: proofRow.total };
    });
    if (!proofSave) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    const heldProof = "duplicateHeld" in proofSave ? proofSave.duplicateHeld : undefined;
    if (heldProof) {
      res.status(409).json({
        ok: false,
        error: duplicateErrorCode(heldProof),
        message: heldProof.message,
        conflicts: heldProof.conflicts,
        held: heldProof.outcome === "hold",
      });
      return;
    }
    const urls = proofSave.urls;
    const keepOpenDifference = proofSave.keepOpenDifference;

    if (!keepOpenDifference) {
      await ensureOrderCommission(id);
      broadcastNotification({ type: "order_status_updated", data: { id, status: "completed" } });
      const previousStatus = String(proofSave.status || "").trim().toLowerCase();
      const wasAlreadyPaid = previousStatus === "paid" || previousStatus === "completed";
      if (!wasAlreadyPaid) await consumePromoStockForPaidOrder(id);
      if (!wasAlreadyPaid) {
        void sendOutboundWebhook("order_paid", {
          id,
          status: "completed",
          clientName: proofSave.clientName,
          total: proofSave.total,
          source: "admin_proof",
        });
        await queueOrderPaidWhatsapp(id, true);
      }
    }
    recordAdminActivity(req, id, "proof", "Enviou comprovante");
    if (proofHash) await recordPaymentProofHash(id, proofHash, "order_proof");
    queueReportanaOrderSync(id);
    res.json({ ok: true, proofUrls: urls });
  } catch (err) {
    console.error("Upload proof error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao salvar comprovante." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/edit  (admin principal, ou login com a liberação "editar pedido")
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/edit", requireAdminAuth, requireOrderEditGrant, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const { products: newProducts, address, discountAmount, clientPhone, clientEmail, clientDocument, skipWalletCredit, convertMotoboyToNormal } = req.body as {
      products: Array<{
        id: string;
        name: string;
        quantity: number;
        price: number;
        lineDiscount?: number;
        image?: string | null;
        selectedVariants?: unknown;
      }>;
      discountAmount?: number;
      skipWalletCredit?: boolean;
      convertMotoboyToNormal?: boolean;
      clientPhone?: string | null;
      clientEmail?: string | null;
      clientDocument?: string | null;
      address?: {
        cep?: string | null;
        street?: string | null;
        number?: string | null;
        complement?: string | null;
        neighborhood?: string | null;
        city?: string | null;
        state?: string | null;
      };
    };

    if (!newProducts || !Array.isArray(newProducts) || newProducts.length === 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Produtos inválidos." });
      return;
    }

    // Read current order to decide if status should change
    const current = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    if (!current[0]) { res.status(404).json({ error: "NOT_FOUND" }); return; }

    const editorScope = getAdminScope(req);
    const isPrimaryEditor = Boolean(editorScope?.isPrimary);
    const editActor = {
      role: editorScope?.role === "vendedora" ? "vendedora" as const : "admin" as const,
      isPrimary: isPrimaryEditor,
      canEditOrders: (req as { adminSession?: { canEditOrders?: unknown } }).adminSession?.canEditOrders === true,
    };
    // Trocar Motoboy por pedido normal mexe no envio e libera o horário: a vendedora não faz.
    if (editActor.role === "vendedora" && convertMotoboyToNormal === true) {
      res.status(403).json({ error: "FORBIDDEN", message: "Só o admin troca o pedido de Motoboy para normal." });
      return;
    }
    const currentTotal   = Number(current[0].total);
    const currentStatus  = current[0].status;
    const paidAmount     = current[0].paidAmount ? Number(current[0].paidAmount) : null;
    const proofSnapshot = {
      proofUrl: current[0].proofUrl,
      proofUrls: current[0].proofUrls,
    };
    const storeCreditFromEdit = roundOrderMoney(current[0].storeCreditFromEdit);
    const storeCreditWithheldFromEdit = roundOrderMoney(current[0].storeCreditWithheldFromEdit);
    const isPaid         = currentStatus === "paid" || currentStatus === "completed";

    // Fetch catalog products to resolve prices with bulk-discount tiers.
    // Ids atuais entram para a foto do item que saiu na edição.
    const previousProductIds = (Array.isArray(current[0].products) ? current[0].products : [])
      .map((item) => {
        const row = item && typeof item === "object" ? item as Record<string, unknown> : {};
        return String(row.id || "").trim();
      })
      .filter(Boolean);
    const editProductIds = Array.from(new Set([
      ...newProducts.map((p) => String(p?.id || "").trim()),
      ...previousProductIds,
    ].filter(Boolean)));
    let editProductRows = new Map<string, typeof productsTable.$inferSelect>();
    if (editProductIds.length > 0) {
      const rows = await db.select().from(productsTable).where(inArray(productsTable.id, editProductIds));
      editProductRows = new Map(rows.map((row) => [row.id, row]));
    }

    if (limitedEditAddsHiddenProduct({
      isPrimary: isPrimaryEditor,
      previousProductIds,
      incomingIds: newProducts.map((p) => String(p?.id || "")),
      catalog: editProductRows,
    })) {
      res.status(400).json({
        error: "HIDDEN_PRODUCT",
        message: "Este produto está oculto na loja. O admin principal precisa ativar antes de entrar no pedido.",
      });
      return;
    }

    const isChildReshipment = isReshipmentChildOrder(current[0]);
    let parentQtyById: Map<string, number> | null = null;
    if (isChildReshipment) {
      const parentId = String(current[0].parentOrderId || "").trim();
      if (parentId) {
        const parentRows = await db
          .select({ products: ordersTable.products })
          .from(ordersTable)
          .where(eq(ordersTable.id, parentId))
          .limit(1);
        if (parentRows[0]) {
          parentQtyById = qtyByProductId(parseReshipmentProducts(parentRows[0].products));
        }
      }
    }

    // Resolve final products with correct tier prices and the same variant snapshot as checkout.
    const editFlaggedIds = [...editProductRows.values()].filter((row) => row.showPageStock === true).map((row) => row.id);
    const editPageStock = editFlaggedIds.length > 0 ? await loadPageStockViews(editFlaggedIds) : null;
    const ownPageHold = editFlaggedIds.length > 0 ? await openPageStockHeldByOrder(id) : null;
    const editStockLeft = new Map<string, number>();
    const variantErrors: string[] = [];
    const limitedLineDiscounts = isPrimaryEditor
      ? []
      : limitedLineDiscountsForEdit(current[0].products, newProducts);
    const limitedLines = isPrimaryEditor
      ? null
      : classifyLimitedEditLines({
          storedProducts: current[0].products,
          incoming: newProducts,
          catalogIds: new Set(editProductRows.keys()),
        });
    if (limitedLines && !limitedLines.ok) {
      res.status(limitedLines.status).json({ error: limitedLines.error, message: limitedLines.message });
      return;
    }
    const resolvedProducts = newProducts.map((item, lineIndex) => {
      const productId = String(item?.id || "").trim();
      const quantity = Number(item?.quantity) || 0;
      const catalogProduct = editProductRows.get(productId);
      const classified = !catalogProduct && limitedLines?.ok ? limitedLines.lines[lineIndex] : null;
      const storedOffCatalog = classified && classified.source === "stored" ? classified : null;
      const stockKey = productId.toLowerCase();
      let pageAvailable: number | null = null;
      if (catalogProduct?.showPageStock === true && editPageStock) {
        if (!editStockLeft.has(stockKey)) {
          const view = editPageStock.get(catalogProduct.id) ?? editPageStock.get(stockKey);
          editStockLeft.set(stockKey, (view?.available ?? 0) + (ownPageHold?.get(stockKey) ?? 0));
        }
        pageAvailable = editStockLeft.get(stockKey) ?? 0;
      }
      // Catálogo recalcula a faixa. Com a chave ligada, a fatia seguinte vê o que a anterior já consumiu.
      const price = catalogProduct
        ? resolveUnitPriceForQuantity(catalogProduct, quantity, pageAvailable)
        : storedOffCatalog
          ? storedOffCatalog.price
          : isPrimaryEditor
            ? Number(item?.price) || 0
            : 0;
      if (catalogProduct?.showPageStock === true && pageAvailable != null) {
        const used = pageStockRunningTake(catalogProduct, quantity, pageAvailable);
        editStockLeft.set(stockKey, Math.max(0, pageAvailable - used));
      }
      const costPriceRaw = catalogProduct != null ? Number(catalogProduct.costPrice) : Number.NaN;
      const extraQuantity = isChildReshipment
        ? extraQuantityVsParent({ id: productId, quantity }, parentQtyById)
        : undefined;
      const billedQty = isChildReshipment ? Number(extraQuantity) || 0 : quantity;
      const lineDiscount = clampLineDiscount(price, billedQty, orderEditLineDiscountSource({
        isPrimary: isPrimaryEditor,
        bodyLineDiscount: item?.lineDiscount,
        storedLineDiscount: limitedLineDiscounts[lineIndex] ?? 0,
      }));
      const variants = resolveOrderEditLineVariants({
        hasCatalog: Boolean(catalogProduct),
        catalogGroupsRaw: catalogProduct?.variantGroups,
        catalogName: catalogProduct?.name,
        catalogImage: catalogProduct?.image,
        sentName: storedOffCatalog ? storedOffCatalog.name : String(item?.name || "Produto"),
        sentImage: storedOffCatalog ? storedOffCatalog.image : item?.image,
        sentVariants: storedOffCatalog ? storedOffCatalog.selectedVariants : item?.selectedVariants,
      });
      if (!variants.ok) {
        variantErrors.push(variants.message);
        return null;
      }
      return {
        id: productId,
        name: variants.name,
        quantity,
        price,
        image: variants.image,
        ...(variants.selectedVariants.length > 0 ? { selectedVariants: variants.selectedVariants } : {}),
        ...(lineDiscount > 0 ? { lineDiscount } : {}),
        ...(isChildReshipment ? { extraQuantity } : {}),
        ...(Number.isFinite(costPriceRaw) ? { costPrice: costPriceRaw } : {}),
      };
    }).filter((item): item is NonNullable<typeof item> => Boolean(item && item.id && item.quantity > 0));

    if (variantErrors.length > 0) {
      res.status(400).json({ error: "INVALID_VARIANT", message: variantErrors[0] });
      return;
    }

    const computedSubtotal = resolvedProducts.reduce((sum, product) => {
      const billedQty = isChildReshipment
        ? Number(product.extraQuantity) || 0
        : product.quantity;
      return sum + lineNetAmount(product.price, billedQty, product.lineDiscount);
    }, 0);
    const computedShippingCost = Math.max(0, Number(current[0].shippingCost) || 0);
    const computedDiscountAmount = resolveOrderEditDiscount({
      isPrimary: isPrimaryEditor,
      bodyDiscountPresent: discountAmount !== undefined,
      bodyDiscount: discountAmount,
      storedDiscount: current[0].discountAmount,
    });
    const insuranceConfig = await getCheckoutInsuranceConfig();
    const storedPlan = parseInsurancePlan(current[0].insurancePlan, Boolean(current[0].includeInsurance));
    const computedInsurance = resolveCheckoutInsurance({
      ...insuranceConfig,
      includeInsurance: Boolean(current[0].includeInsurance),
      insurancePlan: storedPlan,
      subtotal: computedSubtotal,
      items: resolvedProducts.map((p) => {
        const discount = Number(p.lineDiscount) || 0;
        if (discount <= 0) return { id: p.id, quantity: p.quantity, price: p.price };
        const billedQty = isChildReshipment ? Number(p.extraQuantity) || 0 : p.quantity;
        const net = lineNetAmount(p.price, billedQty, discount);
        const qty = billedQty > 0 ? billedQty : p.quantity;
        return { id: p.id, quantity: qty, price: qty > 0 ? net / qty : 0 };
      }),
    });
    const computedInsuranceAmount = computedInsurance.insuranceAmount;
    const existingCashback = Number(current[0].insuranceCashbackAmount || 0);
    const insuranceSnapshot = computeInsuranceSnapshotForPlan({
      plan: computedInsurance.insurancePlan,
      subtotal: computedSubtotal,
      insuranceAmount: computedInsuranceAmount,
      keepPercent: insuranceConfig.keepPercent,
      cashbackEnabled: insuranceConfig.cashbackEnabled || existingCashback > 0,
    });
    // Pix pela chave da loja: o ajuste de identificação (desconto, com sinal) continua no preço na edição.
    const pixCents = pixUniqueCentsAmount(current[0].pixUniqueCents);
    const editBase = Math.max(0, computedSubtotal + computedShippingCost + computedInsuranceAmount - computedDiscountAmount);
    const total = editBase > 0 ? Math.max(0, Math.round((editBase + pixCents) * 100) / 100) : 0;

    let recordedPaidAmount = paidAmount;
    if (shouldFillMissingPaidAmount({
      paidAmount: recordedPaidAmount,
      isPaidStatus: isPaid,
      storeCreditUsed: current[0].storeCreditUsed != null ? Number(current[0].storeCreditUsed) : null,
    })) {
      recordedPaidAmount = currentTotal;
    }

    const editPlan = planSellerOrderItemEdit({
      actor: editActor,
      currentStatus,
      previousTotal: currentTotal,
      newTotal: total,
      paidAmount: recordedPaidAmount,
      storeCreditFromEdit,
      storeCreditWithheldFromEdit,
      storeCreditUsed: current[0].storeCreditUsed != null ? Number(current[0].storeCreditUsed) : null,
      proofUrl: proofSnapshot.proofUrl,
      proofUrls: proofSnapshot.proofUrls,
    });
    if (!editPlan.allowed) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para esta ação." });
      return;
    }
    const usedNow = current[0].storeCreditUsed != null ? Number(current[0].storeCreditUsed) : 0;
    const priceParts = {
      subtotal: current[0].subtotal != null ? Number(current[0].subtotal) : null,
      shippingCost: current[0].shippingCost != null ? Number(current[0].shippingCost) : null,
      insuranceAmount: current[0].insuranceAmount != null ? Number(current[0].insuranceAmount) : null,
      discountAmount: current[0].discountAmount != null ? Number(current[0].discountAmount) : null,
      pixUniqueCents: current[0].pixUniqueCents ?? null,
    };
    const netEdit = pendingNetEditSettlement({
      merchandiseTotal: total,
      status: currentStatus,
      paidAmount: recordedPaidAmount,
      storeCreditUsed: usedNow,
      storeCreditFromEdit,
      storeCreditWithheldFromEdit,
      total: currentTotal,
      ...priceParts,
      skipWallet: skipWalletCredit === true,
    });
    const surplusPlan = planOrderEditSurplusDisposition({
      newTotal: total,
      paidAmount: recordedPaidAmount,
      storeCreditUsed: usedNow,
      storeCreditFromEdit,
      storeCreditWithheldFromEdit,
      total: currentTotal,
      ...priceParts,
      skipWallet: skipWalletCredit === true,
    });
    const newStatus = netEdit?.status || editPlan.status;
    const storedTotal = netEdit ? netEdit.storedTotal : total;

    const nextAddressCep = address?.cep !== undefined ? String(address.cep || "").trim() || null : undefined;
    const nextAddressStreet = address?.street !== undefined ? String(address.street || "").trim() || null : undefined;
    const nextAddressNumber = address?.number !== undefined ? String(address.number || "").trim() || null : undefined;
    const nextAddressComplement = address?.complement !== undefined ? String(address.complement || "").trim() || null : undefined;
    const nextAddressNeighborhood = address?.neighborhood !== undefined ? String(address.neighborhood || "").trim() || null : undefined;
    const nextAddressCity = address?.city !== undefined ? String(address.city || "").trim() || null : undefined;
    const nextAddressState = address?.state !== undefined ? String(address.state || "").trim() || null : undefined;

    const nextClientPhone = clientPhone !== undefined
      ? String(clientPhone || "").replace(/\D/g, "").trim() || null
      : undefined;
    const normalizedBodyEmail = clientEmail !== undefined
      ? String(clientEmail || "").trim().toLowerCase() || null
      : null;
    const normalizedBodyDocument = clientDocument !== undefined
      ? String(clientDocument || "").replace(/\D/g, "").trim() || null
      : null;
    const contactPlan = resolveOrderEditContactWrite({
      isPrimary: isPrimaryEditor,
      bodyEmailPresent: clientEmail !== undefined,
      bodyDocumentPresent: clientDocument !== undefined,
      bodyEmail: normalizedBodyEmail,
      bodyDocument: normalizedBodyDocument,
      storedEmail: current[0].clientEmail,
      storedDocument: current[0].clientDocument,
    });

    if (nextClientPhone !== undefined && nextClientPhone !== null) {
      if (nextClientPhone.length < 10 || nextClientPhone.length > 13) {
        res.status(400).json({ error: "INVALID_PHONE", message: "Telefone inválido (use DDD + número)." });
        return;
      }
    }
    if (contactPlan.writeEmail !== undefined && contactPlan.writeEmail !== null) {
      if (!contactPlan.writeEmail.includes("@") || contactPlan.writeEmail.length < 5) {
        res.status(400).json({ error: "INVALID_EMAIL", message: "E-mail inválido." });
        return;
      }
    }
    if (contactPlan.writeDocument !== undefined && contactPlan.writeDocument !== null) {
      if (contactPlan.writeDocument.length !== 11 && contactPlan.writeDocument.length !== 14) {
        res.status(400).json({
          error: "INVALID_DOCUMENT",
          message: "CPF/CNPJ inválido (informe 11 ou 14 dígitos).",
        });
        return;
      }
    }

    const convertedShippingType = shippingTypeAfterMotoboyToNormal(
      current[0].shippingType,
      convertMotoboyToNormal === true,
    );

    // Motoboy com Pix só da entrega: o Pix já cobrado (total), o status e o
    // valor pago não mudam; a edição mexe só no saldo que o cliente paga na
    // chegada. Se o pedido novo fica abaixo do Pix já cobrado, ou o admin tira
    // o pedido do Motoboy, o pedido deixa de ser dividido e segue a regra de
    // sempre da edição (sobra para a carteira ou diferença a cobrar).
    const deliveryBalanceOrder = isDeliveryBalanceOrder(current[0]);
    const splitFullPayable = Math.round((total
      - Math.max(0, Number(current[0].storeCreditUsed || 0))
      - Math.max(0, Number(current[0].affiliateCreditUsed || 0))) * 100) / 100;
    const keptDeliveryBalance = deliveryBalanceOrder && !convertedShippingType
      ? deliveryBalanceAfterEdit({ fullPayable: splitFullPayable, pixPortion: currentTotal })
      : null;
    const keepSplit = keptDeliveryBalance != null;
    const clearSplit = deliveryBalanceOrder && !keepSplit;
    if (clearSplit && !isPaid) {
      // O Pix da entrega já foi gerado com esse valor; mudar o total deixaria
      // o QR do cliente cobrando um valor que o pedido não tem mais.
      res.status(400).json({
        error: "DELIVERY_BALANCE_ORDER_UNPAID",
        message: "Pedido Motoboy com Pix só da entrega ainda sem pagamento: não dá para tirar do Motoboy nem baixar abaixo do Pix da entrega. Cancele e faça um pedido novo, ou espere o Pix ser pago.",
      });
      return;
    }

    const updates: Partial<typeof ordersTable.$inferInsert> = {
      products: resolvedProducts,
      subtotal: String(computedSubtotal),
      insuranceAmount: String(computedInsuranceAmount),
      insuranceKeepAmount: String(insuranceSnapshot.keepAmount),
      insuranceCashbackAmount: String(insuranceSnapshot.cashbackAmount),
      total: String(storedTotal),
      status: newStatus,
      updatedAt: new Date(),
    };
    if (convertedShippingType) updates.shippingType = convertedShippingType;
    if (clearSplit) updates.amountDueOnDelivery = null;

    if (nextAddressCep !== undefined) updates.addressCep = nextAddressCep;
    if (nextAddressStreet !== undefined) updates.addressStreet = nextAddressStreet;
    if (nextAddressNumber !== undefined) updates.addressNumber = nextAddressNumber;
    if (nextAddressComplement !== undefined) updates.addressComplement = nextAddressComplement;
    if (nextAddressNeighborhood !== undefined) updates.addressNeighborhood = nextAddressNeighborhood;
    if (nextAddressCity !== undefined) updates.addressCity = nextAddressCity;
    if (nextAddressState !== undefined) updates.addressState = nextAddressState;
    if (typeof nextClientPhone === "string") updates.clientPhone = nextClientPhone;
    if (isPrimaryEditor) updates.discountAmount = String(computedDiscountAmount);
    if (typeof contactPlan.writeEmail === "string") updates.clientEmail = contactPlan.writeEmail;
    if (typeof contactPlan.writeDocument === "string") updates.clientDocument = contactPlan.writeDocument;
    if (recordedPaidAmount != null && recordedPaidAmount > 0 && paidAmount == null) {
      updates.paidAmount = String(recordedPaidAmount);
    }

    let settledEmail = current[0].clientEmail;
    let settledDocument = current[0].clientDocument;
    const willCredit = false;
    const creditUserId = String(current[0].userId || "").trim() || null;

    let walletCredit: Awaited<ReturnType<typeof creditOrderEditSurplus>> = {
      credited: 0,
      skipped: null,
      balance: null,
      userId: null,
    };
    let lockedPlan: ReturnType<typeof recomputeLockedOrderEdit> | null = null;
    let settledStatus = newStatus;
    if (keepSplit) {
      // Pedido dividido: grava só se o Pix, o status e o saldo ainda são os
      // que foram lidos; senão volta 409 e nada muda.
      const splitPatch: Partial<typeof ordersTable.$inferInsert> = {
        ...updates,
        amountDueOnDelivery: String(keptDeliveryBalance),
      };
      delete splitPatch.total;
      delete splitPatch.status;
      delete splitPatch.paidAmount;
      // Trava a linha e confere antes de gravar (o MySQL conta só linhas que
      // mudaram, então uma edição sem mudança não pode virar conflito).
      const splitWrite = await db.transaction(async (tx) => {
        await lockOrderForWallet(tx, id);
        const [locked] = await tx.select({
          total: ordersTable.total,
          status: ordersTable.status,
          amountDueOnDelivery: ordersTable.amountDueOnDelivery,
        }).from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
        if (
          !locked
          || Math.round(Number(locked.total) * 100) !== Math.round(currentTotal * 100)
          || locked.status !== currentStatus
          || !isDeliveryBalanceOrder(locked)
        ) {
          return "changed" as const;
        }
        await tx.update(ordersTable).set(splitPatch).where(buildAdminOrderWhere(id, adminScope));
        return "ok" as const;
      });
      if (splitWrite !== "ok") {
        res.status(409).json({
          error: "ORDER_CHANGED",
          message: "O pedido mudou enquanto você editava. Abra de novo e tente outra vez.",
        });
        return;
      }
      settledStatus = currentStatus;
    } else {
      try {
        walletCredit = await saveOrderEditWithSurplus<StoreCreditTx>({
          transaction: (fn) => db.transaction(fn),
          expectedCredit: () => (lockedPlan?.willCredit ? lockedPlan.surplus.walletCredit : 0),
          writeOrder: async (tx) => {
            await lockOrderForWallet(tx, id);
            const [locked] = await tx.select().from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
            if (!locked) throw new Error("ORDER_NOT_FOUND");
            settledEmail = locked.clientEmail;
            settledDocument = locked.clientDocument;
            const lockedDiscount = resolveOrderEditDiscount({
              isPrimary: isPrimaryEditor,
              bodyDiscountPresent: discountAmount !== undefined,
              bodyDiscount: discountAmount,
              storedDiscount: locked.discountAmount,
            });
            const lockedBase = Math.max(0, computedSubtotal + computedShippingCost + computedInsuranceAmount - lockedDiscount);
            const lockedMerchandise = lockedBase > 0
              ? Math.max(0, Math.round((lockedBase + pixUniqueCentsAmount(locked.pixUniqueCents)) * 100) / 100)
              : 0;
            lockedPlan = recomputeLockedOrderEdit({
              merchandiseTotal: lockedMerchandise,
              skipWallet: skipWalletCredit === true,
              actor: editActor,
              row: {
                status: locked.status,
                total: Number(locked.total),
                paidAmount: locked.paidAmount != null ? Number(locked.paidAmount) : null,
                storeCreditUsed: locked.storeCreditUsed != null ? Number(locked.storeCreditUsed) : null,
                storeCreditFromEdit: locked.storeCreditFromEdit != null ? Number(locked.storeCreditFromEdit) : null,
                storeCreditWithheldFromEdit: locked.storeCreditWithheldFromEdit != null ? Number(locked.storeCreditWithheldFromEdit) : null,
                subtotal: locked.subtotal != null ? Number(locked.subtotal) : null,
                shippingCost: locked.shippingCost != null ? Number(locked.shippingCost) : null,
                insuranceAmount: locked.insuranceAmount != null ? Number(locked.insuranceAmount) : null,
                discountAmount: locked.discountAmount != null ? Number(locked.discountAmount) : null,
                pixUniqueCents: locked.pixUniqueCents ?? null,
                proofUrl: locked.proofUrl,
                proofUrls: locked.proofUrls,
                editDifferenceOpen: locked.editDifferenceOpen,
                shopeeWalletCreditedAt: locked.shopeeWalletCreditedAt,
                shopeeSurplusQueuedAt: locked.shopeeSurplusQueuedAt,
                shopeeReturnedAmount: locked.shopeeReturnedAmount != null ? Number(locked.shopeeReturnedAmount) : null,
                surplusPendingReturn: locked.surplusPendingReturn != null ? Number(locked.surplusPendingReturn) : 0,
              },
            });
            settledStatus = lockedPlan.status;
            const pendingAfter = roundOrderMoney(lockedPlan.surplus.pendingAfter);
            const pendingNow = roundOrderMoney(locked.surplusPendingReturn);
            const freeze = nextSurplusCreditFreeze({
              pendingBefore: locked.surplusPendingReturn,
              pendingAfter,
              frozen: {
                userId: locked.surplusCreditUserId,
                email: locked.surplusCreditEmail,
                document: locked.surplusCreditDocument,
              },
              stored: {
                userId: locked.userId,
                email: locked.clientEmail,
                document: locked.clientDocument,
              },
            });
            const orderPatch = {
              ...updates,
              discountAmount: isPrimaryEditor ? lockedDiscount.toFixed(2) : updates.discountAmount,
              total: String(lockedPlan.storedTotal),
              status: lockedPlan.status,
              surplusPendingReturn: pendingAfter.toFixed(2),
            };
            if (!isPrimaryEditor) delete orderPatch.discountAmount;
            if (freeze) {
              orderPatch.surplusCreditUserId = freeze.userId;
              orderPatch.surplusCreditEmail = freeze.email;
              orderPatch.surplusCreditDocument = freeze.document;
            }
            if (lockedPlan.recordPaidAmount != null) {
              orderPatch.paidAmount = lockedPlan.recordPaidAmount.toFixed(2);
            } else {
              delete orderPatch.paidAmount;
            }
            orderPatch.editDifferenceOpen = lockedPlan.editDifferenceOpen;
            const wrote = await tx.update(ordersTable).set(orderPatch).where(and(
              buildAdminOrderWhere(id, adminScope),
              eq(ordersTable.surplusPendingReturn, locked.surplusPendingReturn ?? "0.00"),
            ));
            if (mysqlAffectedRows(wrote) !== 1) throw new Error("SURPLUS_RACE");
            if (lockedPlan.surplus.pendingConsumed > 0.01) {
              await tx.insert(orderActivityTable).values({
                orderId: id,
                type: "edit",
                label: "Consumiu sobra pendente",
                actorType: "admin",
                actorName: String(req.adminSession?.username || "").trim() || "admin",
                detail: `R$ ${lockedPlan.surplus.pendingConsumed.toFixed(2)} da sobra pendente cobriu o aumento. Diferença em aberto: R$ ${lockedPlan.surplus.openDifference.toFixed(2)}`,
              });
            }
          },
          creditSurplus: (tx) => {
            const ready = lockedPlan;
            if (!ready) throw new Error("ORDER_NOT_FOUND");
            return creditOrderEditSurplus({
              id,
              userId: creditUserId,
              clientEmail: settledEmail,
              clientDocument: settledDocument,
              storeCreditFromEdit: ready.storeCreditFromEdit,
              storeCreditWithheldFromEdit: ready.storeCreditWithheldFromEdit,
              storeCreditUsed: ready.storeCreditUsed,
              skipWallet: skipWalletCredit === true,
              status: ready.status,
              plan: ready.surplus,
              tx,
            });
          },
        });
      } catch (err) {
        if (err instanceof WalletCreditFailed) {
          res.status(409).json({
            error: "WALLET_CREDIT_FAILED",
            message: "Não foi possível devolver o crédito na carteira. A edição não foi salva.",
          });
          return;
        }
        if (err instanceof Error && err.message === "SURPLUS_RACE") {
          res.status(409).json({
            error: "SURPLUS_RACE",
            message: "O pedido mudou. Atualize a tela e tente de novo.",
          });
          return;
        }
        throw err;
      }
    }

    await syncPageStockReservationsToLines(id, resolvedProducts);

    if (!isPaid && (settledStatus === "paid" || settledStatus === "completed")) {
      await scheduleFilmagemPaidNotice(id);
    }

    try {
      await syncOrderShipmentItems(id, resolvedProducts);
    } catch (err) {
      console.warn("[edit-order] shipment items sync failed", id, err);
    }

    if (convertedShippingType) {
      await db.update(motoboyBookingsTable)
        .set({ isReleased: true, orderId: null })
        .where(eq(motoboyBookingsTable.orderId, id));
      if (settledStatus === "paid" || settledStatus === "completed") {
        void allocateShippingSlot(id);
      }
    }

    const updated = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    if (!updated[0]) { res.status(404).json({ error: "NOT_FOUND" }); return; }

    broadcastNotification({ type: "order_updated", data: { id } });
    const walletNote = walletCredit.credited > 0
      ? ` · carteira +${walletCredit.credited.toFixed(2)}`
      : walletCredit.skipped === "no_account"
        ? " · reducao sem conta (carteira nao creditada)"
        : walletCredit.skipped === "admin_skipped"
          ? " · reducao sem carteira"
          : "";
    const catalogImageById = new Map(
      Array.from(editProductRows.entries()).map(([productId, row]) => [productId, snapshotProductImage(row.image)] as const),
    );
    const withCatalogImage = (line: OrderEditProductLine): OrderEditProductLine => {
      const productId = String(line.id || "").trim();
      return {
        ...line,
        image: snapshotProductImage(line.image) || catalogImageById.get(productId) || null,
      };
    };
    const beforeLines = (Array.isArray(current[0].products) ? current[0].products : []).map((item) => {
      const row = item && typeof item === "object" ? item as Record<string, unknown> : {};
      return withCatalogImage({
        id: String(row.id || ""),
        name: String(row.name || "Produto"),
        quantity: Number(row.quantity) || 0,
        image: row.image,
      });
    });
    const changedProducts = diffEditedOrderProducts(
      beforeLines,
      resolvedProducts.map((product) => withCatalogImage(product)),
    );
    await recordOrderActivity({
      orderId: id,
      type: "edit",
      label: "Editou o pedido",
      actorType: "admin",
      actorName: String(req.adminSession?.username || "").trim() || "admin",
      detail: `Total ${currentTotal.toFixed(2)} → ${Number(updated[0].total).toFixed(2)}${keepSplit ? ` · na entrega ${orderDueOnDelivery(current[0]).toFixed(2)} → ${orderDueOnDelivery(updated[0]).toFixed(2)}` : ""}${clearSplit ? " · deixou de ser Pix só da entrega" : ""}${convertedShippingType ? " · frete Motoboy → pedido normal" : ""}${walletNote}${resolvedProducts.some((p) => Number(p.lineDiscount) > 0) ? ` · desconto item: ${resolvedProducts.filter((p) => Number(p.lineDiscount) > 0).map((p) => `${p.name} -${Number(p.lineDiscount).toFixed(2)}`).join(", ")}` : ""}`,
      meta: changedProducts.length > 0 ? { products: changedProducts } : null,
    });
    queueReportanaOrderSync(id);
    res.json({ ok: true, order: mapOrder(updated[0]), walletCredit });
  } catch (err) {
    console.error("Edit order error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao editar pedido." });
  }
});

// ---------------------------------------------------------------------------
// POST /api/admin/orders/:id/surplus-return  (admin principal)
// Envia a sobra pendente para a carteira ou marca como devolvida por fora.
// ---------------------------------------------------------------------------
router.post("/admin/orders/:id/surplus-return", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const scope = getAdminScope(req);
    if (!scope?.isPrimary) {
      res.status(403).json({ error: "PRIMARY_REQUIRED", message: "Só o admin principal pode devolver a sobra." });
      return;
    }
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const body = (req.body || {}) as { mode?: string; amount?: number };
    const mode = body.mode === "outside" ? "outside" : "send";
    const outcome = await db.transaction(async (tx) => {
      await lockOrderForWallet(tx, id);
      const [locked] = await tx.select().from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
      if (!locked) return { error: "NOT_FOUND" as const };
      const plan = planSurplusPayout({ pending: locked.surplusPendingReturn, amount: body.amount });
      if (!plan.ok) return { error: "NO_SURPLUS" as const };
      const target = surplusCreditTarget({
        frozen: {
          userId: locked.surplusCreditUserId,
          email: locked.surplusCreditEmail,
          document: locked.surplusCreditDocument,
        },
        stored: {
          userId: locked.userId,
          email: locked.clientEmail,
          document: locked.clientDocument,
        },
      });
      let userId: string | null = null;
      if (mode === "send") {
        userId = await resolveCustomerUserIdForOrder({
          userId: target.userId,
          clientEmail: target.email,
          clientDocument: target.document,
        }, tx);
        if (!userId) return { error: "NO_ACCOUNT" as const };
        await applyStoreCredit({
          userId,
          amount: plan.amount,
          type: "order_edit_surplus",
          orderId: id,
          note: `Sobra devolvida do pedido ${id}`,
          accumulate: true,
        }, tx);
      }
      const returned = surplusPayoutReturnPatch({
        mode,
        amount: plan.amount,
        storeCreditFromEdit: roundOrderMoney(locked.storeCreditFromEdit),
        storeCreditWithheldFromEdit: roundOrderMoney(locked.storeCreditWithheldFromEdit),
      });
      const freeze = nextSurplusCreditFreeze({
        pendingBefore: locked.surplusPendingReturn,
        pendingAfter: plan.pendingAfter,
        frozen: {
          userId: locked.surplusCreditUserId,
          email: locked.surplusCreditEmail,
          document: locked.surplusCreditDocument,
        },
        stored: target,
      });
      const who = String(req.adminSession?.username || scope.username || "").trim() || "admin";
      const wrote = await tx.update(ordersTable).set({
        surplusPendingReturn: plan.pendingAfter.toFixed(2),
        storeCreditFromEdit: returned.storeCreditFromEdit.toFixed(2),
        storeCreditWithheldFromEdit: returned.storeCreditWithheldFromEdit.toFixed(2),
        ...(freeze ? {
          surplusCreditUserId: freeze.userId,
          surplusCreditEmail: freeze.email,
          surplusCreditDocument: freeze.document,
        } : {}),
        updatedAt: new Date(),
      }).where(and(
        eq(ordersTable.id, id),
        eq(ordersTable.surplusPendingReturn, locked.surplusPendingReturn ?? "0.00"),
      ));
      if (mysqlAffectedRows(wrote) !== 1) throw new Error("SURPLUS_RACE");
      await tx.insert(orderActivityTable).values({
        orderId: id,
        type: "surplus_return",
        label: mode === "send" ? "Enviou a sobra para a carteira" : "Marcou a sobra como devolvida por fora",
        actorType: "admin",
        actorName: who,
        detail: `R$ ${plan.amount.toFixed(2)} por ${who}. Destino: dados gravados do pedido, não o corpo da edição.`,
      });
      return { error: null, amount: plan.amount, pendingAfter: plan.pendingAfter, userId };
    });
    if (outcome.error === "NOT_FOUND") {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    if (outcome.error === "NO_ACCOUNT") {
      res.status(409).json({ error: "NO_ACCOUNT", message: "Este pedido não tem conta de cliente para receber a sobra." });
      return;
    }
    if (outcome.error) {
      res.status(409).json({ error: "NO_SURPLUS", message: "Não há sobra pendente nesse valor." });
      return;
    }
    const [saved] = await db.select().from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
    res.json({ ok: true, amount: outcome.amount, pending: outcome.pendingAfter, order: saved ? mapOrder(saved) : null });
  } catch (err) {
    console.error("Surplus return error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Não foi possível devolver a sobra." });
  }
});

// ---------------------------------------------------------------------------
// POST /api/admin/orders/:id/difference-charge  (protected, full-access only)
// ---------------------------------------------------------------------------
router.post("/admin/orders/:id/difference-charge", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const { description } = req.body as { description?: string };

    const orders = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    if (!orders[0]) { res.status(404).json({ error: "NOT_FOUND" }); return; }
    const order = orders[0];
    const due = openEditBalance(coverageInputFromOrderRow(order));
    if (due <= 0.01) {
      res.status(409).json({ error: "NO_OPEN_DIFFERENCE", message: "Não há diferença em aberto neste pedido." });
      return;
    }

    const chargeId = crypto.randomBytes(8).toString("hex");
    const gatewayProvider = await getChannelPixGateway("store");
    const identifier = genIdentifier();
    const webhookSecret = String(process.env.WEBHOOK_SHARED_SECRET || "").trim();
    const callbackBase = buildCallbackUrl(req as never, "/webhook/pix");
    const callbackUrl = webhookSecret
      ? `${callbackBase}${callbackBase.includes("?") ? "&" : "?"}whsec=${encodeURIComponent(webhookSecret)}`
      : callbackBase;
    const desc = description || `Diferença pedido #${id}`;

    const gatewayData = await createPixChargeWithProvider({
      identifier,
      amount: due,
      provider: gatewayProvider,
      client: { name: order.clientName, email: order.clientEmail, phone: order.clientPhone, document: order.clientDocument },
      metadata: { chargeId, description: desc },
      callbackUrl,
    });

    await rememberIssuedPixTransaction(gatewayData.transactionId);
    await db.insert(customChargesTable).values({
      id: chargeId,
      orderId: id,
      clientName: order.clientName,
      clientEmail: order.clientEmail,
      clientPhone: order.clientPhone,
      clientDocument: order.clientDocument,
      addressCep: order.addressCep,
      addressStreet: order.addressStreet,
      addressNumber: order.addressNumber,
      addressComplement: order.addressComplement,
      addressNeighborhood: order.addressNeighborhood,
      addressCity: order.addressCity,
      addressState: order.addressState,
      description: desc,
      sellerCode: order.sellerCode,
      amount: due.toFixed(2),
      status: "awaiting_payment",
      transactionId: gatewayData.transactionId,
      pixSecretBound: pixSecretBoundColumn(),
    });

    const expiresAt = new Date(Date.now() + PIX_DURATION_MS).toISOString();
    recordAdminActivity(req, id, "difference_charge", "Criou cobrança de diferença", `R$ ${due.toFixed(2)}`);
    res.json({
      id: chargeId,
      transactionId: gatewayData.transactionId,
      gatewayProvider: gatewayData.gatewayProvider || gatewayProvider,
      pixCode: gatewayData.pix?.code || "",
      pixBase64: gatewayData.pix?.base64 || "",
      pixImage: gatewayData.pix?.image || "",
      expiresAt,
    });
  } catch (err) {
    console.error("Diff PIX error:", err);
    res.status(400).json({ error: "GATEWAY_ERROR", message: "Não foi possível gerar o PIX da diferença." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/export  (protected)
// ---------------------------------------------------------------------------
router.get("/admin/export", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    const { dateFrom, dateTo, status, paymentMethod, sellerCode, whatsappGroup } = req.query as Record<string, string>;

    // São Paulo = UTC-3: midnight SP = 03:00 UTC; end-of-day SP 23:59:59 = next day 02:59:59 UTC
    const SP_OFFSET_MS = 3 * 60 * 60 * 1000;
    const conditions = [];
    if (dateFrom) {
      const from = new Date(dateFrom + "T00:00:00.000Z");
      from.setTime(from.getTime() + SP_OFFSET_MS);
      conditions.push(gte(ordersTable.createdAt, from));
    }
    if (dateTo) {
      const to = new Date(dateTo + "T23:59:59.999Z");
      to.setTime(to.getTime() + SP_OFFSET_MS);
      conditions.push(lte(ordersTable.createdAt, to));
    }
    if (status && status !== "all") {
      if (status === "paid") conditions.push(inArray(ordersTable.status, ["paid", "completed"]));
      else conditions.push(eq(ordersTable.status, status));
    }
    if (paymentMethod && paymentMethod !== "all") conditions.push(eq(ordersTable.paymentMethod, paymentMethod));
    if (whatsappGroup && whatsappGroup !== "all") conditions.push(eq(ordersTable.whatsappGroup, whatsappGroup));
    if (!adminScope.hasGlobalAccess) {
      if (sellerCode && sellerCode !== "all" && sellerCode !== adminScope.sellerCode) {
        res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para acessar outro seller." });
        return;
      }
      conditions.push(eq(ordersTable.sellerCode, adminScope.sellerCode!));
    } else if (sellerCode && sellerCode !== "all") {
      conditions.push(eq(ordersTable.sellerCode, sellerCode));
    }

    const orders = await db
      .select()
      .from(ordersTable)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(ordersTable.createdAt));

    const cols = [
      "ID", "Data", "Vendedor", "Cliente", "Email", "Telefone", "CPF",
      "CEP", "Rua", "Número", "Bairro", "Cidade", "Estado",
      "Pagamento", "Parcelamento", "Frete", "Seguro",
      "Subtotal", "Frete (R$)", "Seguro (R$)", "Cupom", "Desconto (R$)", "Total",
      "Status", "Transação PIX", "Produtos",
    ];
    const header = cols.map(csvField).join(";");

    const rows = orders.map((o) => {
      const products = (o.products as Array<{ name: string; quantity: number; price: number }>)
        .map((p) => `${p.quantity}x ${p.name}`).join(" | ");

      return [
        o.id,
        o.createdAt?.toLocaleString("pt-BR") ?? "",
        o.sellerCode || "",
        o.clientName,
        o.clientEmail,
        o.clientPhone,
        o.clientDocument,
        o.addressCep ?? "",
        o.addressStreet ?? "",
        o.addressNumber ?? "",
        o.addressNeighborhood ?? "",
        o.addressCity ?? "",
        o.addressState ?? "",
        o.paymentMethod === "card_simulation" ? "Cartão (simulação)" : "PIX",
        o.cardInstallments ? `${o.cardInstallments}x` : "",
        o.shippingType,
        o.includeInsurance ? "Sim" : "Não",
        o.subtotal,
        o.shippingCost,
        o.insuranceAmount,
        o.couponCode ?? "",
        o.discountAmount ?? "0",
        o.total,
        o.status,
        o.transactionId ?? "",
        products,
      ].map(csvField).join(";");
    });

    const csv = [header, ...rows].join("\r\n");

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="pedidos-${Date.now()}.csv"`);
    res.send("\uFEFF" + csv);
  } catch (err) {
    console.error("Export error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao exportar." });
  }
});

async function enrichOrdersWithProductImages<T extends { products?: Array<{ id?: string; image?: string | null }> }>(
  orders: T[],
): Promise<T[]> {
  const missingIds = new Set<string>();
  for (const order of orders) {
    for (const product of order.products || []) {
      const id = String(product?.id || "").trim();
      const image = String(product?.image || "").trim();
      if (id && !image) missingIds.add(id);
    }
  }
  if (missingIds.size === 0) return orders;

  const rows = await db
    .select({ id: productsTable.id, image: productsTable.image })
    .from(productsTable)
    .where(inArray(productsTable.id, Array.from(missingIds)));
  const imageById = new Map(
    rows.map((row) => [row.id, String(row.image || "").trim() || null] as const),
  );

  return orders.map((order) => ({
    ...order,
    products: (order.products || []).map((product) => {
      const id = String(product?.id || "").trim();
      const existing = String(product?.image || "").trim();
      if (existing || !id) return product;
      const fromCatalog = imageById.get(id);
      return fromCatalog ? { ...product, image: fromCatalog } : product;
    }),
  }));
}

async function loadMotoboyBookingMap(orderIds: string[]): Promise<Map<string, { slotDate: string; slotTime: string; intervalHours: number }>> {
  const map = new Map<string, { slotDate: string; slotTime: string; intervalHours: number }>();
  const ids = Array.from(new Set(orderIds.map((id) => String(id || "").trim()).filter(Boolean)));
  if (ids.length === 0) return map;

  const rows = await db
    .select({
      orderId: motoboyBookingsTable.orderId,
      slotDate: motoboyBookingsTable.slotDate,
      slotTime: motoboyBookingsTable.slotTime,
      intervalHours: motoboyBookingsTable.intervalHours,
      isReleased: motoboyBookingsTable.isReleased,
      createdAt: motoboyBookingsTable.createdAt,
    })
    .from(motoboyBookingsTable)
    .where(inArray(motoboyBookingsTable.orderId, ids));

  rows.sort((a, b) => {
    if (a.isReleased !== b.isReleased) return a.isReleased ? 1 : -1;
    return (b.createdAt?.getTime?.() ?? 0) - (a.createdAt?.getTime?.() ?? 0);
  });

  for (const row of rows) {
    const oid = String(row.orderId || "").trim();
    if (!oid || map.has(oid)) continue;
    map.set(oid, { slotDate: row.slotDate, slotTime: row.slotTime, intervalHours: row.intervalHours });
  }
  return map;
}

function mapOrder(o: typeof ordersTable.$inferSelect) {
  const proofUrls = listPaymentProofs(o.proofUrl, o.proofUrls);

  let products: Array<{ id: string; name: string; quantity: number; price: number; costPrice?: number; extraQuantity?: number; image?: string | null }> = [];
  if (Array.isArray(o.products)) {
    products = o.products as Array<{ id: string; name: string; quantity: number; price: number; costPrice?: number; extraQuantity?: number; image?: string | null }>;
  } else if (typeof o.products === "string") {
    try {
      const parsed = JSON.parse(o.products);
      if (Array.isArray(parsed)) {
        products = parsed as Array<{ id: string; name: string; quantity: number; price: number; costPrice?: number; extraQuantity?: number; image?: string | null }>;
      }
    } catch {
      products = [];
    }
  }

  return {
    id:                  o.id,
    orderNumber:         o.orderNumber ?? null,
    parentOrderId:       o.parentOrderId ?? null,
    clientName:          o.clientName,
    clientEmail:         o.clientEmail,
    clientPhone:         o.clientPhone,
    clientDocument:      o.clientDocument,
    addressCep:          o.addressCep,
    addressStreet:       o.addressStreet,
    addressNumber:       o.addressNumber,
    addressComplement:   o.addressComplement,
    addressNeighborhood: o.addressNeighborhood,
    addressCity:         o.addressCity,
    addressState:        o.addressState,
    products,
    shippingType:        o.shippingType,
    includeInsurance:    o.includeInsurance,
    insurancePlan:       parseInsurancePlan(o.insurancePlan, Boolean(o.includeInsurance)),
    subtotal:            Number(o.subtotal),
    shippingCost:        Number(o.shippingCost),
    insuranceAmount:     Number(o.insuranceAmount),
    insuranceKeepAmount: o.insuranceKeepAmount != null ? Number(o.insuranceKeepAmount) : 0,
    insuranceCashbackAmount: o.insuranceCashbackAmount != null ? Number(o.insuranceCashbackAmount) : 0,
    insuranceClaimStatus: o.insuranceClaimStatus || "none",
    insuranceReshipCount: Number(o.insuranceReshipCount || 0),
    insuranceCashbackGranted: !!o.insuranceCashbackGranted,
    insurancePixRefundDone: !!o.insurancePixRefundDone,
    storeCreditUsed:     o.storeCreditUsed ? Number(o.storeCreditUsed) : null,
    storeCreditFromEdit: o.storeCreditFromEdit ? Number(o.storeCreditFromEdit) : 0,
    storeCreditWithheldFromEdit: o.storeCreditWithheldFromEdit ? Number(o.storeCreditWithheldFromEdit) : 0,
    editDifferenceOpen: Boolean(o.editDifferenceOpen),
    surplusPendingReturn: o.surplusPendingReturn != null ? Number(o.surplusPendingReturn) : 0,
    total:               Number(o.total),
    // Motoboy com Pix só da entrega: o total é o Pix; isto o cliente paga na chegada.
    amountDueOnDelivery: o.amountDueOnDelivery != null ? Number(o.amountDueOnDelivery) : null,
    status:              o.status,
    paymentMethod:       o.paymentMethod || "pix",
    whatsappGroup:       o.whatsappGroup ?? null,
    cardInstallments:    o.cardInstallments,
    proofUrl:            o.proofUrl,
    proofUrls,
    transactionId:       o.transactionId,
    sellerCode:             o.sellerCode,
    sellerCommissionRateSnapshot: o.sellerCommissionRateSnapshot ? Number(o.sellerCommissionRateSnapshot) : null,
    sellerCommissionBatchId: o.sellerCommissionBatchId ?? null,
    sellerCommissionPaidAt: o.sellerCommissionPaidAt?.toISOString?.() ?? null,
    couponCode:             o.couponCode,
    discountAmount:         o.discountAmount ? Number(o.discountAmount) : null,
    affiliateCreditUsed:    o.affiliateCreditUsed ? Number(o.affiliateCreditUsed) : null,
    observation:            o.observation,
    observationVisibleToCustomer: isObservationVisibleToCustomer(o.observationVisibleToCustomer),
    cardInstallmentsActual: o.cardInstallmentsActual,
    cardInstallmentValue:   o.cardInstallmentValue ? Number(o.cardInstallmentValue) : null,
    cardTotalActual:        o.cardTotalActual ? Number(o.cardTotalActual) : null,
    paidAmount:             o.paidAmount ? Number(o.paidAmount) : null,
    createdAt:              o.createdAt?.toISOString() ?? new Date().toISOString(),
    purchaseIp:             o.purchaseIp,
    ipCity:                 o.ipCity ?? null,
    ipRegion:               o.ipRegion ?? null,
    ipIsp:                  o.ipIsp ?? null,
    ipIsProxy:              o.ipIsProxy ?? null,
    isPrioridade:           !!(o as any).isPrioridade,
    clientDataCorrectedAt:  o.clientDataCorrectedAt?.toISOString?.() ?? null,
    enviado:                !!o.enviado,
    shippingVia:            String((o as { shippingVia?: string | null }).shippingVia || "").trim().toLowerCase() === "shopee" ? "shopee" : null,
    shippingForecastDate:   String((o as { shippingForecastDate?: string | null }).shippingForecastDate || "").trim().slice(0, 10) || null,
    aguardandoEstoque:      !!(o as { aguardandoEstoque?: boolean }).aguardandoEstoque,
    enviadoAt:              (o as { enviadoAt?: Date | null }).enviadoAt?.toISOString?.()
      ?? (o as { enviadoAt?: string | null }).enviadoAt
      ?? null,
    updatedAt:              o.updatedAt?.toISOString?.() ?? null,
    inventoryPool:          parseInventoryPool((o as any).inventoryPool),
    inventoryReserved:      !!(o as any).inventoryReserved,
    trackingCode:           o.trackingCode ?? null,
    trackingLabelUrl:       o.trackingLabelUrl ?? null,
    trackingLabelText:      o.trackingLabelText ?? null,
    trackingDetectedName:   o.trackingDetectedName ?? null,
    trackingDetectedAddress:o.trackingDetectedAddress ?? null,
    envioecomShipmentId:    (o as any).envioecomShipmentId ?? null,
    envioecomBarcode:       (o as any).envioecomBarcode ?? null,
    envioecomTrackingKey:   (o as any).envioecomTrackingKey ?? null,
    envioecomDeliveryMode:  (o as any).envioecomDeliveryMode ?? null,
    envioecomStatus:        (o as any).envioecomStatus ?? null,
    envioecomStatusUpdatedAt: (o as any).envioecomStatusUpdatedAt?.toISOString?.() ?? null,
    envioecomStatusHistory: Array.isArray((o as any).envioecomStatusHistory)
      ? (o as any).envioecomStatusHistory
      : [],
    envioecomLabelUrl:      (o as any).envioecomLabelUrl ?? null,
    envioecomFreightCost:   (o as any).envioecomFreightCost != null ? Number((o as any).envioecomFreightCost) : null,
    envioecomAccountId:     (o as any).envioecomAccountId ?? null,
    superfreteOrderId:      (o as any).superfreteOrderId ?? null,
    superfreteStatus:       (o as any).superfreteStatus ?? null,
    superfreteTracking:     (o as any).superfreteTracking ?? null,
    superfreteLabelUrl:     (o as any).superfreteLabelUrl ?? null,
    superfreteFreightCost:  (o as any).superfreteFreightCost != null ? Number((o as any).superfreteFreightCost) : null,
    superfreteServiceId:    (o as any).superfreteServiceId ?? null,
    superfreteAccountId:    (o as any).superfreteAccountId ?? null,
    bankDepositMatchStatus: (o as any).bankDepositMatchStatus ?? null,
    bankDepositFitid:       (o as any).bankDepositFitid ?? null,
    bankDepositAmount:      (o as any).bankDepositAmount != null ? Number((o as any).bankDepositAmount) : null,
    bankDepositPayerName:   (o as any).bankDepositPayerName ?? null,
    bankDepositPostedAt:    (o as any).bankDepositPostedAt ?? null,
    bankDepositMatchedAt:   (o as any).bankDepositMatchedAt?.toISOString?.() ?? null,
    shopeeRouteRequestedAt: o.shopeeRouteRequestedAt?.toISOString?.() ?? null,
    shopeeOrderId:          String(o.shopeeOrderId || "").trim() || null,
    shopeeRouteReviewReason: String(o.shopeeRouteReviewReason || "").trim() || null,
    shopeeWalletCreditedAt: o.shopeeWalletCreditedAt?.toISOString?.() ?? null,
  };
}

function mapOrderForCustomer(o: typeof ordersTable.$inferSelect) {
  const mapped = mapOrder(o);
  const {
    observationVisibleToCustomer: _flag,
    aguardandoEstoque: _park,
    shippingVia: _via,
    shopeeRouteRequestedAt: _shopeeAt,
    shopeeOrderId: _shopeeId,
    shopeeRouteReviewReason: _shopeeReview,
    shopeeWalletCreditedAt: _shopeeCredit,
    ...rest
  } = mapped;
  return {
    ...rest,
    observation: customerVisibleObservation({
      observation: mapped.observation,
      observationVisibleToCustomer: mapped.observationVisibleToCustomer,
    }),
  };
}

async function attachReshipmentExtraQuantities<T extends {
  id: string;
  parentOrderId?: string | null;
  shippingType?: string | null;
  observation?: string | null;
  products: Array<{
    id: string;
    name: string;
    quantity: number;
    price: number;
    costPrice?: number;
    extraQuantity?: number;
    image?: string | null;
  }>;
}>(orders: T[]): Promise<T[]> {
  const parentIds = Array.from(
    new Set(
      orders
        .filter((order) => isReshipmentChildOrder(order))
        .map((order) => String(order.parentOrderId || "").trim())
        .filter(Boolean),
    ),
  );
  if (parentIds.length === 0) return orders;

  const parentQtyByOrderId = new Map<string, Map<string, number>>();
  for (const order of orders) {
    if (!parentIds.includes(order.id)) continue;
    parentQtyByOrderId.set(order.id, qtyByProductId(order.products));
  }

  const missing = parentIds.filter((id) => !parentQtyByOrderId.has(id));
  if (missing.length > 0) {
    const rows = await db
      .select({ id: ordersTable.id, products: ordersTable.products })
      .from(ordersTable)
      .where(inArray(ordersTable.id, missing));
    for (const row of rows) {
      parentQtyByOrderId.set(row.id, qtyByProductId(parseReshipmentProducts(row.products)));
    }
  }

  return orders.map((order) => {
    if (!isReshipmentChildOrder(order)) return order;
    const parentId = String(order.parentOrderId || "").trim();
    const parentQty = parentId ? (parentQtyByOrderId.get(parentId) ?? null) : null;
    return {
      ...order,
      products: order.products.map((item) => ({
        ...item,
        extraQuantity: extraQuantityForItem(item, parentQty),
      })),
    };
  });
}

async function attachParentOrderNumbers<T extends { parentOrderId?: string | null }>(
  orders: T[],
): Promise<Array<T & { parentOrderNumber: number | null }>> {
  const ids = Array.from(
    new Set(orders.map((order) => String(order.parentOrderId || "").trim()).filter(Boolean)),
  );
  const numberById = new Map<string, number | null>();
  if (ids.length > 0) {
    const rows = await db
      .select({ id: ordersTable.id, orderNumber: ordersTable.orderNumber })
      .from(ordersTable)
      .where(inArray(ordersTable.id, ids));
    for (const row of rows) {
      numberById.set(row.id, row.orderNumber ?? null);
    }
  }
  return orders.map((order) => {
    const parentId = String(order.parentOrderId || "").trim();
    return {
      ...order,
      parentOrderNumber: parentId ? (numberById.get(parentId) ?? null) : null,
    };
  });
}

function isCancelledCustomerOrderStatus(status: string | null | undefined): boolean {
  const s = String(status || "").trim().toLowerCase();
  return s === "cancelled" || s === "cancelado" || s === "canceled";
}

async function attachHasReshipmentChild<T extends { id: string }>(
  orders: T[],
): Promise<Array<T & { hasReshipmentChild: boolean }>> {
  const ids = Array.from(new Set(orders.map((order) => String(order.id || "").trim()).filter(Boolean)));
  const parents = new Set<string>();
  if (ids.length > 0) {
    const rows = await db
      .select({ parentOrderId: ordersTable.parentOrderId, status: ordersTable.status })
      .from(ordersTable)
      .where(inArray(ordersTable.parentOrderId, ids));
    for (const row of rows) {
      if (isCancelledCustomerOrderStatus(row.status)) continue;
      const parentId = String(row.parentOrderId || "").trim();
      if (parentId) parents.add(parentId);
    }
  }
  return orders.map((order) => ({
    ...order,
    hasReshipmentChild: parents.has(order.id),
  }));
}

async function enrichSelectedVariantImages<T extends { products?: Array<{ id?: string; selectedVariants?: unknown }> }>(
  orders: T[],
): Promise<T[]> {
  const missingIds = new Set<string>();
  for (const order of orders) {
    for (const product of order.products || []) {
      const selected = Array.isArray(product.selectedVariants) ? product.selectedVariants : [];
      const needsPhoto = selected.some((item) => !variantImageUrl((item as { image?: unknown })?.image));
      const id = String(product.id || "").trim();
      if (needsPhoto && id) missingIds.add(id);
    }
  }
  if (missingIds.size === 0) return orders;

  const rows = await db
    .select({ id: productsTable.id, variantGroups: productsTable.variantGroups })
    .from(productsTable)
    .where(inArray(productsTable.id, Array.from(missingIds)));
  const groupsById = new Map(rows.map((row) => [row.id, parseVariantGroups(row.variantGroups)]));

  return orders.map((order) => ({
    ...order,
    products: (order.products || []).map((product) => {
      const selected = Array.isArray(product.selectedVariants) ? product.selectedVariants : [];
      const selectedRefs = selected.flatMap((item) => {
        const value = item as { groupName?: unknown; option?: unknown; image?: unknown };
        const groupName = String(value.groupName || "").trim();
        const option = String(value.option || "").trim();
        if (!groupName || !option) return [];
        return [{ groupName, option, image: value.image }];
      });
      if (selectedRefs.length === 0) return product;
      const groups = groupsById.get(String(product.id || "").trim()) ?? [];
      return { ...product, selectedVariants: snapshotSelectedVariants(groups, selectedRefs) };
    }),
  })) as T[];
}

async function presentCustomerOrders(rows: Array<typeof ordersTable.$inferSelect>) {
  const mapped = await enrichSelectedVariantImages(
    await enrichOrdersWithProductImages(rows.map((row) => mapOrderForCustomer(row))),
  );
  const withParents = await attachParentOrderNumbers(mapped);
  const withChildren = await attachHasReshipmentChild(withParents);
  return attachShipmentsToMappedOrders(withChildren);
}

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/prioridade  (protected)
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/prioridade", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];

    const { isPrioridade } = req.body as { isPrioridade: boolean };
    if (typeof isPrioridade !== "boolean") {
      res.status(400).json({ error: "INVALID_INPUT", message: "Campo 'isPrioridade' obrigatório e deve ser boolean." });
      return;
    }

    const available = await isOrderPriorityColumnAvailable();
    if (!available) {
      res.status(503).json({
        error: "PRIORITY_COLUMN_PENDING_MIGRATION",
        message: "Prioridade temporariamente indisponível até aplicar a migração no banco.",
      });
      return;
    }

    const existing = await db
      .select({ id: ordersTable.id })
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);

    if (!existing[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    if (adminScope.hasGlobalAccess) {
      await pool.query(
        "UPDATE orders SET is_prioridade = ?, updated_at = NOW() WHERE id = ?",
        [isPrioridade ? 1 : 0, id],
      );
    } else {
      await pool.query(
        "UPDATE orders SET is_prioridade = ?, updated_at = NOW() WHERE id = ? AND seller_code = ?",
        [isPrioridade ? 1 : 0, id, adminScope.sellerCode],
      );
    }

    const updated = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);

    broadcastNotification({ type: "order_priority_updated", data: { id, isPrioridade } });
    recordAdminActivity(req, id, "priority", isPrioridade ? "Marcou prioridade" : "Removeu prioridade");
    res.json({
      ok: true,
      id,
      isPrioridade,
      order: updated[0] ? { ...mapOrder(updated[0]), isPrioridade } : null,
    });
  } catch (err) {
    console.error("Update order priority error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao atualizar prioridade do pedido." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/aguardando-estoque  (protected)
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/aguardando-estoque", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];

    const { aguardandoEstoque } = req.body as { aguardandoEstoque: boolean };
    if (typeof aguardandoEstoque !== "boolean") {
      res.status(400).json({ error: "INVALID_INPUT", message: "Campo 'aguardandoEstoque' obrigatório e deve ser boolean." });
      return;
    }

    const existing = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);
    const order = existing[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const status = String(order.status || "").trim().toLowerCase();
    if (aguardandoEstoque && (status === "cancelled" || status === "cancelado" || status === "canceled")) {
      res.status(409).json({ error: "ORDER_CANCELLED", message: "Pedido cancelado não entra em aguardando estoque." });
      return;
    }
    if (aguardandoEstoque && !!order.enviado) {
      res.status(409).json({ error: "ORDER_ALREADY_SENT", message: "Pedido já enviado não entra em aguardando estoque." });
      return;
    }

    await db.update(ordersTable).set({
      aguardandoEstoque,
      updatedAt: new Date(),
    } as Record<string, unknown>).where(buildAdminOrderWhere(id, adminScope));

    const updated = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);

    broadcastNotification({ type: "order_aguardando_estoque_updated", data: { id, aguardandoEstoque } });
    recordAdminActivity(
      req,
      id,
      "aguardando_estoque",
      aguardandoEstoque ? "Moveu para aguardando estoque" : "Liberou da fila aguardando estoque",
    );
    res.json({
      ok: true,
      id,
      aguardandoEstoque,
      order: updated[0] ? mapOrder(updated[0]) : null,
    });
  } catch (err) {
    console.error("Update order aguardando estoque error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao atualizar fila de estoque do pedido." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/shipping-forecast
// Data de calendário visível na conta do cliente. Não marca enviado nem baixa estoque.
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/shipping-forecast", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];

    const body = req.body as { shippingForecastDate?: unknown; packageId?: unknown };
    const parsed = normalizeShippingForecastDate(body.shippingForecastDate);
    if (!parsed.ok) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Informe uma data válida ou deixe em branco para limpar." });
      return;
    }

    const existing = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);
    const order = existing[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const packageId = String(body.packageId || "").trim();
    let poolLabel: string | null = null;
    if (packageId) {
      const pkg = await getOrderShipment(id, packageId);
      if (!pkg) {
        res.status(404).json({ error: "NOT_FOUND", message: "Pacote de envio não encontrado." });
        return;
      }
      poolLabel = inventoryPoolLabel(parseInventoryPool(pkg.inventoryPool) || "loja");
      await db.update(orderShipmentsTable).set({
        shippingForecastDate: parsed.date,
        updatedAt: new Date(),
      }).where(eq(orderShipmentsTable.id, pkg.id));
    } else {
      const packages = await listOrderShipments(id);
      if (packages.length >= 2) {
        res.status(400).json({
          error: "SPLIT_FORECAST_PER_PACKAGE",
          message: "Envio dividido. A previsão de envio é em cada origem.",
        });
        return;
      }
      await db.update(ordersTable).set({
        shippingForecastDate: parsed.date,
        updatedAt: new Date(),
      }).where(buildAdminOrderWhere(id, adminScope));
    }

    const updated = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);
    const [mapped] = updated[0]
      ? await attachShipmentsToMappedOrders([mapOrder(updated[0])])
      : [null];

    const when = formatShippingForecastDateBR(parsed.date);
    const where = poolLabel ? ` (${poolLabel})` : "";
    recordAdminActivity(
      req,
      id,
      "shipping_forecast",
      parsed.date ? `Definiu previsão de envio${where} para ${when}` : `Removeu a previsão de envio${where}`,
    );
    res.json({
      ok: true,
      id,
      packageId: packageId || null,
      shippingForecastDate: parsed.date,
      order: mapped,
    });
  } catch (err) {
    console.error("Update shipping forecast error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao salvar a previsão de envio." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/shipping-channel
// Marca o pedido na coluna Envio Shopee. Não muda status, PIX nem estoque.
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/shipping-channel", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];

    const body = req.body as { shippingVia?: unknown };
    if (!body || !Object.prototype.hasOwnProperty.call(body, "shippingVia")) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Informe shippingVia." });
      return;
    }
    const shippingVia = parseShippingVia(body.shippingVia);
    if (shippingVia === undefined) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Canal de envio inválido." });
      return;
    }

    const existing = await db
      .select({ id: ordersTable.id })
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);
    if (!existing[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    await db.update(ordersTable).set({
      shippingVia,
      updatedAt: new Date(),
    }).where(buildAdminOrderWhere(id, adminScope));

    recordAdminActivity(
      req,
      id,
      "shipping_channel",
      shippingVia === "shopee" ? "Moveu o pedido para Envio Shopee" : "Devolveu o pedido para envio normal",
    );
    res.json({ ok: true, id, shippingVia });
  } catch (err) {
    console.error("Update shipping channel error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao salvar o canal de envio." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/orders/:id/related-shipments — histórico do CPF antes de cotar
// ---------------------------------------------------------------------------
router.get("/admin/orders/:id/related-shipments", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const rows = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    const order = rows[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const cpf = cpfForRelatedShipments(order.clientDocument);
    if (!cpf) {
      res.json(emptyRelatedShipments(null));
      return;
    }

    const others = await db
      .select({
        id: ordersTable.id,
        orderNumber: ordersTable.orderNumber,
        parentOrderId: ordersTable.parentOrderId,
        createdAt: ordersTable.createdAt,
        enviado: ordersTable.enviado,
        trackingCode: ordersTable.trackingCode,
        envioecomShipmentId: ordersTable.envioecomShipmentId,
        envioecomBarcode: ordersTable.envioecomBarcode,
        envioecomStatus: ordersTable.envioecomStatus,
        envioecomStatusUpdatedAt: ordersTable.envioecomStatusUpdatedAt,
        envioecomLabelUrl: ordersTable.envioecomLabelUrl,
        envioecomAccountId: ordersTable.envioecomAccountId,
        products: ordersTable.products,
      })
      .from(ordersTable)
      .where(and(
        inArray(ordersTable.status, ["paid", "completed"]),
        ne(ordersTable.id, order.id),
        sql`REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${ordersTable.clientDocument}, '.', ''), '-', ''), '/', ''), ' ', ''), CHAR(9), '') = ${cpf}`,
      ))
      .orderBy(desc(ordersTable.createdAt))
      .limit(RELATED_SHIPMENTS_SCAN_LIMIT);

    const packageMap = await listOrderShipmentsByOrderIds(others.map((row) => row.id));
    let accountNameById: Record<string, string> = {};
    try {
      const accounts = await listEnvioEcomAccountsPublic();
      accountNameById = Object.fromEntries(accounts.map((account) => [account.id, account.name]));
    } catch {
      accountNameById = {};
    }

    const built = buildRelatedShipments({
      cpf,
      current: {
        id: order.id,
        parentOrderId: order.parentOrderId,
        products: order.products,
      },
      others: others.map((row) => ({
        ...row,
        packages: (packageMap.get(row.id) || []).map((pkg) => ({
          enviado: pkg.enviado,
          items: pkg.items,
          envioecomShipmentId: pkg.envioecomShipmentId,
          envioecomBarcode: pkg.envioecomBarcode,
          envioecomStatus: pkg.envioecomStatus,
          envioecomStatusUpdatedAt: pkg.envioecomStatusUpdatedAt,
          envioecomLabelUrl: pkg.envioecomLabelUrl,
          envioecomAccountId: pkg.envioecomAccountId,
        })),
      })),
      accountNameById,
    });
    const missingImageIds = relatedShipmentProductIdsMissingImage(built);
    let imageByProductId: Record<string, string | null> = {};
    if (missingImageIds.length > 0) {
      const catalog = await db
        .select({ id: productsTable.id, image: productsTable.image })
        .from(productsTable)
        .where(inArray(productsTable.id, missingImageIds));
      imageByProductId = Object.fromEntries(
        catalog.map((row) => [row.id, row.image] as const),
      );
    }
    res.json(fillRelatedShipmentCatalogImages(built, imageByProductId));
  } catch (err) {
    console.error("Related shipments error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao buscar envios deste CPF." });
  }
});

// ---------------------------------------------------------------------------
// GET/PUT /api/admin/orders/:id/shipments — divisão EnvioEcom por estoque
// ---------------------------------------------------------------------------
router.get("/admin/orders/:id/shipments", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const rows = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    if (!rows[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    const [mapped] = await attachShipmentsToMappedOrders([mapOrder(rows[0])]);
    res.json({ ok: true, orderId: rows[0].id, packages: mapped.envioecomPackages });
  } catch (err) {
    console.error("List order shipments error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar pacotes do pedido." });
  }
});

router.put("/admin/orders/:id/shipments", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const rows = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    const order = rows[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    if (shippingBlockedByOpenDifference(order)) {
      res.status(409).json({ error: "OPEN_BALANCE", message: OPEN_BALANCE_HOLD_MESSAGE });
      return;
    }
    const packagesInput = Array.isArray(req.body?.packages) ? req.body.packages : [];
    const saved = await saveOrderShipmentAllocation(order, packagesInput);
    recordAdminActivity(
      req,
      order.id,
      "envioecom",
      saved.packages.length >= 2 ? "Dividiu envio EnvioEcom por estoque" : "Removeu divisão de envio",
      saved.packages.map((pkg) => pkg.inventoryPoolLabel).join(" + ") || null,
    );
    const [mapped] = await attachShipmentsToMappedOrders([mapOrder(order)]);
    res.json({
      ok: true,
      inheritedPool: saved.inheritedPool,
      packages: saved.packages,
      order: { ...mapped, envioecomPackages: saved.packages },
    });
  } catch (err) {
    if (err instanceof OrderShipmentError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    console.error("Save order shipments error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao salvar divisão de envio." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/inventory-pool  (protected)
// Loja/Motoboy/Minas: escolha só grava o pool. Baixa só com reserveNow=true
// (botão "Dar baixa agora"). Enviado ainda permite baixa atrasada se
// inventory_reserved ainda for falso; troca de pool após baixa exige Pendente.
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/inventory-pool", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];

    const body = req.body as { inventoryPool?: string; reserveNow?: boolean; password?: string; senha?: string };
    const nextPool = parseInventoryPool(body?.inventoryPool);
    if (!nextPool) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Campo 'inventoryPool' deve ser 'loja', 'motoboy', 'minas' ou 'santa_catarina'." });
      return;
    }
    const reserveNow = body?.reserveNow === true;

    const rows = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);
    const order = rows[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const currentPool = parseInventoryPool((order as any).inventoryPool);
    const currentlyReserved = !!(order as any).inventoryReserved;
    // Enviado ainda permite escolher pool e dar baixa se ainda não baixou.
    // Com baixa já feita, troca de pool exige Marcar como Pendente.
    if (!isInventoryPoolChangeAllowed({
      enviado: !!order.enviado,
      currentlyReserved,
      currentPool,
      nextPool,
    })) {
      res.status(400).json({
        error: "ORDER_ALREADY_SHIPPED",
        message: "Pedido já marcado como enviado. Desmarque o envio antes de trocar o estoque.",
      });
      return;
    }

    const splitForPool = await listOrderShipments(order.id);
    if (splitForPool.length >= 2) {
      res.status(409).json({
        error: "SPLIT_SHIPMENT",
        message: "Pedido com envio dividido. A baixa de estoque é por pacote (Dar baixa agora em cada origem).",
      });
      return;
    }
    // Qualquer pool: escolha só grava. Baixa só com "Dar baixa agora" (reserveNow).
    const softSelect = !reserveNow;

    if (currentlyReserved && currentPool === nextPool) {
      res.json({ ok: true, order: mapOrder(order), inventoryPool: nextPool, inventoryReserved: true });
      return;
    }
    if (softSelect && currentPool === nextPool && !currentlyReserved) {
      res.json({ ok: true, order: mapOrder(order), inventoryPool: nextPool, inventoryReserved: false });
      return;
    }

    const needsStockMove = currentlyReserved || reserveNow;
    let resolvedItems: ResolvedOrderInventoryItem[] = [];
    if (needsStockMove) {
      try {
        resolvedItems = await resolveOrderInventoryItems(order.products);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Erro ao mapear produtos.";
        res.status(400).json({ error: "INVENTORY_PRODUCT_MAPPING_ERROR", message });
        return;
      }
    }

    if (reserveNow && inventoryExitPasswordApplies(nextPool)) {
      const access = await authorizeInventoryExit(readPasswordFromBody(body));
      if (!access.ok) {
        res.status(403).json({
          error: access.error,
          message: access.message,
          passwordRequired: true,
          remainingMs: 0,
        });
        return;
      }
    }

    if (currentlyReserved && currentPool && currentPool !== nextPool) {
      let releaseItems: ReturnType<typeof itemsForPoolRelease> = [];
      if (resolvedItems.length > 0) {
        const releasePick = await pickOrderInventoryDebit(currentPool, resolvedItems);
        releaseItems = itemsForPoolRelease(resolvedItems, releasePick);
      }
      let swapped;
      try {
        swapped = await swapOrderInventoryPool({
          orderId: id,
          fromPool: currentPool,
          toPool: nextPool,
          reserveOnDestination: reserveNow,
          releaseItems,
          resolvedItems,
          orderNumber: order.orderNumber ?? null,
          clientName: order.clientName || null,
        });
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "NOT_FOUND") {
          res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
          return;
        }
        res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao atualizar estoque do pedido." });
        return;
      }
      if (!swapped.ok && swapped.error === "INSUFFICIENT_STOCK") {
        res.status(400).json({
          error: "INSUFFICIENT_STOCK",
          message: `Estoque ${inventoryPoolLabel(nextPool)} insuficiente para dar baixa: ${swapped.details}.`,
        });
        return;
      }
      if (!swapped.ok) {
        res.status(409).json({
          error: "POOL_CHANGED",
          message: "O estoque deste pedido mudou. Atualize o card e tente de novo.",
        });
        return;
      }
      const inventoryReserved = swapped.inventoryReserved;
      const updated = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
      broadcastNotification({
        type: "order_inventory_pool_updated",
        data: { id, inventoryPool: nextPool, inventoryReserved },
      });
      const poolLabel = inventoryPoolLabel(nextPool);
      recordAdminActivity(
        req,
        id,
        "inventory",
        inventoryReserved ? `Baixa de estoque: ${poolLabel}` : `Estoque escolhido: ${poolLabel}`,
        reserveNow ? "Dar baixa agora" : null,
      );
      res.json({
        ok: true,
        order: updated[0] ? mapOrder(updated[0]) : null,
        inventoryPool: nextPool,
        inventoryReserved,
        reservedNow: reserveNow && inventoryReserved,
      });
      return;
    }

    let inventoryReserved = reserveNow;
    if (reserveNow && !currentlyReserved) {
      let picked: ReturnType<typeof itemsForPoolRelease> = [];
      if (resolvedItems.length > 0) {
        const nextPick = await pickOrderInventoryDebit(nextPool, resolvedItems);
        if (!nextPick.ok) {
          res.status(400).json({
            error: "INSUFFICIENT_STOCK",
            message: `Estoque ${inventoryPoolLabel(nextPool)} insuficiente para dar baixa: ${nextPick.details}.`,
          });
          return;
        }
        picked = nextPick.items;
      }
      const claimed = await debitOrderInventoryOnce({
        orderId: id,
        pool: nextPool,
        items: picked,
        orderNumber: order.orderNumber ?? null,
        clientName: order.clientName || null,
      });
      if (!claimed.won) {
        const [current] = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
        res.json({
          ok: true,
          order: current ? mapOrder(current) : null,
          inventoryPool: nextPool,
          inventoryReserved: true,
          reservedNow: false,
          alreadyReserved: true,
        });
        return;
      }
    } else {
      inventoryReserved = reserveNow;
      await db.update(ordersTable)
        .set({
          inventoryPool: nextPool,
          inventoryReserved,
          updatedAt: new Date(),
        } as any)
        .where(buildAdminOrderWhere(id, adminScope));
    }

    const updated = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    broadcastNotification({
      type: "order_inventory_pool_updated",
      data: { id, inventoryPool: nextPool, inventoryReserved },
    });
    const poolLabel = inventoryPoolLabel(nextPool);
    recordAdminActivity(
      req,
      id,
      "inventory",
      inventoryReserved ? `Baixa de estoque: ${poolLabel}` : `Estoque escolhido: ${poolLabel}`,
      reserveNow ? "Dar baixa agora" : null,
    );
    res.json({
      ok: true,
      order: updated[0] ? mapOrder(updated[0]) : null,
      inventoryPool: nextPool,
      inventoryReserved,
      reservedNow: reserveNow && inventoryReserved,
    });
  } catch (err) {
    console.error("Update inventory pool error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao atualizar estoque do pedido." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/shipments/:shipmentId/inventory  (protected)
// Baixa manual de um pacote do envio dividido (Dar baixa agora).
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/shipments/:shipmentId/inventory", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    let shipmentId = req.params.shipmentId;
    if (Array.isArray(shipmentId)) shipmentId = shipmentId[0];

    const body = req.body as { reserveNow?: boolean; password?: string; senha?: string };
    const reserveNow = body?.reserveNow === true;
    if (!reserveNow) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Informe reserveNow=true para dar baixa neste pacote." });
      return;
    }

    const rows = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);
    const order = rows[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const pkg = await getOrderShipment(order.id, String(shipmentId || "").trim());
    if (!pkg) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pacote não encontrado neste pedido." });
      return;
    }

    const pkgPool = parseInventoryPool(pkg.inventoryPool);
    if (!pkg.inventoryReserved && inventoryExitPasswordApplies(pkgPool)) {
      const access = await authorizeInventoryExit(readPasswordFromBody(body));
      if (!access.ok) {
        res.status(403).json({
          error: access.error,
          message: access.message,
          passwordRequired: true,
          remainingMs: 0,
        });
        return;
      }
    }

    const debit = await ensurePackageInventoryDebited(order, pkg, {
      reason: `Saída ${inventoryPoolLabel(pkgPool || "loja")} pedido ${inventoryOrderLabel(order)}`,
    });
    if (!debit.ok) {
      res.status(400).json({
        error: "INSUFFICIENT_STOCK",
        message: debit.details || `Estoque ${inventoryPoolLabel(debit.pool)} insuficiente para dar baixa neste pacote.`,
      });
      return;
    }

    const packages = await rollupOrderFromPackages(order.id);
    recordAdminActivity(
      req,
      order.id,
      "inventory",
      `Baixa de estoque: ${inventoryPoolLabel(debit.pool)} (pacote)`,
      "Dar baixa agora",
    );
    res.json({
      ok: true,
      packageId: pkg.id,
      inventoryPool: debit.pool,
      inventoryReserved: debit.reserved,
      alreadyReserved: debit.alreadyReserved,
      packages: packages.map(mapOrderShipmentPublic),
    });
  } catch (err) {
    console.error("Package inventory debit error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao dar baixa no pacote." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/enviado  (protected)
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/enviado", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const { enviado, adminPassword, inventoryPool: inventoryPoolRaw } = req.body as {
      enviado: boolean;
      adminPassword?: string;
      inventoryPool?: "loja" | "motoboy" | "minas" | "santa_catarina" | string;
    };
    if (typeof enviado !== "boolean") {
      res.status(400).json({ error: "INVALID_INPUT", message: "Campo 'enviado' obrigatório e deve ser boolean." });
      return;
    }
    const requestedPool = parseInventoryPool(inventoryPoolRaw);
    if (inventoryPoolRaw && !requestedPool) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Campo 'inventoryPool' deve ser 'loja', 'motoboy', 'minas' ou 'santa_catarina'." });
      return;
    }
    const rows = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);
    const order = rows[0] as (typeof ordersTable.$inferSelect & {
      inventoryPool?: string | null;
      inventoryReserved?: boolean | null;
    }) | undefined;
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    if (enviado && shippingBlockedByOpenDifference(order)) {
      res.status(409).json({ error: "OPEN_BALANCE", message: OPEN_BALANCE_HOLD_MESSAGE });
      return;
    }

    const splitPackages = await listOrderShipments(id);
    if (splitPackages.length >= 2) {
      const wasSplitEnviado = !!order.enviado;
      if (wasSplitEnviado && !enviado) {
        const providedPassword = String(adminPassword || "").trim();
        if (!providedPassword) {
          res.status(403).json({ error: "PASSWORD_REQUIRED", message: "Senha do admin é obrigatória para desfazer envio." });
          return;
        }
        const passwordOk = await verifyCurrentAdminPassword(req, providedPassword);
        if (!passwordOk) {
          res.status(403).json({ error: "INVALID_ADMIN_PASSWORD", message: "Senha do admin inválida." });
          return;
        }
      }
      if (enviado && !wasSplitEnviado) {
        const now = new Date();
        for (const pkg of splitPackages) {
          await updateOrderShipment(pkg.id, {
            enviado: true,
            enviadoAt: pkg.enviadoAt || now,
          });
        }
      }
      if (!enviado && wasSplitEnviado) {
        for (const pkg of splitPackages) {
          await updateOrderShipment(pkg.id, { enviado: false, enviadoAt: null });
        }
      }
      const rolled = await rollupOrderFromPackages(id);
      await db.update(ordersTable).set({
        enviado,
        enviadoAt: enviado ? ((order as { enviadoAt?: Date | null }).enviadoAt ?? new Date()) : null,
        ...(enviado ? { aguardandoEstoque: false } : {}),
        updatedAt: new Date(),
      } as Record<string, unknown>).where(buildAdminOrderWhere(id, adminScope));
      if (enviado) {
        await db.update(motoboyBookingsTable)
          .set({ isReleased: true })
          .where(eq(motoboyBookingsTable.orderId, id));
      }
      const inventoryReserved = rolled.every((pkg) => pkg.inventoryReserved);
      if (isStandardShipping(String(order.shippingType || ""))) {
        if (enviado) void releaseShippingSlot(id);
        else void reallocateShippingSlot(id);
      }
      broadcastNotification({ type: "order_enviado_updated", data: { id, enviado } });
      recordAdminActivity(req, id, "enviado", enviado ? "Marcou como enviado" : "Desmarcou enviado (pendente)");
      res.json({ ok: true, id, enviado, split: true, inventoryReserved });
      return;
    }

    const wasEnviado = !!order.enviado;
    const shippingIsMotoboy = String(order.shippingType || "").toLowerCase().trim() === "motoboy";
    const savedPool = parseInventoryPool(order.inventoryPool);
    const alreadyReserved = !!order.inventoryReserved && !!savedPool;
    const eePool = await resolveEnvioEcomInventoryPool(
      (order as { envioecomAccountId?: string | null }).envioecomAccountId,
    );
    const defaultPool: InventoryPoolKind = eePool || savedPool || (shippingIsMotoboy ? "motoboy" : "loja");
    const inventoryPool: InventoryPoolKind = alreadyReserved && savedPool
      ? savedPool
      : (requestedPool || savedPool || eePool || defaultPool);

    if (wasEnviado && !enviado) {
      const providedPassword = String(adminPassword || "").trim();
      if (!providedPassword) {
        res.status(403).json({ error: "PASSWORD_REQUIRED", message: "Senha do admin é obrigatória para desfazer envio." });
        return;
      }
      const passwordOk = await verifyCurrentAdminPassword(req, providedPassword);
      if (!passwordOk) {
        res.status(403).json({ error: "INVALID_ADMIN_PASSWORD", message: "Senha do admin inválida." });
        return;
      }
      console.warn("[SECURITY] Envio rollback autorizado por senha", {
        orderId: id,
        admin: (req as any).adminSession?.username || "unknown",
      });
    }

    const existingEnviadoAt = (order as { enviadoAt?: Date | null }).enviadoAt ?? null;
    await db.update(ordersTable)
      .set({
        enviado,
        enviadoAt: enviado
          ? (wasEnviado ? existingEnviadoAt ?? new Date() : new Date())
          : null,
        inventoryPool,
        inventoryReserved: alreadyReserved,
        ...(enviado ? { aguardandoEstoque: false } : {}),
        updatedAt: new Date(),
      } as any)
      .where(buildAdminOrderWhere(id, adminScope));

    // Release motoboy slot when order is marked as shipped
    if (enviado) {
      await db.update(motoboyBookingsTable)
        .set({ isReleased: true })
        .where(eq(motoboyBookingsTable.orderId, id));
    }

    // Fila: Enviado ou etiqueta solta a vaga. Desmarcar Enviado só reabre se ainda não houver etiqueta.
    const orderRow = await db.select({ shippingType: ordersTable.shippingType })
      .from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
    const shippingType = String(orderRow[0]?.shippingType ?? "");
    if (isStandardShipping(shippingType)) {
      if (enviado) void releaseShippingSlot(id);
      else void reallocateShippingSlot(id);
    }

    broadcastNotification({ type: "order_enviado_updated", data: { id, enviado, inventoryPool } });
    recordAdminActivity(req, id, "enviado", enviado ? "Marcou como enviado" : "Desmarcou enviado (pendente)");
    res.json({ ok: true, id, enviado, inventoryPool, inventoryReserved: alreadyReserved });
  } catch (err) {
    console.error("Update order enviado error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao atualizar status de envio." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/orders/:id/manual-tracking
// Código pago no balcão (Correios). Fica no pacote, marca enviado e não baixa estoque.
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/manual-tracking", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const body = req.body as { packageId?: unknown; trackingCode?: unknown };
    const packageId = String(body.packageId || "").trim();
    if (!packageId) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Informe o pacote." });
      return;
    }
    const raw = String(body.trackingCode || "").trim();
    const normalized = raw ? normalizeTrackingCode(raw) : "";
    if (normalized && !isTrackingCodeValid(normalized)) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Código de rastreio inválido." });
      return;
    }

    const existing = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    const order = existing[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    if (shippingBlockedByOpenDifference(order)) {
      res.status(409).json({ error: "OPEN_BALANCE", message: OPEN_BALANCE_HOLD_MESSAGE });
      return;
    }
    const pkg = await getOrderShipment(id, packageId);
    if (!pkg) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pacote de envio não encontrado." });
      return;
    }

    const poolLabel = inventoryPoolLabel(parseInventoryPool(pkg.inventoryPool) || "loja");
    if (!normalized) {
      const stillPosted = Boolean(
        String(pkg.envioecomBarcode || "").trim()
        || String(pkg.envioecomShipmentId || "").trim()
        || String(pkg.envioecomLabelUrl || "").trim()
        || String(pkg.superfreteTracking || "").trim()
        || String(pkg.superfreteLabelUrl || "").trim(),
      );
      await db.update(orderShipmentsTable).set({
        manualTrackingCode: null,
        ...(stillPosted ? {} : { enviado: false, enviadoAt: null }),
        updatedAt: new Date(),
      }).where(eq(orderShipmentsTable.id, pkg.id));
    } else {
      await db.update(orderShipmentsTable).set({
        manualTrackingCode: normalized,
        enviado: true,
        enviadoAt: pkg.enviadoAt ?? new Date(),
        envioecomDeliveryMode: String(pkg.envioecomDeliveryMode || "").trim() || "Correios",
        updatedAt: new Date(),
      }).where(eq(orderShipmentsTable.id, pkg.id));
    }
    await rollupOrderFromPackages(id);

    const updated = await db.select().from(ordersTable).where(buildAdminOrderWhere(id, adminScope)).limit(1);
    const [mapped] = updated[0] ? await attachShipmentsToMappedOrders([mapOrder(updated[0])]) : [null];
    recordAdminActivity(
      req,
      id,
      "manual_tracking",
      normalized
        ? `Colou o rastreio manual do ${poolLabel}: ${normalized}`
        : `Tirou o rastreio manual do ${poolLabel}`,
    );
    res.json({ ok: true, order: mapped, trackingCode: normalized || null });
  } catch (err) {
    console.error("Manual tracking error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao salvar o rastreio manual." });
  }
});

// PATCH /api/admin/orders/:id/tracking-code  (protected)
// ---------------------------------------------------------------------------
router.patch("/admin/orders/:id/tracking-code", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const { trackingCode, overwrite } = req.body as { trackingCode?: string; overwrite?: boolean };

    const normalized = normalizeTrackingCode(trackingCode);
    if (!isTrackingCodeValid(normalized)) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Código de rastreio inválido." });
      return;
    }

    const existing = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);

    const current = existing[0];
    if (!current) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    if (shippingBlockedByOpenDifference(current)) {
      res.status(409).json({ error: "OPEN_BALANCE", message: OPEN_BALANCE_HOLD_MESSAGE });
      return;
    }

    const currentTracking = normalizeTrackingCode(current.trackingCode || "");
    if (currentTracking && currentTracking !== normalized && overwrite !== true) {
      res.status(409).json({
        error: "TRACKING_ALREADY_SET",
        message: "O pedido já possui código de rastreio. Confirme substituição para atualizar.",
        currentTrackingCode: currentTracking,
      });
      return;
    }

    await db
      .update(ordersTable)
      .set({
        trackingCode: normalized,
        updatedAt: new Date(),
      })
      .where(buildAdminOrderWhere(id, adminScope));

    const updated = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(id, adminScope))
      .limit(1);

    broadcastNotification({ type: "order_tracking_updated", data: { id, trackingCode: normalized } });
    announceTrackingCode(id, currentTracking, normalized);
    queueReportanaOrderSync(id);
    recordAdminActivity(req, id, "tracking", "Atualizou código de rastreio", normalized);
    res.json({ ok: true, order: updated[0] ? mapOrder(updated[0]) : null });
  } catch (err) {
    console.error("Update order tracking code error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao atualizar código de rastreio." });
  }
});

// ---------------------------------------------------------------------------
// POST /api/admin/orders/tracking-label/match  (protected)
// ---------------------------------------------------------------------------
router.post("/admin/orders/tracking-label/match", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    const { imageData } = req.body as {
      imageData?: string;
    };

    const candidates = await fetchOpenTrackingCandidates(adminScope);

    if (!imageData?.startsWith("data:image/")) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Envie uma imagem válida em JPG, PNG, WebP ou GIF." });
      return;
    }
    if (candidates.length === 0) {
      res.status(400).json({
        error: "NO_CANDIDATES_AVAILABLE",
        message: "Nenhum pedido pago/concluído pendente de envio encontrado para o escopo deste admin.",
        matchedOrderId: null,
      });
      return;
    }
    if (!isR2Configured()) {
      res.status(503).json({
        error: "R2_NOT_CONFIGURED",
        message: "Cloudflare R2 não está configurado no servidor.",
        missing: getR2MissingConfig(),
      });
      return;
    }

    const labelUrl = await uploadOrderTrackingLabelToR2({ dataUrl: imageData, orderId: null });
    const ocrText = await runOcrOnImageDataUrl(imageData);
    let parsed: TrackingVisionResult = { ...parseTrackingText(ocrText), confidence: null, source: "ocr" };

    if (!parsed.trackingCode || !parsed.detectedName || !parsed.detectedAddress) {
      const vision = await runOpenAIVisionOnImageDataUrl(imageData);
      if (vision) {
        parsed = vision;
        if (!parsed.rawText) {
          parsed.rawText = ocrText.slice(0, 20000);
        }
      }
    }

    const deterministicMatch = pickDeterministicTrackingMatch(parsed, candidates);
    const aiMatch = deterministicMatch || await runOpenAIMatchTrackingOrderOnImageDataUrl({ imageData, parsed, candidates });
    let matchedOrderId: string | null = aiMatch?.matchedOrderId || null;
    let matchedOrder: ReturnType<typeof mapOrder> | null = null;

    if (matchedOrderId) {
      const rows = await db.select().from(ordersTable).where(buildAdminOrderWhere(matchedOrderId, adminScope)).limit(1);
      matchedOrder = rows[0] ? mapOrder(rows[0]) : null;
      if (!matchedOrder) {
        matchedOrderId = null;
      }
    }

    res.status(201).json({
      ok: true,
      imageUrl: labelUrl,
      matchedOrderId,
      order: matchedOrder,
      parsed: {
        suggestedTrackingCode: parsed.trackingCode,
        detectedName: parsed.detectedName,
        detectedAddress: parsed.detectedAddress,
        detectedCep: parsed.detectedCep,
        confidence: parsed.confidence,
        source: parsed.source,
        ocrEnabled: !!String(process.env.OCR_SPACE_API_KEY || "").trim(),
        openaiEnabled: !!String(process.env.OPENAI_API_KEY || "").trim(),
      },
      match: aiMatch,
      candidateCount: candidates.length,
      message: matchedOrderId
        ? "Etiqueta processada e pedido candidato encontrado para confirmação."
        : "Etiqueta processada, mas não foi possível associar a um pedido com segurança.",
    });
  } catch (err) {
    console.error("Match tracking label error:", err);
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
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao processar etiqueta de rastreio." });
  }
});

// ---------------------------------------------------------------------------
// POST /api/admin/orders/tracking-label/parse  (protected)
// ---------------------------------------------------------------------------
router.post("/admin/orders/tracking-label/parse", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = ensureSellerScopeOnOrderQuery(req, res);
    if (!adminScope) return;

    const { orderId, imageData } = req.body as { orderId?: string | null; imageData?: string };
    const normalizedOrderId = String(orderId || "").trim();

    if (!imageData?.startsWith("data:image/")) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Envie uma imagem válida em JPG, PNG, WebP ou GIF." });
      return;
    }
    if (!isR2Configured()) {
      res.status(503).json({
        error: "R2_NOT_CONFIGURED",
        message: "Cloudflare R2 não está configurado no servidor.",
        missing: getR2MissingConfig(),
      });
      return;
    }

    if (!normalizedOrderId) {
      const candidates = await fetchOpenTrackingCandidates(adminScope);
      if (candidates.length === 0) {
        res.status(400).json({
          error: "NO_CANDIDATES_AVAILABLE",
          message: "Nenhum pedido pago/concluído pendente de envio encontrado para o escopo deste admin.",
          matchedOrderId: null,
        });
        return;
      }

      const labelUrl = await uploadOrderTrackingLabelToR2({ dataUrl: imageData, orderId: null });
      const ocrText = await runOcrOnImageDataUrl(imageData);
      let parsed: TrackingVisionResult = { ...parseTrackingText(ocrText), confidence: null, source: "ocr" };

      if (!parsed.trackingCode || !parsed.detectedName || !parsed.detectedAddress) {
        const vision = await runOpenAIVisionOnImageDataUrl(imageData);
        if (vision) {
          parsed = vision;
          if (!parsed.rawText) {
            parsed.rawText = ocrText.slice(0, 20000);
          }
        }
      }

      const deterministicMatch = pickDeterministicTrackingMatch(parsed, candidates);
      const aiMatch = deterministicMatch || await runOpenAIMatchTrackingOrderOnImageDataUrl({ imageData, parsed, candidates });
      let matchedOrderId: string | null = aiMatch?.matchedOrderId || null;
      let matchedOrder: ReturnType<typeof mapOrder> | null = null;

      if (matchedOrderId) {
        const rows = await db.select().from(ordersTable).where(buildAdminOrderWhere(matchedOrderId, adminScope)).limit(1);
        matchedOrder = rows[0] ? mapOrder(rows[0]) : null;
        if (!matchedOrder) {
          matchedOrderId = null;
        }
      }

      res.status(201).json({
        ok: true,
        imageUrl: labelUrl,
        matchedOrderId,
        order: matchedOrder,
        parsed: {
          suggestedTrackingCode: parsed.trackingCode,
          detectedName: parsed.detectedName,
          detectedAddress: parsed.detectedAddress,
          detectedCep: parsed.detectedCep,
          confidence: parsed.confidence,
          source: parsed.source,
          ocrEnabled: !!String(process.env.OCR_SPACE_API_KEY || "").trim(),
          openaiEnabled: !!String(process.env.OPENAI_API_KEY || "").trim(),
        },
        match: aiMatch,
        candidateCount: candidates.length,
        message: matchedOrderId
          ? "Etiqueta processada e pedido candidato encontrado para confirmação."
          : "Etiqueta processada, mas não foi possível associar a um pedido com segurança.",
      });
      return;
    }

    const existing = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(normalizedOrderId, adminScope))
      .limit(1);

    if (!existing[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const labelUrl = await uploadOrderTrackingLabelToR2({ dataUrl: imageData, orderId: normalizedOrderId });
    const ocrText = await runOcrOnImageDataUrl(imageData);
    let parsed: TrackingVisionResult = { ...parseTrackingText(ocrText), confidence: null, source: "ocr" };

    if (!parsed.trackingCode || !parsed.detectedName || !parsed.detectedAddress) {
      const vision = await runOpenAIVisionOnImageDataUrl(imageData);
      if (vision) {
        parsed = vision;
        if (!parsed.rawText) {
          parsed.rawText = ocrText.slice(0, 20000);
        }
      }
    }

    await db
      .update(ordersTable)
      .set({
        trackingLabelUrl: labelUrl,
        trackingLabelText: parsed.rawText || null,
        trackingDetectedName: parsed.detectedName,
        trackingDetectedAddress: parsed.detectedAddress,
        updatedAt: new Date(),
      })
      .where(buildAdminOrderWhere(normalizedOrderId, adminScope));

    const updated = await db
      .select()
      .from(ordersTable)
      .where(buildAdminOrderWhere(normalizedOrderId, adminScope))
      .limit(1);

    res.status(201).json({
      ok: true,
      order: updated[0] ? mapOrder(updated[0]) : null,
      imageUrl: labelUrl,
      parsed: {
        suggestedTrackingCode: parsed.trackingCode,
        detectedName: parsed.detectedName,
        detectedAddress: parsed.detectedAddress,
        detectedCep: parsed.detectedCep,
        confidence: parsed.confidence,
        source: parsed.source,
        ocrEnabled: !!String(process.env.OCR_SPACE_API_KEY || "").trim(),
        openaiEnabled: !!String(process.env.OPENAI_API_KEY || "").trim(),
      },
      message: parsed.trackingCode
        ? "Etiqueta processada. Código identificado, aguardando confirmação do admin."
        : "Etiqueta enviada. Não foi possível identificar automaticamente o código de rastreio.",
    });
  } catch (err) {
    console.error("Parse tracking label error:", err);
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
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao processar etiqueta de rastreio." });
  }
});

export default router;
