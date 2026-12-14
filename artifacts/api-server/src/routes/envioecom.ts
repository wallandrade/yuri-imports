import { Router, type IRouter } from "express";
import { and, desc, eq, gt, gte, inArray, isNotNull, ne, or, sql, type AnyColumn } from "drizzle-orm";
import { db, orderShipmentsTable, ordersTable } from "@workspace/db";
import { getAdminScope, requireAdminAuth, requirePrimaryAdmin } from "./admin-auth";
import { forbidSellerStaff } from "../lib/seller-staff-access";
import { OPEN_BALANCE_HOLD_MESSAGE, coverageInputFromOrderRow, openEditBalance } from "../lib/order-edit-surplus-policy";
import { broadcastNotification } from "./notifications";
import { getCustomerSession, requireCustomerAuth } from "../middlewares/customer-auth";
import { uploadBufferToR2 } from "../lib/r2";
import { recordAdminActivity } from "../lib/order-activity";
import { withDeliveryCorrection } from "../lib/delivery-correction";
import { queueReportanaOrderSync } from "../lib/reportana";
import { announceTrackingCode } from "../lib/order-tracking-whatsapp";
import { announcePosted } from "../lib/order-posted-whatsapp";
import { announceDelivered } from "../lib/order-delivered-whatsapp";
import { announceOutForDelivery } from "../lib/order-out-for-delivery-whatsapp";
import {
  CarrierLossError,
  clearCarrierLoss,
  listCarrierLossBlacklist,
  lossAlertsForDestination,
  markManualCarrierLoss,
  recordCarrierLossFromStatus,
} from "../lib/carrier-loss-store";
import { inventoryPoolLabel, parseInventoryPool } from "../lib/order-inventory-debit";
import { buildCustomerCarrierNotes, matchCustomerCarrier } from "../lib/customer-carrier-history";
import { cpfForRelatedShipments, RELATED_SHIPMENTS_SCAN_LIMIT } from "../lib/related-shipments";
import { grantInsuranceCashbackIfEligible } from "../lib/insurance-claims";
import {
  getOrderShipment,
  listOrderShipments,
  findOrderShipmentByEnvioEcomRef,
  findOrdersByEnvioEcomRef,
  mapOrderShipmentPublic,
  matchPackageForShipmentRefs,
  nextPackageEnvioEcomExternalOrderNumber,
  orderAlreadyBoundToEnvioEcomRef,
  orderHasReshipmentChild,
  OrderShipmentError,
  packageHasEnvioEcomBinding,
  pickPreferredEnvioEcomOrderRow,
  readPackageId,
  reclaimDuplicateEnvioEcomBinding,
  rollupOrderFromPackages,
  unlinkPackageEnvioEcomBinding,
  updateOrderShipment,
} from "../lib/order-shipments";
import { isSplitShipmentList } from "../lib/order-shipments-logic";
import { packageLabelLookup, pickEnvioEcomLabelRefs, shipmentRefBelongsToSibling } from "../lib/envioecom-label-refs";
import {
  controlTowerSince,
  hasEnvioEcomTowerBinding,
  parseControlTowerKind,
  parseControlTowerPeriod,
  pickControlTowerLabels,
  summarizeControlTower,
  type ControlTowerCandidate,
} from "../lib/shipping-control-tower";
import { closeOpenReshipmentIfLabelTracked } from "../lib/reshipment-label-tracked-apply";
import { refreshShippingQueueForOrder } from "../lib/shipping-queue-allocator";
import {
  carrierDeclaredLimitFromQuote,
  claimEnvioEcomCreateSlot,
  fitDeclaredShipmentItems,
  isJtCarrier,
  quoteProductsForCarriers,
  releaseEnvioEcomCreateSlot,
} from "../lib/envioecom-declared-cap";
import {
  EnvioEcomApiError,
  appendStatusHistory,
  cancelShipment,
  createShipments,
  digitsOnly,
  extractCreatedShipment,
  envioEcomCreateResultError,
  forcedEnvioEcomExternalOrderNumber,
  generateLabels,
  getDefaultCarriersFromEnv,
  getDefaultPackageDims,
  getWebhookConfig,
  consolidateOrderIntoSinglePackage,
  clampEnvioEcomDim,
  clampEnvioEcomWeight,
  clampEnvioEcomDeclaredValue,
  ENVIOECOM_MAX_DECLARED_VALUE,
  getDefaultDeclaredValue,
  isAwaitingPaymentStatus,
  isDeliveredStatus,
  getCurrentEnvioEcomOriginCep,
  envioecomLabelDownloadName,
  isEnvioEcomCancelStatus,
  isInTransitStatus,
  isLabelReadyStatus,
  shouldPollEnvioEcomStatus,
  nextEnvioEcomExternalOrderNumber,
  isProvisionalEnvioEcomBarcode,
  isEnvioEcomPanelShipmentId,
  mergeStatusHistoryWithTimeline,
  parseCarriersInput,
  pickBestBarcode,
  quoteFreight,
  registerWebhook,
  resolveLiveShipmentRefs,
  runWithEnvioEcomAuth,
  type EnvioEcomCreateShipmentInput,
  type StatusHistoryEntry,
} from "../lib/envioecom";
import {
  ENVIOECOM_LABEL_POOL_MAX,
  ENVIOECOM_SHIPMENT_ITEM_NAME_DEFAULT,
  ENVIOECOM_SHIPMENT_ITEM_NAME_KEY,
  ENVIOECOM_SHIPMENT_ITEM_QTY_DEFAULT,
  ENVIOECOM_SHIPMENT_ITEM_QTY_KEY,
  ENVIOECOM_SHIPMENT_ITEM_QTY_MAX,
  ENVIOECOM_SHIPMENT_ITEM_VALUE_KEY,
  parseShipmentDeclaredValue,
  parseShipmentItemQuantity,
  validateDeclaredValueRange,
  validateLabelPoolInput,
} from "../lib/envioecom-label-pool";
import {
  consumeShipmentLabelProfile,
  readShipmentLabelSettings,
  saveShipmentLabelFallback,
  saveShipmentLabelPool,
  saveShipmentLabelValueRange,
} from "../lib/envioecom-label-pool-store";
import {
  createEnvioEcomAccount,
  deleteEnvioEcomAccount,
  hasAnyEnvioEcomAccount,
  listConfiguredEnvioEcomAuths,
  listEnvioEcomAccountsPublic,
  resolveEnvioEcomInventoryPool,
  updateEnvioEcomAccount,
  withEnvioEcomAccount,
  withEnvioEcomAccountFallback,
} from "../lib/envioecom-accounts";
import {
  estimateDistanceKmToCustomerCity,
  pickLatestPackageLocation,
} from "../lib/geo-distance";

const router: IRouter = Router();

type OrderProduct = {
  id?: string;
  name?: string;
  quantity?: number;
  price?: number;
  weight?: number;
  length?: number;
  height?: number;
  width?: number;
};

function parseProducts(raw: unknown): OrderProduct[] {
  if (Array.isArray(raw)) return raw as OrderProduct[];
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as OrderProduct[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

async function replyFreightError(
  err: unknown,
  res: import("express").Response,
  orderId: string,
): Promise<void> {
  if (err instanceof OrderShipmentError || err instanceof CarrierLossError) {
    res.status(err.status).json(await withDeliveryCorrection(orderId, { error: err.code, message: err.message }));
    return;
  }
  if (err instanceof EnvioEcomApiError) {
    const status = err.status >= 400 && err.status < 600 ? err.status : 502;
    const detailText = formatEnvioEcomDetails(err.details);
    res.status(status).json(await withDeliveryCorrection(orderId, {
      error: err.code || "ENVIOECOM_ERROR",
      message: detailText ? `${err.message} ${detailText}` : err.message,
      details: err.details,
    }));
    return;
  }
  mapApiError(err, res);
}

function mapApiError(err: unknown, res: import("express").Response): void {
  if (err instanceof OrderShipmentError || err instanceof CarrierLossError) {
    res.status(err.status).json({ error: err.code, message: err.message });
    return;
  }
  if (err instanceof EnvioEcomApiError) {
    const status = err.status >= 400 && err.status < 600 ? err.status : 502;
    console.error("[EnvioEcom] API error:", {
      status: err.status,
      code: err.code,
      message: err.message,
      details: err.details,
    });
    const detailText = formatEnvioEcomDetails(err.details);
    res.status(status).json({
      error: err.code || "ENVIOECOM_ERROR",
      message: detailText ? `${err.message} ${detailText}` : err.message,
      details: err.details,
    });
    return;
  }
  console.error("[EnvioEcom]", err);
  res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro na integração EnvioEcom." });
}

function formatEnvioEcomDetails(details: unknown): string {
  if (!details) return "";
  if (typeof details === "string") return details;
  if (Array.isArray(details)) return details.map(String).join("; ");
  if (typeof details === "object") {
    const entries = Object.entries(details as Record<string, unknown>);
    if (!entries.length) return "";
    return entries
      .map(([key, value]) => {
        if (Array.isArray(value)) return `${key}: ${value.join(", ")}`;
        if (value && typeof value === "object") return `${key}: ${JSON.stringify(value)}`;
        return `${key}: ${String(value)}`;
      })
      .join(" | ");
  }
  return String(details);
}

function formatCpfCnpj(raw: string): string {
  const digits = digitsOnly(raw);
  if (digits.length === 11) {
    return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`;
  }
  if (digits.length === 14) {
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
  }
  return raw.trim();
}

function formatMoneyString(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "0.00";
  return n.toFixed(2);
}

function formatWeightString(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "0.300";
  return Math.min(30, Math.max(0.3, n)).toFixed(3);
}

function formatDimString(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "2";
  return String(Math.min(100, Math.max(2, Math.round(n))));
}

/** Create EnvioEcom: sempre 1 linha. Com lista, a linha é a próxima opção. Pedido/catálogo não entram. */
function buildShipmentLabelItem(profile: {
  name: string;
  quantity: number;
  declaredValue: number;
}) {
  return [
    {
      name: profile.name,
      quantity: profile.quantity,
      unit_cost: profile.declaredValue,
    },
  ];
}

function buildQuoteProductsFromOrder(order: typeof ordersTable.$inferSelect) {
  const pack = consolidateOrderIntoSinglePackage({
    products: parseProducts(order.products),
    fallbackSubtotal: Number(order.subtotal || order.total || 0),
  });
  // Sempre 1 pacote — evita a EnvioEcom empilhar altura×qtd dos defaults e estourar 100cm.
  return [pack];
}

function buildPackageFromProducts(products: ReturnType<typeof buildQuoteProductsFromOrder>) {
  const defaults = getDefaultPackageDims();
  const first = products[0];
  const weight = clampEnvioEcomWeight(
    products.reduce((sum, p) => sum + p.weight * Math.max(1, p.quantity || 1), 0) || defaults.weight,
  );
  const height = clampEnvioEcomDim(
    products.length <= 1
      ? (first?.height || defaults.height)
      : products.reduce((sum, p) => sum + p.height * Math.max(1, p.quantity || 1), 0),
  );
  const length = clampEnvioEcomDim(
    Math.max(...products.map((p) => p.length), first?.length || defaults.length),
  );
  const width = clampEnvioEcomDim(
    Math.max(...products.map((p) => p.width), first?.width || defaults.width),
  );
  const cost = clampEnvioEcomDeclaredValue(
    products.reduce((sum, p) => sum + p.price * Math.max(1, p.quantity || 1), 0),
  );
  return { weight, height, length, width, cost };
}

async function loadOrderForAdmin(req: import("express").Request, orderId: string) {
  const adminScope = getAdminScope(req);
  if (!adminScope) return { error: "UNAUTHORIZED" as const };
  if (!adminScope.hasGlobalAccess && !adminScope.sellerCode) {
    return { error: "FORBIDDEN" as const };
  }

  const rows = await db.select().from(ordersTable).where(eq(ordersTable.id, orderId)).limit(1);
  const order = rows[0];
  if (!order) return { error: "NOT_FOUND" as const };
  if (!adminScope.hasGlobalAccess && order.sellerCode !== adminScope.sellerCode) {
    return { error: "FORBIDDEN" as const };
  }
  return { order, adminScope };
}

async function loadCustomerCarrierNotes(orderId: string, document: string | null | undefined) {
  const cpf = cpfForRelatedShipments(document);
  if (!cpf) return [];
  const others = await db
    .select({
      id: ordersTable.id,
      envioecomDeliveryMode: ordersTable.envioecomDeliveryMode,
      envioecomStatus: ordersTable.envioecomStatus,
    })
    .from(ordersTable)
    .where(and(
      inArray(ordersTable.status, ["paid", "completed"]),
      ne(ordersTable.id, orderId),
      sql`REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${ordersTable.clientDocument}, '.', ''), '-', ''), '/', ''), ' ', ''), CHAR(9), '') = ${cpf}`,
    ))
    .orderBy(desc(ordersTable.createdAt))
    .limit(RELATED_SHIPMENTS_SCAN_LIMIT);
  if (!others.length) return [];
  const packages = await db
    .select({
      orderId: orderShipmentsTable.orderId,
      envioecomDeliveryMode: orderShipmentsTable.envioecomDeliveryMode,
      envioecomStatus: orderShipmentsTable.envioecomStatus,
    })
    .from(orderShipmentsTable)
    .where(inArray(orderShipmentsTable.orderId, others.map((row) => row.id)));
  const byOrder = new Map<string, Array<{ deliveryMode: string | null; status: string | null }>>();
  for (const pkg of packages) {
    const list = byOrder.get(pkg.orderId) ?? [];
    list.push({ deliveryMode: pkg.envioecomDeliveryMode, status: pkg.envioecomStatus });
    byOrder.set(pkg.orderId, list);
  }
  return buildCustomerCarrierNotes(others.map((row) => ({
    deliveryMode: row.envioecomDeliveryMode,
    status: row.envioecomStatus,
    packages: byOrder.get(row.id) ?? [],
  })));
}

async function requirePackageForSplit(
  order: typeof ordersTable.$inferSelect,
  body: unknown,
): Promise<{ packages: Awaited<ReturnType<typeof listOrderShipments>>; pkg: Awaited<ReturnType<typeof getOrderShipment>> }> {
  const packages = await listOrderShipments(order.id);
  const packageId = readPackageId(body);
  if (!isSplitShipmentList(packages)) {
    if (!packageId) return { packages, pkg: null };
    const pkg = await getOrderShipment(order.id, packageId);
    if (!pkg) {
      throw new OrderShipmentError(404, "PACKAGE_NOT_FOUND", "Pacote de envio não encontrado neste pedido.");
    }
    return { packages, pkg };
  }
  if (!packageId) {
    throw new OrderShipmentError(
      400,
      "NEED_PACKAGE_ID",
      "Este pedido está dividido. Informe o pacote (Minas, Motoboy ou Foz) para cotar, criar ou gerar a etiqueta.",
    );
  }
  const pkg = await getOrderShipment(order.id, packageId);
  if (!pkg) {
    throw new OrderShipmentError(404, "PACKAGE_NOT_FOUND", "Pacote de envio não encontrado neste pedido.");
  }
  return { packages, pkg };
}

function publicTrackingPayload(order: typeof ordersTable.$inferSelect, packages?: Awaited<ReturnType<typeof listOrderShipments>>) {
  const history = Array.isArray(order.envioecomStatusHistory)
    ? (order.envioecomStatusHistory as StatusHistoryEntry[])
    : [];

  return {
    orderId: order.id,
    orderNumber: order.orderNumber ?? null,
    enviado: !!order.enviado,
    trackingCode: order.trackingCode || order.envioecomBarcode || order.superfreteTracking || null,
    barcode: order.envioecomBarcode || order.superfreteTracking || null,
    deliveryMode: order.envioecomDeliveryMode || null,
    status: order.envioecomStatus || null,
    superfreteStatus: order.superfreteStatus || null,
    superfreteTracking: order.superfreteTracking || null,
    superfreteServiceId: order.superfreteServiceId ?? null,
    statusUpdatedAt: order.envioecomStatusUpdatedAt?.toISOString?.() ?? null,
    history,
    labelUrl: order.envioecomLabelUrl || null,
    hasShipment: Boolean(order.envioecomBarcode || order.envioecomShipmentId || order.superfreteOrderId)
      || Boolean(packages?.some((pkg) => pkg.envioecomBarcode || pkg.envioecomShipmentId || pkg.superfreteOrderId)),
    packages: Array.isArray(packages) ? packages.map(mapOrderShipmentPublic) : undefined,
  };
}

function readAccountId(body: unknown): string | undefined {
  const raw = (body as { accountId?: unknown; account_id?: unknown } | null)?.accountId
    ?? (body as { account_id?: unknown } | null)?.account_id;
  const id = String(raw || "").trim();
  return id || undefined;
}

async function persistEnvioEcomAccountId(orderId: string, accountId: string | null | undefined) {
  const id = String(accountId || "").trim();
  if (!id) return;
  await db
    .update(ordersTable)
    .set({ envioecomAccountId: id, updatedAt: new Date() })
    .where(eq(ordersTable.id, orderId));
}

/** Solta o envio no Yury para cotar/criar etiqueta nova. O cancelamento na EE pode continuar em fila. */
async function unlinkEnvioEcomBinding(
  order: typeof ordersTable.$inferSelect,
  opts?: { clearStatus?: boolean },
) {
  const barcode = String(order.envioecomBarcode || "").trim();
  const tracking = String(order.trackingCode || "").trim();
  const eeLabel = String((order as { envioecomLabelUrl?: string | null }).envioecomLabelUrl || "").trim();
  const trackingLabel = String(order.trackingLabelUrl || "").trim();
  await db
    .update(ordersTable)
    .set({
      envioecomShipmentId: null,
      envioecomBarcode: null,
      envioecomTrackingKey: null,
      envioecomLabelUrl: null,
      envioecomFreightCost: null,
      envioecomDeliveryMode: null,
      trackingLabelUrl: trackingLabel && eeLabel && trackingLabel !== eeLabel ? order.trackingLabelUrl : null,
      ...(tracking && barcode && tracking !== barcode ? {} : { trackingCode: null }),
      ...(opts?.clearStatus
        ? {
            envioecomStatus: null,
            envioecomStatusUpdatedAt: null,
            envioecomStatusHistory: [],
          }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(ordersTable.id, order.id));
  queueReportanaOrderSync(order.id);
}

function isBenignEnvioEcomCancelError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || "");
  const code = err instanceof EnvioEcomApiError ? String(err.code || "") : "";
  return (
    /cancelad/i.test(msg) ||
    /já\s+cancel/i.test(msg) ||
    /already\s+cancel/i.test(msg) ||
    /aguardando\s+cancelamento/i.test(msg) ||
    /ALREADY_CANCEL/i.test(code)
  );
}

async function resolveLiveForOrder(
  order: typeof ordersTable.$inferSelect,
  extra?: {
    shipmentId?: string;
    barcode?: string;
    accountId?: string;
    trackingKey?: string;
    externalOrderNumber?: string;
    strictIdentifier?: boolean;
  },
) {
  const preferred =
    extra?.accountId ||
    String((order as { envioecomAccountId?: string | null }).envioecomAccountId || "") ||
    undefined;
  const parentWithChild =
    !String(order.parentOrderId || "").trim() && (await orderHasReshipmentChild(order.id));
  const strictIdentifier = Boolean(extra?.strictIdentifier);
  return withEnvioEcomAccountFallback(
    preferred,
    () =>
      resolveLiveShipmentRefs({
        shipmentId: extra?.shipmentId || (strictIdentifier ? undefined : order.envioecomShipmentId),
        barcode: extra?.barcode || (strictIdentifier ? undefined : order.envioecomBarcode || order.trackingCode),
        trackingKey: extra?.trackingKey || (strictIdentifier ? undefined : order.envioecomTrackingKey),
        externalOrderNumber: strictIdentifier
          ? extra?.externalOrderNumber
          : extra?.externalOrderNumber || order.envioecomExternalOrderNumber || String(order.orderNumber || ""),
        cpf: strictIdentifier ? undefined : order.clientDocument,
        destinationCep: strictIdentifier ? undefined : order.addressCep,
        recipientName: strictIdentifier ? undefined : order.clientName,
        allowCpfFallback: strictIdentifier ? false : !parentWithChild,
        strictIdentifier,
      }),
    (live) => Boolean(live.shipmentId || live.barcode),
  );
}

function publishEnvioEcomOrderRefresh(
  orderId: string,
  before: { status: string; barcode: string; enviado: boolean },
  after: { status: string; barcode: string; enviado: boolean },
) {
  const statusChanged = before.status.trim().toLowerCase() !== after.status.trim().toLowerCase();
  const barcodeChanged = before.barcode.trim() !== after.barcode.trim();
  const enviadoChanged = before.enviado !== after.enviado;
  if (!statusChanged && !barcodeChanged && !enviadoChanged) return;
  broadcastNotification({
    type: "order_updated",
    data: { id: orderId, envioecomStatus: after.status },
  });
}

async function closeReshipmentAfterLabelTracking(orderId: string): Promise<void> {
  try {
    await closeOpenReshipmentIfLabelTracked(orderId);
  } catch (err) {
    console.warn("[Reshipment] falha ao marcar reenvio enviado", orderId, err);
  }
}

async function applyShipmentStatusToOrder(params: {
  orderId: string;
  status: string;
  barcode?: string | null;
  shipmentId?: string | number | null;
  trackingKey?: string | null;
  deliveryMode?: string | null;
  freightCost?: string | number | null;
  externalOrderNumber?: string | null;
  accountId?: string | null;
  description?: string | null;
  location?: string | null;
  updatedAt?: string | null;
  timestamp?: number | null;
  source: string;
  /** Timeline completa da API — substitui histórico local genérico. */
  timeline?: StatusHistoryEntry[] | null;
  packageId?: string | null;
}) {
  const rows = await db.select().from(ordersTable).where(eq(ordersTable.id, params.orderId)).limit(1);
  const order = rows[0];
  if (!order) return { updated: false };

  const reclaim = await reclaimDuplicateEnvioEcomBinding({
    orderId: params.orderId,
    barcode: params.barcode,
    shipmentId: params.shipmentId,
  });
  if (reclaim.skipApply) return { updated: false };

  const packages = await listOrderShipments(order.id);
  const pkg = matchPackageForShipmentRefs(packages, {
    packageId: params.packageId,
    shipmentId: params.shipmentId,
    barcode: params.barcode,
  });

  if (pkg && packages.length >= 2) {
    const timeline = Array.isArray(params.timeline) ? params.timeline : [];
    const history = timeline.length
      ? mergeStatusHistoryWithTimeline(pkg.envioecomStatusHistory, timeline)
      : appendStatusHistory(pkg.envioecomStatusHistory, {
          status: params.status,
          description: params.description || null,
          location: params.location || null,
          updated_at: params.updatedAt || null,
          timestamp: params.timestamp ?? null,
          source: params.source,
        });

    const patch: Record<string, unknown> = {
      envioecomStatus: params.status,
      envioecomStatusUpdatedAt: new Date(),
      envioecomStatusHistory: history,
    };
    if (params.barcode) patch.envioecomBarcode = String(params.barcode);
    if (params.shipmentId != null && String(params.shipmentId)) {
      patch.envioecomShipmentId = String(params.shipmentId);
    }
    if (params.trackingKey) patch.envioecomTrackingKey = String(params.trackingKey);
    if (params.deliveryMode) patch.envioecomDeliveryMode = String(params.deliveryMode);
    if (params.freightCost != null && String(params.freightCost) !== "") {
      patch.envioecomFreightCost = String(params.freightCost);
    }
    if (params.externalOrderNumber) {
      patch.envioecomExternalOrderNumber = String(params.externalOrderNumber);
    }
    if (params.accountId) patch.envioecomAccountId = String(params.accountId);

    if (isInTransitStatus(params.status) || isDeliveredStatus(params.status)) {
      patch.enviado = true;
      if (!pkg.enviado) patch.enviadoAt = pkg.enviadoAt ?? new Date();
      // Coleta/trânsito marca Enviado. Baixa de estoque só no botão Dar baixa agora.
    }

    await updateOrderShipment(pkg.id, patch);
    const refreshed = await rollupOrderFromPackages(order.id);
    void refreshShippingQueueForOrder(order.id);
    publishEnvioEcomOrderRefresh(order.id, {
      status: String(pkg.envioecomStatus || ""),
      barcode: String(pkg.envioecomBarcode || ""),
      enviado: Boolean(pkg.enviado),
    }, {
      status: params.status,
      barcode: String(params.barcode || pkg.envioecomBarcode || ""),
      enviado: Boolean(patch.enviado ?? pkg.enviado),
    });
    if (refreshed.every((row) => isDeliveredStatus(String(row.envioecomStatus || "")))) {
      void grantInsuranceCashbackIfEligible(order).catch((err) => {
        console.warn("[EnvioEcom] insurance cashback failed", order.id, err);
      });
    }
    if (params.source !== "cancel") await closeReshipmentAfterLabelTracking(order.id);
    await noteCarrierLoss(order, params, pkg.id, pkg.envioecomDeliveryMode);
    if (params.source !== "create-refresh") {
      announceTrackingCode(order.id, pkg.envioecomBarcode, params.barcode);
    }
    announcePosted({
      orderId: order.id,
      packageKey: pkg.id,
      previousStatus: pkg.envioecomStatus,
      nextStatus: params.status,
      trackingCode: params.barcode || pkg.envioecomBarcode,
    });
    announceDelivered({
      orderId: order.id,
      packageKey: pkg.id,
      previousStatus: pkg.envioecomStatus,
      nextStatus: params.status,
      trackingCode: params.barcode || pkg.envioecomBarcode,
    });
    announceOutForDelivery({
      orderId: order.id,
      packageKey: pkg.id,
      previousStatus: pkg.envioecomStatus,
      nextStatus: params.status,
      trackingCode: params.barcode || pkg.envioecomBarcode,
    });
    queueReportanaOrderSync(order.id);
    return { updated: true };
  }

  const timeline = Array.isArray(params.timeline) ? params.timeline : [];
  const history = timeline.length
    ? mergeStatusHistoryWithTimeline(order.envioecomStatusHistory, timeline)
    : appendStatusHistory(order.envioecomStatusHistory, {
        status: params.status,
        description: params.description || null,
        location: params.location || null,
        updated_at: params.updatedAt || null,
        timestamp: params.timestamp ?? null,
        source: params.source,
      });

  const patch: Record<string, unknown> = {
    envioecomStatus: params.status,
    envioecomStatusUpdatedAt: new Date(),
    envioecomStatusHistory: history,
    updatedAt: new Date(),
  };

  if (params.barcode) {
    patch.envioecomBarcode = String(params.barcode);
    // Atualiza sempre: barcode pode mudar após pagamento (EC... → código da transportadora)
    patch.trackingCode = String(params.barcode);
  }
  if (params.shipmentId != null && String(params.shipmentId)) {
    patch.envioecomShipmentId = String(params.shipmentId);
  }
  if (params.trackingKey) patch.envioecomTrackingKey = String(params.trackingKey);
  if (params.deliveryMode) patch.envioecomDeliveryMode = String(params.deliveryMode);
  if (params.freightCost != null && String(params.freightCost) !== "") {
    patch.envioecomFreightCost = String(params.freightCost);
  }
  if (params.externalOrderNumber) {
    patch.envioecomExternalOrderNumber = String(params.externalOrderNumber);
  }
  if (params.accountId) {
    patch.envioecomAccountId = String(params.accountId);
  }

  // Só liga enviado na postagem real. Nunca desliga: se o admin marcou à mão,
  // Sync/webhook/etiqueta não podem voltar a pendente (risco de reenvio).
  if (isInTransitStatus(params.status) || isDeliveredStatus(params.status)) {
    patch.enviado = true;
    if (!order.enviado) {
      const existingAt = (order as { enviadoAt?: Date | null }).enviadoAt;
      patch.enviadoAt = existingAt ?? new Date();
    }
    // Coleta/trânsito marca Enviado. Baixa de estoque só no botão Dar baixa agora.
  }
  if (isDeliveredStatus(params.status) && order.status !== "cancelled") {
    patch.status = "completed";
  }

  await db.update(ordersTable).set(patch).where(eq(ordersTable.id, order.id));
  void refreshShippingQueueForOrder(order.id);
  publishEnvioEcomOrderRefresh(order.id, {
    status: String(order.envioecomStatus || ""),
    barcode: String(order.envioecomBarcode || order.trackingCode || ""),
    enviado: Boolean(order.enviado),
  }, {
    status: params.status,
    barcode: String(params.barcode || order.envioecomBarcode || order.trackingCode || ""),
    enviado: Boolean(patch.enviado ?? order.enviado),
  });
  if (isDeliveredStatus(params.status)) {
    void grantInsuranceCashbackIfEligible(order).catch((err) => {
      console.warn("[EnvioEcom] insurance cashback failed", order.id, err);
    });
  }
  if (params.source !== "cancel") await closeReshipmentAfterLabelTracking(order.id);
  await noteCarrierLoss(order, params, null, order.envioecomDeliveryMode);
  if (params.source !== "create-refresh") {
    announceTrackingCode(order.id, order.envioecomBarcode || order.trackingCode, params.barcode);
  }
  announcePosted({
    orderId: order.id,
    packageKey: "order",
    previousStatus: order.envioecomStatus,
    nextStatus: params.status,
    trackingCode: params.barcode || order.envioecomBarcode || order.trackingCode,
  });
  announceDelivered({
    orderId: order.id,
    packageKey: "order",
    previousStatus: order.envioecomStatus,
    nextStatus: params.status,
    trackingCode: params.barcode || order.envioecomBarcode || order.trackingCode,
  });
  announceOutForDelivery({
    orderId: order.id,
    packageKey: "order",
    previousStatus: order.envioecomStatus,
    nextStatus: params.status,
    trackingCode: params.barcode || order.envioecomBarcode || order.trackingCode,
  });
  queueReportanaOrderSync(order.id);
  return { updated: true };
}

async function noteCarrierLoss(
  order: typeof ordersTable.$inferSelect,
  params: {
    status: string;
    description?: string | null;
    timeline?: StatusHistoryEntry[] | null;
    deliveryMode?: string | null;
    updatedAt?: string | null;
    timestamp?: number | null;
    packageId?: string | null;
  },
  packageId: string | null,
  savedDeliveryMode?: string | null,
) {
  const carrier = String(params.deliveryMode || savedDeliveryMode || "").trim();
  let occurredAt: Date | null = null;
  if (typeof params.timestamp === "number" && params.timestamp > 0) {
    const ms = params.timestamp > 1e12 ? params.timestamp : params.timestamp * 1000;
    const parsed = new Date(ms);
    if (!Number.isNaN(parsed.getTime())) occurredAt = parsed;
  } else if (params.updatedAt) {
    const parsed = new Date(params.updatedAt);
    if (!Number.isNaN(parsed.getTime())) occurredAt = parsed;
  }
  try {
    await recordCarrierLossFromStatus({
      order,
      packageId: packageId || params.packageId,
      status: params.status,
      description: params.description,
      timeline: params.timeline,
      deliveryMode: carrier || null,
      occurredAt,
    });
  } catch (err) {
    console.warn("[EnvioEcom] carrier loss record failed", order.id, err);
  }
}

// --------------------------------------------------------------------------
// GET /api/admin/envioecom/status — health / config
// --------------------------------------------------------------------------
router.get("/admin/envioecom/status", requireAdminAuth, forbidSellerStaff, async (_req, res) => {
  const accounts = await listEnvioEcomAccountsPublic();
  res.json({
    configured: await hasAnyEnvioEcomAccount(),
    hasPermanentToken: Boolean(String(process.env.ENVIOECOM_TOKEN || "").trim()),
    baseUrl: String(process.env.ENVIOECOM_BASE_URL || "https://envioecom.com.br/api/v1/whitelabel"),
    accounts,
  });
});

// --------------------------------------------------------------------------
// CRUD contas EnvioEcom extras (Configurações). Token/senha não voltam no GET.
// --------------------------------------------------------------------------
router.get("/admin/envioecom/accounts", requireAdminAuth, forbidSellerStaff, async (_req, res) => {
  try {
    const accounts = await listEnvioEcomAccountsPublic();
    res.json({
      ok: true,
      accounts,
      configured: accounts.some((account) => account.configured),
    });
  } catch (err) {
    mapApiError(err, res);
  }
});

router.post("/admin/envioecom/accounts", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    const account = await createEnvioEcomAccount({
      name: String(req.body?.name || ""),
      token: req.body?.token != null ? String(req.body.token) : undefined,
      email: req.body?.email != null ? String(req.body.email) : undefined,
      password: req.body?.password != null ? String(req.body.password) : undefined,
      originCep: req.body?.originCep != null ? String(req.body.originCep) : undefined,
    });
    res.json({ ok: true, account });
  } catch (err) {
    mapApiError(err, res);
  }
});

router.put("/admin/envioecom/accounts/:id", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    const account = await updateEnvioEcomAccount(String(req.params.id || ""), {
      name: req.body?.name != null ? String(req.body.name) : undefined,
      token: req.body?.token != null ? String(req.body.token) : undefined,
      email: req.body?.email != null ? String(req.body.email) : undefined,
      password: req.body?.password != null ? String(req.body.password) : undefined,
      originCep: req.body?.originCep != null ? String(req.body.originCep) : undefined,
    });
    res.json({ ok: true, account });
  } catch (err) {
    mapApiError(err, res);
  }
});

router.delete("/admin/envioecom/accounts/:id", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    await deleteEnvioEcomAccount(String(req.params.id || ""));
    res.json({ ok: true });
  } catch (err) {
    mapApiError(err, res);
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/envioecom/orders/:id/quote
// --------------------------------------------------------------------------
router.post("/admin/envioecom/orders/:id/quote", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    if (!(await hasAnyEnvioEcomAccount())) {
      res.status(503).json({ error: "NOT_CONFIGURED", message: "EnvioEcom não configurado (cadastre uma API em Configurações ou ENVIOECOM_TOKEN)." });
      return;
    }

    const orderId = String(req.params.id || "").trim();
    const loaded = await loadOrderForAdmin(req, orderId);
    if ("error" in loaded) {
      res.status(loaded.error === "NOT_FOUND" ? 404 : loaded.error === "UNAUTHORIZED" ? 401 : 403).json({
        error: loaded.error,
        message: "Pedido não encontrado ou sem permissão.",
      });
      return;
    }

    const { order } = loaded;
    const cep = digitsOnly(order.addressCep);
    if (cep.length !== 8) {
      res.status(400).json(await withDeliveryCorrection(order.id, { error: "INVALID_ADDRESS", message: "Pedido sem CEP de destino válido." }));
      return;
    }

    const carriers =
      parseCarriersInput(req.body?.carriers) || getDefaultCarriersFromEnv();
    const quoted = quoteProductsForCarriers(buildQuoteProductsFromOrder(order), carriers, carriers);
    const products = quoted.products;
    const { result: quote, accountId } = await withEnvioEcomAccount(readAccountId(req.body), async () =>
      quoteFreight({
        postal_code_destination: cep,
        products,
        ...(carriers ? { carriers } : {}),
      }),
    );

    const rawQuotes = quote.quotes || [];
    const quotes = await lossAlertsForDestination({
      destination: {
        city: order.addressCity,
        state: order.addressState,
        cep,
        neighborhood: order.addressNeighborhood,
      },
      quotes: rawQuotes,
    });
    const customerCarriers = await loadCustomerCarrierNotes(order.id, order.clientDocument);
    const quotesWithCustomer = quotes.map((item) => ({
      ...item,
      customerCarrier: matchCustomerCarrier(item.carrier, customerCarriers),
    }));

    res.json({
      orderId: order.id,
      orderNumber: order.orderNumber,
      destinationCep: cep,
      products,
      carriers: carriers || null,
      quotes: quotesWithCustomer,
      customerCarriers,
      unavailable_carriers: quote.unavailable_carriers || [],
      origin_zipcode: quote.origin_zipcode || null,
      accountId,
    });
  } catch (err) {
    await replyFreightError(err, res, String(req.params.id || ""));
  }
});

router.get("/admin/envioecom/loss-blacklist", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = getAdminScope(req);
    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Não autenticado." });
      return;
    }
    if (!adminScope.hasGlobalAccess) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão." });
      return;
    }
    const result = await listCarrierLossBlacklist({
      query: String(req.query.q || ""),
      includeRemoved: String(req.query.includeRemoved || "") === "1",
    });
    res.json({ ok: true, items: result.items, truncated: result.truncated, peer: result.peer });
  } catch (err) {
    console.error("[EnvioEcom] loss-blacklist list error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar a lista negra." });
  }
});

router.post("/admin/envioecom/orders/:id/loss-blacklist", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const orderId = String(req.params.id || "").trim();
    const loaded = await loadOrderForAdmin(req, orderId);
    if ("error" in loaded) {
      res.status(loaded.error === "NOT_FOUND" ? 404 : loaded.error === "UNAUTHORIZED" ? 401 : 403).json({
        error: loaded.error,
        message: "Pedido não encontrado ou sem permissão.",
      });
      return;
    }
    const { order } = loaded;
    const { pkg } = await requirePackageForSplit(order, req.body);
    const carrier = String(req.body?.carrier || pkg?.envioecomDeliveryMode || order.envioecomDeliveryMode || "").trim();
    const result = await markManualCarrierLoss({
      order,
      packageId: pkg?.id || "",
      carrierLabel: carrier,
    });
    recordAdminActivity(
      req,
      order.id,
      "envioecom",
      "Lista negra de extravio",
      `${result.carrierLabel} · ${result.phrase}`,
    );
    res.json({ ok: true, listed: true, carrier: result.carrierLabel, phrase: result.phrase });
  } catch (err) {
    mapApiError(err, res);
  }
});

router.delete("/admin/envioecom/orders/:id/loss-blacklist", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const orderId = String(req.params.id || "").trim();
    const loaded = await loadOrderForAdmin(req, orderId);
    if ("error" in loaded) {
      res.status(loaded.error === "NOT_FOUND" ? 404 : loaded.error === "UNAUTHORIZED" ? 401 : 403).json({
        error: loaded.error,
        message: "Pedido não encontrado ou sem permissão.",
      });
      return;
    }
    const { order } = loaded;
    const { pkg } = await requirePackageForSplit(order, req.body);
    const removed = await clearCarrierLoss(order.id, pkg?.id || "");
    if (!removed) {
      res.status(404).json({ error: "NOT_LISTED", message: "Este pedido não está na lista negra de extravio." });
      return;
    }
    recordAdminActivity(req, order.id, "envioecom", "Tirou da lista negra de extravio");
    res.json({ ok: true, listed: false });
  } catch (err) {
    mapApiError(err, res);
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/envioecom/orders/:id/create
// body: { shipping_company, freight_cost?, delivery_time?, defer_payment? }
// --------------------------------------------------------------------------
router.post("/admin/envioecom/orders/:id/create", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    if (!(await hasAnyEnvioEcomAccount())) {
      res.status(503).json({ error: "NOT_CONFIGURED", message: "EnvioEcom não configurado." });
      return;
    }

    const orderId = String(req.params.id || "").trim();
    const loaded = await loadOrderForAdmin(req, orderId);
    if ("error" in loaded) {
      res.status(loaded.error === "NOT_FOUND" ? 404 : loaded.error === "UNAUTHORIZED" ? 401 : 403).json({
        error: loaded.error,
        message: "Pedido não encontrado ou sem permissão.",
      });
      return;
    }

    const { order } = loaded;
    if (openEditBalance(coverageInputFromOrderRow(order, "books")) > 0) {
      res.status(409).json({ error: "OPEN_BALANCE", message: OPEN_BALANCE_HOLD_MESSAGE });
      return;
    }
    const { pkg: targetPackage } = await requirePackageForSplit(order, req.body);
    if (targetPackage && packageHasEnvioEcomBinding(targetPackage) && !isEnvioEcomCancelStatus(targetPackage.envioecomStatus)) {
      res.status(409).json({
        error: "SHIPMENT_EXISTS",
        message: `O pacote ${targetPackage.inventoryPool} já tem envio EnvioEcom. Cancele esse EE para criar outro.`,
        packageId: targetPackage.id,
      });
      return;
    }

    const guardKey = `${order.id}:${targetPackage?.id || ""}`;
    const blocked = claimEnvioEcomCreateSlot(guardKey);
    if (blocked) {
      res.status(409).json({ error: "CREATE_IN_PROGRESS", message: blocked });
      return;
    }
    let createdShipment = false;
    try {

    const shippingCompany = String(req.body?.shipping_company || "").trim();
    if (!shippingCompany) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Informe shipping_company (nome exato da cotação)." });
      return;
    }

    const cepDestino = digitsOnly(order.addressCep);
    if (cepDestino.length !== 8) {
      res.status(400).json(await withDeliveryCorrection(order.id, { error: "INVALID_ADDRESS", message: "Pedido sem CEP de destino válido." }));
      return;
    }

    const quoteProducts = buildQuoteProductsFromOrder(order);
    const pack = buildPackageFromProducts(quoteProducts);
    // orderId único na EnvioEcom (evita DUPLICATE_ORDER em retentativas; sufixo novo após cancelar)
    let externalOrderNumber = targetPackage
      ? nextPackageEnvioEcomExternalOrderNumber(order, targetPackage)
      : nextEnvioEcomExternalOrderNumber(order);
    const freightCost = formatMoneyString(req.body?.freight_cost ?? order.shippingCost ?? pack.cost ?? 0);
    const deliveryTimeRaw = String(req.body?.delivery_time ?? "1").replace(/\D/g, "") || "1";
    const deliveryTime = String(Math.max(1, Number(deliveryTimeRaw) || 1));
    const selectedAccountId =
      readAccountId(req.body)
      || String((targetPackage?.envioecomAccountId || (order as { envioecomAccountId?: string | null }).envioecomAccountId || ""))
      || undefined;
    const { result: originPack, accountId } = await withEnvioEcomAccount(selectedAccountId, async () => {
      let cepOrigem = digitsOnly(String(req.body?.cep_origem || getCurrentEnvioEcomOriginCep() || ""));
      if (cepOrigem.length !== 8) {
        try {
          const carriers =
            parseCarriersInput(req.body?.carriers) || getDefaultCarriersFromEnv();
          const quote = await quoteFreight({
            postal_code_destination: cepDestino,
            products: quoteProducts,
            ...(carriers ? { carriers } : {}),
          });
          cepOrigem = digitsOnly(String(quote.origin_zipcode || ""));
        } catch {
          // fallback abaixo
        }
      }
      return { cepOrigem };
    });
    const cepOrigem = originPack.cepOrigem;
    if (cepOrigem.length !== 8) {
      res.status(400).json({
        error: "MISSING_ORIGIN_CEP",
        message:
          "CEP de origem obrigatório. Informe o CEP na conta EnvioEcom (Configurações) ou ENVIOECOM_ORIGIN_CEP.",
      });
      return;
    }

    const phone = digitsOnly(order.clientPhone);
    const document = formatCpfCnpj(order.clientDocument);
    const documentDigits = digitsOnly(order.clientDocument);
    const uf = String(order.addressState || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 2);
    const logradouro = String(order.addressStreet || "").trim();
    const bairro = String(order.addressNeighborhood || "").trim();
    const localidade = String(order.addressCity || "").trim();
    const number = String(order.addressNumber || "").trim() || "S/N";
    const email = String(order.clientEmail || "").trim().toLowerCase();

    if (documentDigits.length !== 11 && documentDigits.length !== 14) {
      res.status(400).json(await withDeliveryCorrection(order.id, {
        error: "INVALID_DOCUMENT",
        message: "CPF/CNPJ do pedido inválido para criar envio EnvioEcom.",
      }));
      return;
    }
    if (phone.length < 10 || phone.length > 13) {
      res.status(400).json({
        error: "INVALID_PHONE",
        message: "Telefone do pedido inválido para criar envio EnvioEcom.",
      });
      return;
    }
    if (!logradouro || !bairro || !localidade || uf.length !== 2) {
      res.status(400).json(await withDeliveryCorrection(order.id, {
        error: "INVALID_ADDRESS",
        message: "Endereço incompleto no pedido (rua, bairro, cidade e UF são obrigatórios).",
      }));
      return;
    }

    const labelProfile = await consumeShipmentLabelProfile();
    const labelItems = buildShipmentLabelItem(labelProfile);
    const declaredTotal = labelProfile.quantity * labelProfile.declaredValue;
    const jtLimit = isJtCarrier(shippingCompany) ? carrierDeclaredLimitFromQuote(req.body?.quote) : null;
    const fitted = fitDeclaredShipmentItems(labelItems, declaredTotal, shippingCompany, jtLimit);
    if (fitted.capped) {
      console.log("[EnvioEcom] declared-cap", {
        from: fitted.from,
        to: fitted.declaredCost,
        limit: fitted.limit,
        carrier: shippingCompany,
        accountId,
      });
    }

    const shipment: EnvioEcomCreateShipmentInput = {
      orderId: externalOrderNumber,
      shipping_company: shippingCompany,
      cep_origem: cepOrigem,
      cep_destino: cepDestino,
      freight_cost: freightCost,
      delivery_time: deliveryTime,
      height: formatDimString(pack.height),
      width: formatDimString(pack.width),
      length: formatDimString(pack.length),
      weight: formatWeightString(pack.weight),
      cost: formatMoneyString(fitted.declaredCost),
      name: String(order.clientName || "").trim().slice(0, 120) || "Cliente",
      document_number: document,
      phone_number: phone,
      email: email.includes("@") ? email : "noreply@yury-imports.com",
      logradouro,
      number,
      bairro,
      localidade,
      uf,
      ...(order.addressComplement ? { complemento: String(order.addressComplement).trim().slice(0, 60) } : {}),
      items: fitted.items.map((item) => ({
        name: item.name,
        quantity: item.quantity,
        unit_cost: Number(formatMoneyString(item.unit_cost)),
      })),
    };

    const rememberBurnedOrderNumber = async (burned: string) => {
      const value = String(burned || "").trim();
      if (!value) return;
      if (targetPackage) {
        await updateOrderShipment(targetPackage.id, { envioecomExternalOrderNumber: value });
        return;
      }
      await db
        .update(ordersTable)
        .set({ envioecomExternalOrderNumber: value, updatedAt: new Date() })
        .where(eq(ordersTable.id, order.id));
    };

    const postCreate = async (orderNumber: string) => {
      const payload = { ...shipment, orderId: orderNumber };
      console.log("[EnvioEcom] create payload", {
        orderId: payload.orderId,
        shipping_company: payload.shipping_company,
        cep_origem: payload.cep_origem,
        cep_destino: payload.cep_destino,
        freight_cost: payload.freight_cost,
        delivery_time: payload.delivery_time,
        dims: {
          h: payload.height,
          w: payload.width,
          l: payload.length,
          weight: payload.weight,
          cost: payload.cost,
        },
        uf: payload.uf,
        phone_len: phone.length,
        document_len: documentDigits.length,
        items: payload.items?.length || 0,
        itemName: labelProfile.name,
        itemValue: labelProfile.declaredValue,
      });
      const { result } = await withEnvioEcomAccount(accountId, async () =>
        createShipments({
          shipments: [payload],
          defer_payment: Boolean(req.body?.defer_payment),
        }),
      );
      console.log("[EnvioEcom] create response", JSON.stringify(result).slice(0, 4000));
      return result;
    };

    let created = await postCreate(externalOrderNumber);
    let extracted = extractCreatedShipment(created);
    let createError = envioEcomCreateResultError(created);

    if (!extracted.barcode && !extracted.shipmentId && createError?.code === "DUPLICATE_ORDER") {
      await rememberBurnedOrderNumber(externalOrderNumber);
      const rotated = forcedEnvioEcomExternalOrderNumber(
        externalOrderNumber,
        order,
        targetPackage?.inventoryPool,
      );
      console.log("[EnvioEcom] DUPLICATE_ORDER, retry", { from: externalOrderNumber, to: rotated });
      externalOrderNumber = rotated;
      created = await postCreate(externalOrderNumber);
      extracted = extractCreatedShipment(created);
      createError = envioEcomCreateResultError(created);
    }

    const barcode = extracted.barcode;
    const shipmentId = extracted.shipmentId;
    const status = extracted.status;
    const trackingKey = extracted.trackingKey;

    if (!barcode && !shipmentId) {
      if (createError?.code === "DUPLICATE_ORDER") {
        await rememberBurnedOrderNumber(externalOrderNumber);
      }
      const rawMessage = createError?.message || "A EnvioEcom recusou o envio.";
      const message = rawMessage.startsWith("EnvioEcom") ? rawMessage : `EnvioEcom: ${rawMessage}`;
      res.status(422).json(await withDeliveryCorrection(order.id, {
        error: createError?.code || "CREATE_REJECTED",
        message,
      }));
      return;
    }

    const history = appendStatusHistory(targetPackage?.envioecomStatusHistory || order.envioecomStatusHistory, {
      status,
      description: isAwaitingPaymentStatus(status)
        ? "Envio criado (aguardando pagamento na EnvioEcom)"
        : "Envio criado via EnvioEcom",
      updated_at: new Date().toISOString(),
      timestamp: Math.floor(Date.now() / 1000),
      source: "create",
    });

    if (targetPackage) {
      const eePool = await resolveEnvioEcomInventoryPool(accountId);
      await updateOrderShipment(targetPackage.id, {
        envioecomShipmentId: shipmentId,
        envioecomBarcode: barcode,
        envioecomTrackingKey: trackingKey,
        envioecomDeliveryMode: shippingCompany,
        envioecomStatus: status,
        envioecomStatusUpdatedAt: new Date(),
        envioecomStatusHistory: history,
        envioecomFreightCost: freightCost,
        envioecomExternalOrderNumber: externalOrderNumber,
        envioecomAccountId: accountId,
        envioecomLabelUrl: null,
        ...(eePool && !targetPackage.inventoryReserved ? { inventoryPool: eePool } : {}),
      });
      await rollupOrderFromPackages(order.id);
    } else {
      const eePool = await resolveEnvioEcomInventoryPool(accountId);
      await db
        .update(ordersTable)
        .set({
          envioecomShipmentId: shipmentId,
          envioecomBarcode: barcode,
          envioecomTrackingKey: trackingKey,
          envioecomDeliveryMode: shippingCompany,
          envioecomStatus: status,
          envioecomStatusUpdatedAt: new Date(),
          envioecomStatusHistory: history,
          envioecomFreightCost: freightCost,
          envioecomExternalOrderNumber: externalOrderNumber,
          envioecomAccountId: accountId,
          envioecomLabelUrl: null,
          trackingLabelUrl: null,
          ...(barcode ? { trackingCode: barcode } : {}),
          ...(eePool && !(order as { inventoryReserved?: boolean | null }).inventoryReserved
            ? { inventoryPool: eePool }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(ordersTable.id, order.id));
    }
    createdShipment = true;

    // Se veio shipping_id, busca detalhe fresco (barcode definitivo / status pago)
    let finalBarcode = barcode;
    let finalShipmentId = shipmentId;
    let finalStatus = status;
    let finalTrackingKey = trackingKey;
    if (shipmentId) {
      try {
        const { result: live } = await withEnvioEcomAccount(accountId, async () =>
          resolveLiveShipmentRefs({
            shipmentId,
            barcode,
            trackingKey,
            externalOrderNumber,
            cpf: order.clientDocument,
            destinationCep: order.addressCep,
            recipientName: order.clientName,
          }),
        );
        if (live.barcode || live.shipmentId || live.status) {
          finalBarcode = live.barcode || finalBarcode;
          finalShipmentId = live.shipmentId || finalShipmentId;
          finalStatus = live.status || finalStatus;
          finalTrackingKey = live.trackingKey || finalTrackingKey;
          await applyShipmentStatusToOrder({
            orderId: order.id,
            status: finalStatus,
            barcode: finalBarcode,
            shipmentId: finalShipmentId,
            trackingKey: finalTrackingKey,
            deliveryMode: live.deliveryMode,
            description: "IDs atualizados após create",
            updatedAt: new Date().toISOString(),
            source: "create-refresh",
            timeline: live.statusHistory,
            accountId,
            packageId: targetPackage?.id,
          });
        }
      } catch (refreshErr) {
        console.warn("[EnvioEcom] post-create refresh failed:", refreshErr);
      }
    }

    recordAdminActivity(req, order.id, "envioecom", "Criou envio EnvioEcom", shippingCompany);
    announceTrackingCode(order.id, targetPackage?.envioecomBarcode || order.envioecomBarcode, finalBarcode);
    queueReportanaOrderSync(order.id);
    const packages = await listOrderShipments(order.id);
    res.json({
      ok: true,
      orderId: order.id,
      packageId: targetPackage?.id || null,
      barcode: finalBarcode,
      shipmentId: finalShipmentId,
      trackingKey: finalTrackingKey,
      status: finalStatus,
      paymentProcessing: extracted.paymentProcessing,
      awaitingPayment: isAwaitingPaymentStatus(finalStatus),
      accountId,
      packages: packages.map(mapOrderShipmentPublic),
      createResponse: created,
    });
  } finally {
    releaseEnvioEcomCreateSlot(guardKey, createdShipment);
  }
  } catch (err) {
    await replyFreightError(err, res, String(req.params.id || ""));
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/envioecom/orders/:id/labels
// --------------------------------------------------------------------------
router.post("/admin/envioecom/orders/:id/labels", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    if (!(await hasAnyEnvioEcomAccount())) {
      res.status(503).json({ error: "NOT_CONFIGURED", message: "EnvioEcom não configurado." });
      return;
    }

    const orderId = String(req.params.id || "").trim();
    const loaded = await loadOrderForAdmin(req, orderId);
    if ("error" in loaded) {
      res.status(loaded.error === "NOT_FOUND" ? 404 : loaded.error === "UNAUTHORIZED" ? 401 : 403).json({
        error: loaded.error,
        message: "Pedido não encontrado ou sem permissão.",
      });
      return;
    }

    const { order } = loaded;
    if (openEditBalance(coverageInputFromOrderRow(order, "books")) > 0) {
      res.status(409).json({ error: "OPEN_BALANCE", message: OPEN_BALANCE_HOLD_MESSAGE });
      return;
    }
    const { packages: shipmentPackages, pkg: targetPackage } = await requirePackageForSplit(order, req.body);
    const cancelStatus = targetPackage?.envioecomStatus || order.envioecomStatus;
    if (isEnvioEcomCancelStatus(cancelStatus)) {
      res.status(409).json({
        error: "SHIPMENT_CANCELLED",
        message:
          "Este envio está cancelado ou aguardando cancelamento. Clique em EnvioEcom para cotar e criar um envio novo (não use Etiqueta EE neste).",
      });
      return;
    }

    const bodyShipmentId = String(req.body?.shipment_id || req.body?.shipping_id || "").trim();
    const bodyBarcode = String(req.body?.barcode || "").trim();
    const bodyIsSibling = Boolean(
      targetPackage && shipmentRefBelongsToSibling(shipmentPackages, targetPackage.id, bodyShipmentId, bodyBarcode),
    );
    const labelRefs = pickEnvioEcomLabelRefs({
      hasPackage: Boolean(targetPackage),
      packageShipmentId: targetPackage?.envioecomShipmentId,
      packageBarcode: targetPackage?.envioecomBarcode,
      packageTrackingKey: targetPackage?.envioecomTrackingKey,
      orderShipmentId: order.envioecomShipmentId,
      orderBarcode: order.envioecomBarcode,
      orderTrackingCode: order.trackingCode,
      orderTrackingKey: order.envioecomTrackingKey,
      bodyShipmentId: bodyIsSibling ? "" : bodyShipmentId,
      bodyBarcode: bodyIsSibling ? "" : bodyBarcode,
    });

    let barcode = labelRefs.barcode;
    let shipmentId = labelRefs.shipmentId;
    let trackingKey = labelRefs.trackingKey;
    const lookup = targetPackage
      ? packageLabelLookup({
          packages: shipmentPackages,
          packageId: targetPackage.id,
          shipmentId,
          barcode,
          trackingKey,
        })
      : null;
    if (lookup) {
      shipmentId = lookup.shipmentId;
      barcode = lookup.barcode;
      trackingKey = lookup.trackingKey;
    }

    if (!barcode && !shipmentId && !trackingKey) {
      res.status(400).json({ error: "NO_BARCODE", message: "Pedido sem barcode/shipping_id EnvioEcom. Crie o envio antes." });
      return;
    }

    // Após pagamento o barcode pode mudar (EC... → 8880... da transportadora)
    let labelsAccountId =
      readAccountId(req.body) ||
      String((targetPackage?.envioecomAccountId || (order as { envioecomAccountId?: string | null }).envioecomAccountId || "")) ||
      undefined;
    try {
      const resolved = await resolveLiveForOrder(order, {
        shipmentId,
        barcode,
        accountId: labelsAccountId,
        trackingKey,
        externalOrderNumber: String(targetPackage?.envioecomExternalOrderNumber || (targetPackage ? "" : order.envioecomExternalOrderNumber) || ""),
        strictIdentifier: Boolean(targetPackage),
      });
      const live = resolved.result;
      if (resolved.accountId) labelsAccountId = resolved.accountId;
      const liveBarcode = String(live.barcode || "").trim();
      const liveShipmentId = String(live.shipmentId || "").trim();
      const liveMatchesRow = !lookup?.lockBarcode || !liveBarcode || liveBarcode === lookup.barcode;
      const liveIsSibling = Boolean(
        targetPackage && shipmentRefBelongsToSibling(shipmentPackages, targetPackage.id, liveShipmentId, liveBarcode),
      );
      if (lookup?.lockBarcode) {
        barcode = lookup.barcode;
        if (liveMatchesRow && liveShipmentId && !liveIsSibling) shipmentId = liveShipmentId;
        if (liveMatchesRow && live.trackingKey) trackingKey = live.trackingKey;
      } else {
        if (live.shipmentId) shipmentId = live.shipmentId;
        if (live.barcode) barcode = live.barcode;
        if (live.trackingKey) trackingKey = live.trackingKey;
      }

      const trustLive = liveMatchesRow && !liveIsSibling;

      console.log("[EnvioEcom] labels resolve", {
        shipmentId,
        barcodePrefix: String(barcode || "").slice(0, 6),
        status: live.status,
        provisional: isProvisionalEnvioEcomBarcode(barcode),
        accountId: labelsAccountId,
        trustLive,
      });

      if (trustLive && (live.status || live.shipmentId || live.barcode)) {
        await applyShipmentStatusToOrder({
          orderId: order.id,
          status: live.status || targetPackage?.envioecomStatus || order.envioecomStatus || "Pronto para envio",
          barcode: lookup?.lockBarcode ? lookup.barcode : (live.barcode || barcode),
          shipmentId: lookup?.lockBarcode ? (shipmentId || null) : (live.shipmentId || shipmentId),
          trackingKey: live.trackingKey || trackingKey,
          deliveryMode: live.deliveryMode,
          description: "IDs/barcode sincronizados antes de gerar etiqueta",
          updatedAt: new Date().toISOString(),
          source: "labels-resolve",
          timeline: live.statusHistory,
          accountId: labelsAccountId,
          packageId: targetPackage?.id,
        });
      }

      if (trustLive && isAwaitingPaymentStatus(live.status || order.envioecomStatus)) {
        res.status(409).json({
          error: "AWAITING_PAYMENT",
          message:
            "Envio ainda em 'Aguardando pagamento'. Pague no painel EnvioEcom e depois clique em Etiqueta EE.",
          status: live.status || order.envioecomStatus,
          barcode: barcode || null,
          shipmentId: shipmentId || null,
        });
        return;
      }
      if (trustLive && isEnvioEcomCancelStatus(live.status)) {
        res.status(409).json({
          error: "SHIPMENT_CANCELLED",
          message:
            "A EnvioEcom marcou este envio como cancelado. Clique em Cancelar EE para soltar o pedido e depois EnvioEcom para criar um novo.",
          status: live.status,
        });
        return;
      }
    } catch (resolveErr) {
      console.warn("[EnvioEcom] resolve before labels failed:", resolveErr);
    }

    const mergeDce = Boolean(req.body?.merge_dce);
    const panelShipmentId = shipmentId && isEnvioEcomPanelShipmentId(shipmentId) ? shipmentId : "";
    const numericId = !lookup?.lockBarcode && panelShipmentId ? Number(panelShipmentId) : null;
    const labelBarcode = pickBestBarcode([barcode, trackingKey]);

    if (numericId == null && isProvisionalEnvioEcomBarcode(labelBarcode)) {
      res.status(409).json({
        error: "PROVISIONAL_BARCODE",
        message:
          "Código EC... é provisório. No painel EnvioEcom copie o ID do envio (ex.: 726384) quando o botão pedir, ou o rastreio 8880....",
        barcode: labelBarcode,
        shipmentId: shipmentId || null,
        needsShipmentId: true,
      });
      return;
    }

    let label: Awaited<ReturnType<typeof generateLabels>>;
    try {
      if (numericId != null) {
        console.log("[EnvioEcom] generate-labels by id", numericId);
        const wrapped = await withEnvioEcomAccount(labelsAccountId, async () =>
          generateLabels({ ids: [numericId], merge_dce: mergeDce }),
        );
        label = wrapped.result;
        labelsAccountId = wrapped.accountId;
      } else if (labelBarcode) {
        console.log("[EnvioEcom] generate-labels by barcode", labelBarcode);
        const wrapped = await withEnvioEcomAccount(labelsAccountId, async () =>
          generateLabels({ barcodes: [labelBarcode], merge_dce: mergeDce }),
        );
        label = wrapped.result;
        labelsAccountId = wrapped.accountId;
      } else {
        res.status(400).json({
          error: "NO_BARCODE",
          message: "Sem shipping_id numérico nem barcode para gerar etiqueta. Confira o envio no painel EnvioEcom.",
        });
        return;
      }
    } catch (labelErr) {
      if (
        labelErr instanceof EnvioEcomApiError &&
        numericId != null &&
        labelBarcode &&
        !isProvisionalEnvioEcomBarcode(labelBarcode)
      ) {
        console.warn("[EnvioEcom] labels by id failed, retry barcode:", labelErr.message);
        try {
          const wrapped = await withEnvioEcomAccount(labelsAccountId, async () =>
            generateLabels({ barcodes: [labelBarcode], merge_dce: mergeDce }),
          );
          label = wrapped.result;
        } catch (retryErr) {
          if (retryErr instanceof EnvioEcomApiError) {
            res.status(retryErr.status || 400).json({
              error: retryErr.code || "LABEL_FAILED",
              message:
                "Etiqueta indisponível mesmo com shipping_id. Confira no painel se o status é 'Pronto para envio'.",
              details: retryErr.details,
              barcode: labelBarcode,
              shipmentId: shipmentId || null,
              needsShipmentId: true,
            });
            return;
          }
          throw retryErr;
        }
      } else if (labelErr instanceof EnvioEcomApiError) {
        res.status(labelErr.status || 400).json({
          error: labelErr.code || "LABEL_FAILED",
          message:
            "Etiqueta indisponível. Informe o ID do envio do painel EnvioEcom (número no topo, ex.: 726384).",
          details: labelErr.details,
          barcode: labelBarcode,
          shipmentId: shipmentId || null,
          needsShipmentId: true,
        });
        return;
      } else {
        throw labelErr;
      }
    }

    if (label.json && !String(label.contentType).includes("pdf")) {
      res.status(202).json({
        ok: false,
        processing: true,
        message: "Etiqueta ainda em processamento. Tente novamente em instantes.",
        response: label.json,
      });
      return;
    }

    let labelUrl: string | null = null;
    try {
      const labelFolderId = String(order.id || "pedido").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80) || "pedido";
      const labelPackageId = String(targetPackage?.id || "order").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80) || "order";
      const uploaded = await uploadBufferToR2({
        buffer: label.buffer,
        contentType: "application/pdf",
        folder: `envioecom-labels/${labelFolderId}/${labelPackageId}`,
        fileName: envioecomLabelDownloadName(order.clientName),
      });
      labelUrl = uploaded.url;
    } catch (uploadErr) {
      console.warn("[EnvioEcom] R2 upload failed, returning base64 fallback:", uploadErr);
    }

    const currentStatus = String((targetPackage?.envioecomStatus || (order as { envioecomStatus?: string | null }).envioecomStatus || "")).trim();
    const keepCurrentStatus = isInTransitStatus(currentStatus) || isDeliveredStatus(currentStatus) || isLabelReadyStatus(currentStatus);
    const nextStatus = keepCurrentStatus ? currentStatus : "Etiqueta emitida";

    if (targetPackage) {
      await updateOrderShipment(targetPackage.id, {
        envioecomLabelUrl: labelUrl,
        envioecomStatus: nextStatus,
        ...(shipmentId ? { envioecomShipmentId: shipmentId } : {}),
        ...(barcode ? { envioecomBarcode: barcode } : {}),
        ...(trackingKey ? { envioecomTrackingKey: trackingKey } : {}),
      });
    } else {
      await db
        .update(ordersTable)
        .set({
          envioecomLabelUrl: labelUrl,
          envioecomStatus: nextStatus,
          ...(shipmentId ? { envioecomShipmentId: shipmentId } : {}),
          ...(barcode ? { envioecomBarcode: barcode } : {}),
          ...(trackingKey ? { envioecomTrackingKey: trackingKey } : {}),
          ...(barcode ? { trackingCode: barcode } : {}),
          ...(labelUrl ? { trackingLabelUrl: labelUrl } : {}),
          updatedAt: new Date(),
        })
        .where(eq(ordersTable.id, order.id));
    }

    const inventoryHintPool = await resolveEnvioEcomInventoryPool(
      labelsAccountId
      || targetPackage?.envioecomAccountId
      || (order as { envioecomAccountId?: string | null }).envioecomAccountId,
    );
    // Só grava o pool sugerido pela conta EE. Não baixa estoque — isso é o botão Dar baixa agora.
    if (inventoryHintPool) {
      if (targetPackage && !targetPackage.inventoryReserved) {
        await updateOrderShipment(targetPackage.id, { inventoryPool: inventoryHintPool });
      } else if (!targetPackage && !(order as { inventoryReserved?: boolean | null }).inventoryReserved) {
        await db
          .update(ordersTable)
          .set({ inventoryPool: inventoryHintPool, updatedAt: new Date() } as Record<string, unknown>)
          .where(eq(ordersTable.id, order.id));
      }
    }
    if (targetPackage) await rollupOrderFromPackages(order.id);
    await closeReshipmentAfterLabelTracking(order.id);
    void refreshShippingQueueForOrder(order.id);
    const packages = await listOrderShipments(order.id);
    const reserved = targetPackage
      ? !!packages.find((row) => row.id === targetPackage.id)?.inventoryReserved
      : !!(order as { inventoryReserved?: boolean | null }).inventoryReserved;
    const pool = inventoryHintPool
      || (targetPackage ? parseInventoryPool(targetPackage.inventoryPool) : parseInventoryPool((order as { inventoryPool?: string | null }).inventoryPool))
      || "loja";

    recordAdminActivity(req, order.id, "envioecom", "Gerou etiqueta EnvioEcom", barcode || shipmentId || null);
    res.json({
      ok: true,
      packageId: targetPackage?.id || null,
      barcode: barcode || null,
      shipmentId: shipmentId || null,
      labelUrl,
      pdfBase64: labelUrl ? undefined : label.buffer.toString("base64"),
      contentType: label.contentType,
      envioecomStatus: nextStatus,
      inventoryReserved: reserved,
      inventoryPool: pool,
      inventoryAlreadyReserved: reserved,
      inventoryWarning: null,
      inventoryPoolLabel: inventoryPoolLabel(pool),
      packages: packages.map(mapOrderShipmentPublic),
    });
  } catch (err) {
    mapApiError(err, res);
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/envioecom/orders/:id/sync
// --------------------------------------------------------------------------
router.post("/admin/envioecom/orders/:id/sync", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    if (!(await hasAnyEnvioEcomAccount())) {
      res.status(503).json({ error: "NOT_CONFIGURED", message: "EnvioEcom não configurado." });
      return;
    }

    const orderId = String(req.params.id || "").trim();
    const loaded = await loadOrderForAdmin(req, orderId);
    if ("error" in loaded) {
      res.status(loaded.error === "NOT_FOUND" ? 404 : loaded.error === "UNAUTHORIZED" ? 401 : 403).json({
        error: loaded.error,
        message: "Pedido não encontrado ou sem permissão.",
      });
      return;
    }

    const { order } = loaded;
    if (openEditBalance(coverageInputFromOrderRow(order, "books")) > 0) {
      res.status(409).json({ error: "OPEN_BALANCE", message: OPEN_BALANCE_HOLD_MESSAGE });
      return;
    }
    const { packages: shipmentPackages, pkg: targetPackage } = await requirePackageForSplit(order, req.body);
    let bodyShipmentId = String(req.body?.shipment_id || req.body?.shipping_id || "").trim();
    let bodyBarcode = String(req.body?.barcode || "").trim();
    if (targetPackage && shipmentRefBelongsToSibling(shipmentPackages, targetPackage.id, bodyShipmentId, bodyBarcode)) {
      bodyShipmentId = "";
      bodyBarcode = "";
    }

    if (
      !bodyShipmentId &&
      !bodyBarcode &&
      !(targetPackage?.envioecomShipmentId || order.envioecomShipmentId) &&
      !(targetPackage?.envioecomBarcode || order.envioecomBarcode) &&
      !(targetPackage?.envioecomTrackingKey || order.envioecomTrackingKey)
    ) {
      res.status(400).json({ error: "NO_SHIPMENT", message: "Pedido sem envio EnvioEcom." });
      return;
    }

    const isLink = Boolean(bodyShipmentId || bodyBarcode);
    const storedLookup = targetPackage && !isLink
      ? packageLabelLookup({
          packages: shipmentPackages,
          packageId: targetPackage.id,
          shipmentId: targetPackage.envioecomShipmentId,
          barcode: targetPackage.envioecomBarcode,
          trackingKey: targetPackage.envioecomTrackingKey,
        })
      : null;
    const livePack = await resolveLiveForOrder(order, {
      shipmentId: bodyShipmentId || (isLink ? undefined : storedLookup?.shipmentId || targetPackage?.envioecomShipmentId) || undefined,
      barcode: bodyBarcode || (isLink ? undefined : storedLookup?.barcode || targetPackage?.envioecomBarcode) || undefined,
      trackingKey: isLink ? undefined : storedLookup?.trackingKey || targetPackage?.envioecomTrackingKey || undefined,
      externalOrderNumber: isLink ? undefined : targetPackage?.envioecomExternalOrderNumber || undefined,
      accountId: readAccountId(req.body)
        || String(targetPackage?.envioecomAccountId || (order as { envioecomAccountId?: string | null }).envioecomAccountId || "")
        || undefined,
      strictIdentifier: isLink || Boolean(storedLookup?.lockBarcode),
    });
    const live = livePack.result;
    if (targetPackage && livePack.accountId) {
      await updateOrderShipment(targetPackage.id, { envioecomAccountId: livePack.accountId });
    } else {
      await persistEnvioEcomAccountId(order.id, livePack.accountId);
    }

    if (!live.shipmentId && !live.barcode) {
      res.status(404).json({
        error: "SHIPMENT_NOT_FOUND",
        message: isLink
          ? "Esse ID/rastreio não foi encontrado na EnvioEcom. Confira o código (não reutiliza o envio anterior)."
          : "Envio não encontrado na API. No painel existe, mas o código local pode estar desatualizado — confira CPF/CEP do pedido.",
      });
      return;
    }

    const status = String(live.status || "").trim();
    if (status) {
      await applyShipmentStatusToOrder({
        orderId: order.id,
        status,
        barcode: live.barcode,
        shipmentId: live.shipmentId,
        trackingKey: live.trackingKey,
        deliveryMode: live.deliveryMode,
        description: live.statusHistory?.length ? null : "Status sincronizado manualmente",
        updatedAt: new Date().toISOString(),
        source: "sync",
        timeline: live.statusHistory,
        accountId: livePack.accountId,
        packageId: targetPackage?.id,
      });
    } else if (live.barcode || live.shipmentId) {
      if (targetPackage) {
        await updateOrderShipment(targetPackage.id, {
          ...(live.barcode ? { envioecomBarcode: live.barcode } : {}),
          ...(live.shipmentId ? { envioecomShipmentId: live.shipmentId } : {}),
          ...(live.trackingKey ? { envioecomTrackingKey: live.trackingKey } : {}),
        });
        await rollupOrderFromPackages(order.id);
      } else {
        await db
          .update(ordersTable)
          .set({
            ...(live.barcode ? { envioecomBarcode: live.barcode, trackingCode: live.barcode } : {}),
            ...(live.shipmentId ? { envioecomShipmentId: live.shipmentId } : {}),
            ...(live.trackingKey ? { envioecomTrackingKey: live.trackingKey } : {}),
            updatedAt: new Date(),
          })
          .where(eq(ordersTable.id, order.id));
      }
      await closeReshipmentAfterLabelTracking(order.id);
      announceTrackingCode(order.id, targetPackage?.envioecomBarcode || order.envioecomBarcode, live.barcode);
      queueReportanaOrderSync(order.id);
    }

    const refreshed = await db.select().from(ordersTable).where(eq(ordersTable.id, order.id)).limit(1);
    const packages = await listOrderShipments(order.id);
    recordAdminActivity(
      req,
      order.id,
      "envioecom",
      isLink ? "Vinculou EnvioEcom" : "Sincronizou EnvioEcom",
      live.barcode || live.shipmentId || null,
    );
    res.json({
      ok: true,
      tracking: publicTrackingPayload(refreshed[0]!, packages),
      packageId: targetPackage?.id || null,
      packages: packages.map(mapOrderShipmentPublic),
      resolved: {
        barcode: live.barcode,
        shipmentId: live.shipmentId,
        status: live.status,
      },
      raw: live.raw,
    });
  } catch (err) {
    mapApiError(err, res);
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/envioecom/orders/:id/cancel
// body: { reason? }
// --------------------------------------------------------------------------
router.post("/admin/envioecom/orders/:id/cancel", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    if (!(await hasAnyEnvioEcomAccount())) {
      res.status(503).json({ error: "NOT_CONFIGURED", message: "EnvioEcom não configurado." });
      return;
    }

    const orderId = String(req.params.id || "").trim();
    const loaded = await loadOrderForAdmin(req, orderId);
    if ("error" in loaded) {
      res.status(loaded.error === "NOT_FOUND" ? 404 : loaded.error === "UNAUTHORIZED" ? 401 : 403).json({
        error: loaded.error,
        message: "Pedido não encontrado ou sem permissão.",
      });
      return;
    }

    const { order } = loaded;
    const { pkg: targetPackage } = await requirePackageForSplit(order, req.body);
    const identifier = String(
      targetPackage?.envioecomBarcode || targetPackage?.envioecomShipmentId || order.envioecomBarcode || order.envioecomShipmentId || "",
    ).trim();
    if (!identifier) {
      res.status(400).json({ error: "NO_SHIPMENT", message: "Pedido sem envio EnvioEcom para cancelar." });
      return;
    }

    const reason = String(req.body?.reason || "").trim() || undefined;
    const currentStatus = String(targetPackage?.envioecomStatus || order.envioecomStatus || "Aguardando cancelamento");
    let status = currentStatus;
    let autoCancelled = false;
    let message: string | null = null;
    let raw: unknown = null;
    const accountHint = String(
      targetPackage?.envioecomAccountId || (order as { envioecomAccountId?: string | null }).envioecomAccountId || "",
    ) || undefined;

    try {
      const { result, accountId } = await withEnvioEcomAccount(accountHint, async () => cancelShipment(identifier, reason));
      raw = result;
      autoCancelled = Boolean(result.auto_cancelled);
      status = String(result.status || (autoCancelled ? "Cancelado" : "Aguardando cancelamento"));
      message = result.message || null;
      if (targetPackage && accountId) {
        await updateOrderShipment(targetPackage.id, { envioecomAccountId: accountId });
      } else {
        await persistEnvioEcomAccountId(order.id, accountId);
      }
    } catch (err) {
      if (!isEnvioEcomCancelStatus(currentStatus) && !isBenignEnvioEcomCancelError(err)) {
        throw err;
      }
      status = isEnvioEcomCancelStatus(currentStatus) ? currentStatus : "Aguardando cancelamento";
      message = err instanceof Error ? err.message : "Cancelamento já solicitado na EnvioEcom.";
    }

    await applyShipmentStatusToOrder({
      orderId: order.id,
      status,
      deliveryMode: targetPackage?.envioecomDeliveryMode || order.envioecomDeliveryMode,
      description: reason || message || "Cancelamento solicitado via admin — pedido solto para novo envio",
      updatedAt: new Date().toISOString(),
      source: "cancel",
      accountId: accountHint,
      packageId: targetPackage?.id,
    });
    if (targetPackage) {
      await unlinkPackageEnvioEcomBinding(targetPackage);
      await rollupOrderFromPackages(order.id);
    } else {
      await unlinkEnvioEcomBinding(order);
    }

    const refreshed = await db.select().from(ordersTable).where(eq(ordersTable.id, order.id)).limit(1);
    const packages = await listOrderShipments(order.id);
    recordAdminActivity(req, order.id, "envioecom", "Cancelou envio EnvioEcom", reason || null);
    res.json({
      ok: true,
      unlinked: true,
      packageId: targetPackage?.id || null,
      auto_cancelled: autoCancelled,
      status,
      message: message || "Pedido solto. Cote de novo em EnvioEcom para gerar etiqueta nova.",
      tracking: publicTrackingPayload(refreshed[0]!, packages),
      packages: packages.map(mapOrderShipmentPublic),
      raw,
    });
  } catch (err) {
    mapApiError(err, res);
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/envioecom/orders/:id/unlink
// Solta ID/barcode/PDF no Yury. NÃO cancela na EnvioEcom.
// Split: body { packageId } — só aquele pacote.
// --------------------------------------------------------------------------
router.post("/admin/envioecom/orders/:id/unlink", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const orderId = String(req.params.id || "").trim();
    const loaded = await loadOrderForAdmin(req, orderId);
    if ("error" in loaded) {
      res.status(loaded.error === "NOT_FOUND" ? 404 : loaded.error === "UNAUTHORIZED" ? 401 : 403).json({
        error: loaded.error,
        message: "Pedido não encontrado ou sem permissão.",
      });
      return;
    }

    const { order } = loaded;
    const { pkg: targetPackage } = await requirePackageForSplit(order, req.body);
    const hasBinding = targetPackage
      ? packageHasEnvioEcomBinding(targetPackage)
        || Boolean(String(targetPackage.envioecomLabelUrl || "").trim())
        || Boolean(String(targetPackage.envioecomStatus || "").trim())
      : Boolean(
          String(order.envioecomShipmentId || "").trim()
          || String(order.envioecomBarcode || "").trim()
          || String((order as { envioecomLabelUrl?: string | null }).envioecomLabelUrl || "").trim()
          || String(order.envioecomStatus || "").trim(),
        );
    if (!hasBinding) {
      res.status(400).json({ error: "NO_SHIPMENT", message: "Não há etiqueta EnvioEcom vinculada para soltar." });
      return;
    }

    if (targetPackage) {
      await unlinkPackageEnvioEcomBinding(targetPackage, { clearStatus: true });
      await rollupOrderFromPackages(order.id);
    } else {
      await unlinkEnvioEcomBinding(order, { clearStatus: true });
    }

    const refreshed = await db.select().from(ordersTable).where(eq(ordersTable.id, order.id)).limit(1);
    const packages = await listOrderShipments(order.id);
    const poolHint = targetPackage
      ? String(targetPackage.inventoryPool || "")
      : null;
    recordAdminActivity(
      req,
      order.id,
      "envioecom",
      targetPackage ? `Desvinculou envio EnvioEcom (${poolHint || "pacote"})` : "Desvinculou envio EnvioEcom",
      "Sem cancelar na EnvioEcom",
    );
    res.json({
      ok: true,
      unlinked: true,
      cancelledOnEnvioEcom: false,
      packageId: targetPackage?.id || null,
      message: targetPackage
        ? "Etiqueta solta neste pacote. A EnvioEcom não foi cancelada. Os outros envios deste pedido continuam iguais."
        : "Etiqueta solta neste pedido. A EnvioEcom não foi cancelada.",
      tracking: publicTrackingPayload(refreshed[0]!, packages),
      packages: packages.map(mapOrderShipmentPublic),
    });
  } catch (err) {
    mapApiError(err, res);
  }
});

// --------------------------------------------------------------------------
// GET/PUT /api/admin/envioecom/shipment-item-name — nome/qty/valor só no create (não na cotação)
// --------------------------------------------------------------------------
router.get("/admin/envioecom/shipment-item-name", requireAdminAuth, forbidSellerStaff, async (_req, res) => {
  try {
    const { name, quantity, declaredValue, options, valueMin, valueMax } = await readShipmentLabelSettings();
    res.json({
      ok: true,
      key: ENVIOECOM_SHIPMENT_ITEM_NAME_KEY,
      valueKey: ENVIOECOM_SHIPMENT_ITEM_VALUE_KEY,
      qtyKey: ENVIOECOM_SHIPMENT_ITEM_QTY_KEY,
      name,
      defaultName: ENVIOECOM_SHIPMENT_ITEM_NAME_DEFAULT,
      quantity,
      defaultQuantity: ENVIOECOM_SHIPMENT_ITEM_QTY_DEFAULT,
      declaredValue,
      defaultDeclaredValue: getDefaultDeclaredValue(),
      maxDeclaredValue: ENVIOECOM_MAX_DECLARED_VALUE,
      options,
      maxOptions: ENVIOECOM_LABEL_POOL_MAX,
      valueMin,
      valueMax,
    });
  } catch (err) {
    console.error("[EnvioEcom] get shipment-item-name error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao carregar dados da etiqueta EnvioEcom." });
  }
});

router.put("/admin/envioecom/shipment-item-name", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const body = (req.body || {}) as {
      name?: unknown;
      declaredValue?: unknown;
      quantity?: unknown;
      options?: unknown;
      valueMin?: unknown;
      valueMax?: unknown;
    };
    const hasOptions = Array.isArray(body.options);
    const parsedOptions = hasOptions ? validateLabelPoolInput(body.options) : null;
    if (parsedOptions && "error" in parsedOptions) {
      res.status(400).json({ error: "INVALID_INPUT", message: parsedOptions.error });
      return;
    }
    const options = parsedOptions && "options" in parsedOptions ? parsedOptions.options : null;

    const current = await readShipmentLabelSettings();
    let quantity = current.quantity;
    if (body.quantity !== undefined) {
      const raw = String(body.quantity ?? "").trim();
      quantity = raw
        ? parseShipmentItemQuantity(raw) ?? 0
        : ENVIOECOM_SHIPMENT_ITEM_QTY_DEFAULT;
      if (!quantity) {
        res.status(400).json({
          error: "INVALID_QUANTITY",
          message: `Quantidade inválida. Use um inteiro de 1 a ${ENVIOECOM_SHIPMENT_ITEM_QTY_MAX}.`,
        });
        return;
      }
    }

    let name = options?.[0]?.name || String(body.name || "").trim().slice(0, 120);
    if (!name) {
      res.status(400).json({
        error: "INVALID_INPUT",
        message: "Informe o nome genérico do produto (não pode ficar vazio).",
      });
      return;
    }

    let declaredValue = options?.[0]?.declaredValue ?? current.declaredValue;
    if (!options && body.declaredValue !== undefined) {
      const raw = String(body.declaredValue ?? "").trim();
      if (!raw) {
        declaredValue = getDefaultDeclaredValue();
      } else {
        const parsed = parseShipmentDeclaredValue(raw);
        const typed = Number(raw.replace(",", "."));
        if (parsed == null || (Number.isFinite(typed) && typed > ENVIOECOM_MAX_DECLARED_VALUE)) {
          res.status(400).json({
            error: "INVALID_DECLARED_VALUE",
            message: `Valor declarado inválido. Use um número de 0 a ${ENVIOECOM_MAX_DECLARED_VALUE}.`,
          });
          return;
        }
        declaredValue = parsed;
      }
    }

    const hasRange = body.valueMin !== undefined || body.valueMax !== undefined;
    const range = hasRange
      ? validateDeclaredValueRange(body.valueMin, body.valueMax, quantity)
      : { valueMin: current.valueMin, valueMax: current.valueMax };
    if ("error" in range) {
      res.status(400).json({ error: "INVALID_DECLARED_VALUE", message: range.error });
      return;
    }

    await saveShipmentLabelFallback({ name, quantity, declaredValue });
    if (options) await saveShipmentLabelPool(options);
    if (hasRange) await saveShipmentLabelValueRange(range.valueMin, range.valueMax);

    res.json({
      ok: true,
      name,
      quantity,
      declaredValue,
      options: options ?? current.options,
      maxOptions: ENVIOECOM_LABEL_POOL_MAX,
      valueMin: range.valueMin,
      valueMax: range.valueMax,
    });
  } catch (err) {
    console.error("[EnvioEcom] put shipment-item-name error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao salvar dados da etiqueta EnvioEcom." });
  }
});

// --------------------------------------------------------------------------
// GET /api/admin/envioecom/tracking-board — painel de todos os rastreios
// --------------------------------------------------------------------------
router.get("/admin/envioecom/tracking-board", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = getAdminScope(req);
    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Não autenticado." });
      return;
    }
    if (!adminScope.hasGlobalAccess && !adminScope.sellerCode) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão." });
      return;
    }

    const q = String(req.query.q || "").trim().toLowerCase();
    const statusGroup = String(req.query.group || "all").trim().toLowerCase();
    const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 150));

    const conditions = [
      or(
        isNotNull(ordersTable.envioecomBarcode),
        isNotNull(ordersTable.envioecomShipmentId),
        isNotNull(ordersTable.envioecomStatus),
      ),
    ];
    if (!adminScope.hasGlobalAccess && adminScope.sellerCode) {
      conditions.push(eq(ordersTable.sellerCode, adminScope.sellerCode));
    }

    const rows = await db
      .select({
        id: ordersTable.id,
        orderNumber: ordersTable.orderNumber,
        clientName: ordersTable.clientName,
        clientPhone: ordersTable.clientPhone,
        status: ordersTable.status,
        enviado: ordersTable.enviado,
        sellerCode: ordersTable.sellerCode,
        trackingCode: ordersTable.trackingCode,
        envioecomShipmentId: ordersTable.envioecomShipmentId,
        envioecomBarcode: ordersTable.envioecomBarcode,
        envioecomDeliveryMode: ordersTable.envioecomDeliveryMode,
        envioecomStatus: ordersTable.envioecomStatus,
        envioecomStatusUpdatedAt: ordersTable.envioecomStatusUpdatedAt,
        envioecomStatusHistory: ordersTable.envioecomStatusHistory,
        envioecomLabelUrl: ordersTable.envioecomLabelUrl,
        envioecomFreightCost: ordersTable.envioecomFreightCost,
        createdAt: ordersTable.createdAt,
        updatedAt: ordersTable.updatedAt,
      })
      .from(ordersTable)
      .where(and(...conditions))
      .orderBy(
        sql`COALESCE(${ordersTable.envioecomStatusUpdatedAt}, ${ordersTable.updatedAt}) DESC`,
      )
      .limit(limit);

    const mapped = rows.map((row) => {
      const history = Array.isArray(row.envioecomStatusHistory)
        ? (row.envioecomStatusHistory as StatusHistoryEntry[])
        : [];
      const eventsChrono = history.slice(-80);
      const lastEvents = eventsChrono.slice(-5).reverse();
      const eventsNewestFirst = [...eventsChrono].reverse().map((e) => ({
        status: e.status,
        description: e.description ?? null,
        location: e.location ?? null,
        updated_at: e.updated_at ?? null,
        source: e.source ?? null,
      }));
      const eeStatus = String(row.envioecomStatus || "").trim();
      let group:
        | "delivered"
        | "in_transit"
        | "awaiting_pickup"
        | "awaiting"
        | "cancelled"
        | "other" = "other";
      if (eeStatus && isDeliveredStatus(eeStatus)) {
        group = "delivered";
      } else if (/cancelad/i.test(eeStatus)) {
        group = "cancelled";
      } else if (
        // Etiqueta pronta / aguardando coleta ou postagem (ainda na loja).
        isLabelReadyStatus(eeStatus) ||
        /aguardando (coleta|postagem)/i.test(eeStatus)
      ) {
        group = "awaiting_pickup";
      } else if (
        isAwaitingPaymentStatus(eeStatus) ||
        /envio criado|^created$/i.test(eeStatus)
      ) {
        group = "awaiting";
      } else if (eeStatus && isInTransitStatus(eeStatus)) {
        // Já coletado / expedido / postado / saiu para entrega.
        group = "in_transit";
      } else if (eeStatus) {
        group = "other";
      }

      return {
        orderId: row.id,
        orderNumber: row.orderNumber,
        clientName: row.clientName,
        clientPhone: row.clientPhone,
        orderStatus: row.status,
        enviado: !!row.enviado,
        sellerCode: row.sellerCode,
        trackingCode: row.trackingCode || row.envioecomBarcode || null,
        shipmentId: row.envioecomShipmentId,
        barcode: row.envioecomBarcode,
        deliveryMode: row.envioecomDeliveryMode,
        status: eeStatus || null,
        statusUpdatedAt: row.envioecomStatusUpdatedAt?.toISOString?.() ?? null,
        freightCost: row.envioecomFreightCost != null ? Number(row.envioecomFreightCost) : null,
        labelUrl: row.envioecomLabelUrl || null,
        lastEvents,
        events: eventsNewestFirst,
        group,
        createdAt: row.createdAt?.toISOString?.() ?? null,
        updatedAt: row.updatedAt?.toISOString?.() ?? null,
      };
    });

    const filtered = mapped.filter((item) => {
      if (statusGroup !== "all" && item.group !== statusGroup) return false;
      if (!q) return true;
      const hay = [
        item.orderNumber,
        item.clientName,
        item.clientPhone,
        item.trackingCode,
        item.barcode,
        item.shipmentId,
        item.status,
        item.deliveryMode,
        item.sellerCode,
      ]
        .map((v) => String(v || "").toLowerCase())
        .join(" ");
      return hay.includes(q);
    });

    const summary = {
      total: mapped.length,
      delivered: mapped.filter((i) => i.group === "delivered").length,
      inTransit: mapped.filter((i) => i.group === "in_transit").length,
      awaitingPickup: mapped.filter((i) => i.group === "awaiting_pickup").length,
      awaiting: mapped.filter((i) => i.group === "awaiting").length,
      cancelled: mapped.filter((i) => i.group === "cancelled").length,
      other: mapped.filter((i) => i.group === "other").length,
    };

    res.json({
      ok: true,
      summary,
      items: filtered,
      configured: await hasAnyEnvioEcomAccount(),
    });
  } catch (err) {
    console.error("[EnvioEcom] tracking-board error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar rastreios." });
  }
});

function openEnvioEcomStatus(column: AnyColumn) {
  return sql`(${column} IS NULL OR (
    LOWER(${column}) NOT LIKE '%entregue%'
    AND LOWER(${column}) NOT LIKE '%cancelad%'
    AND LOWER(${column}) NOT LIKE '%cancelamento%'
  ))`;
}

async function packageCountsForOrders(orderIds: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  for (let i = 0; i < orderIds.length; i += 400) {
    const slice = orderIds.slice(i, i + 400);
    if (!slice.length) continue;
    const rows = await db
      .select({
        orderId: orderShipmentsTable.orderId,
        packageCount: sql<number>`count(*)`,
      })
      .from(orderShipmentsTable)
      .where(inArray(orderShipmentsTable.orderId, slice))
      .groupBy(orderShipmentsTable.orderId);
    for (const row of rows) {
      map.set(row.orderId, Number(row.packageCount) || 0);
    }
  }
  return map;
}

// --------------------------------------------------------------------------
// GET /api/admin/envioecom/control-tower — ocorrências abertas (só leitura)
// --------------------------------------------------------------------------
router.get("/admin/envioecom/control-tower", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    const adminScope = getAdminScope(req);
    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Não autenticado." });
      return;
    }
    if (!adminScope.hasGlobalAccess && !adminScope.sellerCode) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão." });
      return;
    }

    const period = parseControlTowerPeriod(req.query.period);
    const since = controlTowerSince(period, new Date());
    const carrier = String(req.query.carrier || "").trim();
    const kind = parseControlTowerKind(req.query.kind);
    const sellerCode = !adminScope.hasGlobalAccess && adminScope.sellerCode
      ? adminScope.sellerCode
      : null;

    const orderConditions = [
      or(
        isNotNull(ordersTable.envioecomBarcode),
        isNotNull(ordersTable.envioecomShipmentId),
        isNotNull(ordersTable.envioecomStatus),
      ),
      gte(ordersTable.envioecomStatusUpdatedAt, since),
      openEnvioEcomStatus(ordersTable.envioecomStatus),
    ];
    if (sellerCode) orderConditions.push(eq(ordersTable.sellerCode, sellerCode));

    const packageConditions = [
      or(
        isNotNull(orderShipmentsTable.envioecomBarcode),
        isNotNull(orderShipmentsTable.envioecomShipmentId),
        isNotNull(orderShipmentsTable.envioecomStatus),
      ),
      gte(orderShipmentsTable.envioecomStatusUpdatedAt, since),
      openEnvioEcomStatus(orderShipmentsTable.envioecomStatus),
    ];
    if (sellerCode) packageConditions.push(eq(ordersTable.sellerCode, sellerCode));

    const [orderRows, packageRows] = await Promise.all([
      db
        .select({
          id: ordersTable.id,
          orderNumber: ordersTable.orderNumber,
          clientName: ordersTable.clientName,
          clientPhone: ordersTable.clientPhone,
          trackingCode: ordersTable.trackingCode,
          barcode: ordersTable.envioecomBarcode,
          shipmentId: ordersTable.envioecomShipmentId,
          deliveryMode: ordersTable.envioecomDeliveryMode,
          status: ordersTable.envioecomStatus,
          statusUpdatedAt: ordersTable.envioecomStatusUpdatedAt,
          history: ordersTable.envioecomStatusHistory,
        })
        .from(ordersTable)
        .where(and(...orderConditions)),
      db
        .select({
          packageId: orderShipmentsTable.id,
          orderId: orderShipmentsTable.orderId,
          orderNumber: ordersTable.orderNumber,
          clientName: ordersTable.clientName,
          clientPhone: ordersTable.clientPhone,
          barcode: orderShipmentsTable.envioecomBarcode,
          shipmentId: orderShipmentsTable.envioecomShipmentId,
          deliveryMode: orderShipmentsTable.envioecomDeliveryMode,
          status: orderShipmentsTable.envioecomStatus,
          statusUpdatedAt: orderShipmentsTable.envioecomStatusUpdatedAt,
          history: orderShipmentsTable.envioecomStatusHistory,
        })
        .from(orderShipmentsTable)
        .innerJoin(ordersTable, eq(orderShipmentsTable.orderId, ordersTable.id))
        .where(and(...packageConditions)),
    ]);

    const orderIds = [...new Set([
      ...orderRows.map((row) => row.id),
      ...packageRows.map((row) => row.orderId),
    ])];
    const packageCounts = await packageCountsForOrders(orderIds);

    const candidates: ControlTowerCandidate[] = [
      ...orderRows.map((row) => ({
        source: "order" as const,
        orderId: row.id,
        packageId: null,
        packageCount: packageCounts.get(row.id) || 0,
        hasEnvioEcom: hasEnvioEcomTowerBinding(row),
        status: row.status,
        history: row.history,
        deliveryMode: row.deliveryMode,
        statusUpdatedAt: row.statusUpdatedAt,
        orderNumber: row.orderNumber,
        clientName: row.clientName,
        clientPhone: row.clientPhone,
        trackingCode: row.trackingCode || row.barcode || row.shipmentId || null,
        barcode: row.barcode,
      })),
      ...packageRows.map((row) => ({
        source: "package" as const,
        orderId: row.orderId,
        packageId: row.packageId,
        packageCount: packageCounts.get(row.orderId) || 0,
        hasEnvioEcom: hasEnvioEcomTowerBinding(row),
        status: row.status,
        history: row.history,
        deliveryMode: row.deliveryMode,
        statusUpdatedAt: row.statusUpdatedAt,
        orderNumber: row.orderNumber,
        clientName: row.clientName,
        clientPhone: row.clientPhone,
        trackingCode: row.barcode || row.shipmentId || null,
        barcode: row.barcode,
      })),
    ];

    const summary = summarizeControlTower(pickControlTowerLabels(candidates), { carrier, kind });
    res.json({
      ok: true,
      period,
      since: since.toISOString(),
      ...summary,
    });
  } catch (err) {
    console.error("[EnvioEcom] control-tower error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao montar a torre de ocorrências." });
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/envioecom/tracking-board/sync — sync em lote (limitado)
// body: { orderIds?: string[], limit?: number }
// --------------------------------------------------------------------------
router.post("/admin/envioecom/tracking-board/sync", requireAdminAuth, forbidSellerStaff, async (req, res) => {
  try {
    if (!(await hasAnyEnvioEcomAccount())) {
      res.status(503).json({ error: "NOT_CONFIGURED", message: "EnvioEcom não configurado." });
      return;
    }

    const adminScope = getAdminScope(req);
    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Não autenticado." });
      return;
    }

    const requestedIds = Array.isArray(req.body?.orderIds)
      ? req.body.orderIds.map((id: unknown) => String(id || "").trim()).filter(Boolean)
      : [];
    const limit = Math.min(30, Math.max(1, Number(req.body?.limit) || 20));

    const conditions = [
      or(
        isNotNull(ordersTable.envioecomBarcode),
        isNotNull(ordersTable.envioecomShipmentId),
      ),
    ];
    if (!adminScope.hasGlobalAccess && adminScope.sellerCode) {
      conditions.push(eq(ordersTable.sellerCode, adminScope.sellerCode));
    }

    let candidates = await db
      .select()
      .from(ordersTable)
      .where(and(...conditions))
      .orderBy(desc(ordersTable.envioecomStatusUpdatedAt))
      .limit(200);

    if (requestedIds.length) {
      const set = new Set(requestedIds);
      candidates = candidates.filter((o) => set.has(o.id));
    } else {
      // Abertos: prioriza etiqueta/pronto (pode estar Coletado na API e ainda “Pronto” no BD)
      candidates = candidates.filter((o) => {
        const st = String(o.envioecomStatus || "");
        return !isDeliveredStatus(st) && !/cancelad/i.test(st);
      });
      const batchPriority = (stRaw: string): number => {
        const st = String(stRaw || "");
        if (isLabelReadyStatus(st) || /aguardando (coleta|postagem)/i.test(st)) return 0;
        if (isAwaitingPaymentStatus(st) || /envio criado|^created$/i.test(st)) return 1;
        if (!st) return 2;
        if (isInTransitStatus(st)) return 3;
        return 4;
      };
      candidates.sort((a, b) => {
        const pa = batchPriority(String(a.envioecomStatus || ""));
        const pb = batchPriority(String(b.envioecomStatus || ""));
        if (pa !== pb) return pa - pb;
        const ta = a.envioecomStatusUpdatedAt?.getTime?.() ?? 0;
        const tb = b.envioecomStatusUpdatedAt?.getTime?.() ?? 0;
        return ta - tb; // mais antigos primeiro (travados em Pronto)
      });
    }

    const batch = candidates.slice(0, limit);
    const results: Array<{ orderId: string; ok: boolean; status?: string | null; message?: string }> = [];

    for (const order of batch) {
      try {
        const livePack = await resolveLiveForOrder(order);
        const live = livePack.result;
        if (!live.shipmentId && !live.barcode) {
          results.push({ orderId: order.id, ok: false, message: "Envio não encontrado" });
          continue;
        }
        const status = live.status || order.envioecomStatus || null;
        if (status) {
          await applyShipmentStatusToOrder({
            orderId: order.id,
            status,
            barcode: live.barcode,
            shipmentId: live.shipmentId,
            trackingKey: live.trackingKey,
            deliveryMode: live.deliveryMode,
            description: live.statusHistory?.length ? null : "Sync em lote (painel rastreios)",
            updatedAt: new Date().toISOString(),
            source: "tracking-board-sync",
            timeline: live.statusHistory,
            accountId: livePack.accountId,
          });
        }
        results.push({ orderId: order.id, ok: true, status });
      } catch (err) {
        results.push({
          orderId: order.id,
          ok: false,
          message: err instanceof Error ? err.message : "Erro no sync",
        });
      }
    }

    res.json({
      ok: true,
      synced: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    });
  } catch (err) {
    console.error("[EnvioEcom] tracking-board sync error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao sincronizar rastreios." });
  }
});

// --------------------------------------------------------------------------
// Webhook register / get (primary admin)
// --------------------------------------------------------------------------
router.get("/admin/envioecom/webhook", requirePrimaryAdmin, forbidSellerStaff, async (_req, res) => {
  try {
    const auths = await listConfiguredEnvioEcomAuths();
    if (!auths[0]) {
      res.status(503).json({ error: "NOT_CONFIGURED", message: "EnvioEcom não configurado." });
      return;
    }
    const config = await runWithEnvioEcomAuth(auths[0], async () => getWebhookConfig());
    res.json({ ...config, accountId: auths[0].accountId });
  } catch (err) {
    mapApiError(err, res);
  }
});

router.post("/admin/envioecom/webhook", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    if (!(await hasAnyEnvioEcomAccount())) {
      res.status(503).json({ error: "NOT_CONFIGURED", message: "EnvioEcom não configurado." });
      return;
    }

    const publicBase = String(
      req.body?.publicBaseUrl ||
        process.env.PUBLIC_API_URL ||
        process.env.API_PUBLIC_URL ||
        "",
    )
      .trim()
      .replace(/\/$/, "");

    const url =
      String(req.body?.url || "").trim() ||
      (publicBase ? `${publicBase}/api/webhook/envioecom` : "");

    if (!url) {
      res.status(400).json({
        error: "WEBHOOK_URL_REQUIRED",
        message: "Informe url ou configure PUBLIC_API_URL.",
      });
      return;
    }

    const enabled = req.body?.enabled !== false;
    const auths = await listConfiguredEnvioEcomAuths();
    if (!auths.length) {
      res.status(503).json({ error: "NOT_CONFIGURED", message: "Nenhuma API EnvioEcom configurada." });
      return;
    }
    const results: Array<{ accountId: string; ok: boolean; message?: string }> = [];
    for (const auth of auths) {
      try {
        const result = await runWithEnvioEcomAuth(auth, async () => registerWebhook(url, enabled));
        results.push({ accountId: auth.accountId, ok: true, message: result.message });
      } catch (err) {
        results.push({
          accountId: auth.accountId,
          ok: false,
          message: err instanceof Error ? err.message : "Falha ao registrar webhook",
        });
      }
    }
    res.json({
      url,
      enabled,
      registered: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    });
  } catch (err) {
    mapApiError(err, res);
  }
});

// --------------------------------------------------------------------------
// POST /api/webhook/envioecom — status updates
// --------------------------------------------------------------------------
router.post("/webhook/envioecom", async (req, res) => {
  // Responder rápido (timeout EnvioEcom ~10s)
  res.status(200).json({ ok: true });

  try {
    const event = String(req.body?.event || req.get("x-webhook-event") || "").trim();
    if (event && event !== "shipment.status_updated") {
      console.log("[EnvioEcom webhook] ignored event:", event);
      return;
    }

    const barcode = String(req.body?.barcode || "").trim();
    const status = String(req.body?.status || "").trim();
    const externalOrderNumber = String(req.body?.external_order_number || "").trim();
    const shipmentId = req.body?.shipment_id;
    const trackingKey = req.body?.tracking_key ? String(req.body.tracking_key) : null;
    const deliveryMode = req.body?.delivery_mode ? String(req.body.delivery_mode) : null;
    const freightCost = req.body?.freight_cost != null ? String(req.body.freight_cost) : null;
    const description = req.body?.description ? String(req.body.description) : null;
    const location =
      (req.body?.location ? String(req.body.location) : null) ||
      (req.body?.cidade ? String(req.body.cidade) : null) ||
      (req.body?.local ? String(req.body.local) : null) ||
      (req.body?.unidade ? String(req.body.unidade) : null);
    const updatedAt = req.body?.updated_at ? String(req.body.updated_at) : null;
    const timestamp = typeof req.body?.timestamp === "number" ? req.body.timestamp : null;

    if (!status) {
      console.warn("[EnvioEcom webhook] missing status");
      return;
    }

    let order: typeof ordersTable.$inferSelect | undefined;
    const matchedPackage = await findOrderShipmentByEnvioEcomRef({
      barcode,
      shipmentId,
      externalOrderNumber,
    });
    if (matchedPackage) {
      const pkgOrders = await db.select().from(ordersTable).where(eq(ordersTable.id, matchedPackage.orderId)).limit(1);
      order = pkgOrders[0];
    }

    if (!order && barcode) {
      const byBarcode = await findOrdersByEnvioEcomRef({ barcode });
      order = pickPreferredEnvioEcomOrderRow(byBarcode) ?? undefined;
    }

    if (!order && externalOrderNumber) {
      const byExternal = await db
        .select()
        .from(ordersTable)
        .where(
          or(
            eq(ordersTable.envioecomExternalOrderNumber, externalOrderNumber),
            eq(ordersTable.id, externalOrderNumber),
          ),
        );
      order = pickPreferredEnvioEcomOrderRow(byExternal) ?? undefined;

      if (!order) {
        const asNumber = Number(externalOrderNumber);
        const numericOnly =
          Number.isFinite(asNumber) && asNumber > 0 && String(asNumber) === externalOrderNumber;
        if (numericOnly) {
          const byNumber = await db
            .select()
            .from(ordersTable)
            .where(eq(ordersTable.orderNumber, asNumber));
          const bound = byNumber.filter((row) =>
            orderAlreadyBoundToEnvioEcomRef(row, { barcode, shipmentId, externalOrderNumber }),
          );
          order = pickPreferredEnvioEcomOrderRow(bound) ?? undefined;
        }
      }
    }

    if (!order && shipmentId != null) {
      const byShipment = await findOrdersByEnvioEcomRef({ shipmentId });
      order = pickPreferredEnvioEcomOrderRow(byShipment) ?? undefined;
    }

    if (!order) {
      console.warn("[EnvioEcom webhook] order not found", { barcode, externalOrderNumber, shipmentId });
      return;
    }

    const packages = await listOrderShipments(order.id);
    if (packages.length >= 2) {
      const pkg = matchedPackage && matchedPackage.orderId === order.id
        ? matchedPackage
        : matchPackageForShipmentRefs(packages, { shipmentId, barcode });
      if (!pkg) {
        console.log("[EnvioEcom webhook] ignore unmatched split shipment", {
          orderId: order.id,
          incomingShipmentId: shipmentId,
          barcode,
          status,
        });
        return;
      }
      await applyShipmentStatusToOrder({
        orderId: order.id,
        status,
        barcode: barcode || pkg.envioecomBarcode,
        shipmentId: shipmentId ?? pkg.envioecomShipmentId,
        trackingKey,
        deliveryMode,
        freightCost,
        externalOrderNumber: externalOrderNumber || pkg.envioecomExternalOrderNumber,
        description,
        location,
        updatedAt,
        timestamp,
        source: "webhook",
        packageId: pkg.id,
      });
      console.log("[EnvioEcom webhook] updated package", order.id, pkg.id, status);
      return;
    }

    const currentShipmentId = String(order.envioecomShipmentId || "").trim();
    const currentBarcode = String(order.envioecomBarcode || "").trim();
    const incomingShipmentId = shipmentId != null ? String(shipmentId).trim() : "";
    const sameShipment =
      (incomingShipmentId && currentShipmentId && incomingShipmentId === currentShipmentId) ||
      (barcode && currentBarcode && barcode === currentBarcode) ||
      (barcode && order.trackingCode && barcode === String(order.trackingCode));
    if (currentShipmentId || currentBarcode) {
      if (!sameShipment) {
        console.log("[EnvioEcom webhook] ignore other shipment", {
          orderId: order.id,
          currentShipmentId,
          incomingShipmentId,
          status,
        });
        return;
      }
    } else {
      console.log("[EnvioEcom webhook] ignore unlinked order", { orderId: order.id, status });
      return;
    }

    await applyShipmentStatusToOrder({
      orderId: order.id,
      status,
      barcode: barcode || order.envioecomBarcode,
      shipmentId: shipmentId ?? order.envioecomShipmentId,
      trackingKey,
      deliveryMode,
      freightCost,
      externalOrderNumber: externalOrderNumber || order.envioecomExternalOrderNumber,
      description,
      location,
      updatedAt,
      timestamp,
      source: "webhook",
    });

    console.log("[EnvioEcom webhook] updated order", order.id, status);
  } catch (err) {
    console.error("[EnvioEcom webhook] processing error:", err);
  }
});

// --------------------------------------------------------------------------
// GET /api/me/orders/:id/tracking — customer tracking
// --------------------------------------------------------------------------
router.get("/me/orders/:id/tracking", requireCustomerAuth, async (req, res) => {
  try {
    const session = getCustomerSession(req);
    if (!session) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }

    const orderId = String(req.params.id || "").trim();
    const rows = await db
      .select()
      .from(ordersTable)
      .where(and(eq(ordersTable.id, orderId), eq(ordersTable.userId, session.userId)))
      .limit(1);

    if (!rows[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    let order = rows[0];
    const existingPackages = await listOrderShipments(order.id);

    // Soft-sync: atualiza status na EnvioEcom quando o cliente abre o rastreio
    if (existingPackages.length >= 2) {
      for (const pkg of existingPackages) {
        if (!pkg.envioecomShipmentId && !pkg.envioecomBarcode && !pkg.envioecomTrackingKey) continue;
        try {
          const livePack = await resolveLiveForOrder(order, {
            shipmentId: pkg.envioecomShipmentId || undefined,
            barcode: pkg.envioecomBarcode || undefined,
            trackingKey: pkg.envioecomTrackingKey || undefined,
            externalOrderNumber: pkg.envioecomExternalOrderNumber || undefined,
            accountId: pkg.envioecomAccountId || undefined,
          });
          const live = livePack.result;
          if (live.status || live.barcode || live.shipmentId) {
            await applyShipmentStatusToOrder({
              orderId: order.id,
              status: live.status || pkg.envioecomStatus || "Em atualização",
              barcode: live.barcode,
              shipmentId: live.shipmentId,
              trackingKey: live.trackingKey,
              deliveryMode: live.deliveryMode,
              description: live.statusHistory?.length ? null : "Status atualizado ao consultar rastreio",
              updatedAt: new Date().toISOString(),
              source: "customer-tracking",
              timeline: live.statusHistory,
              accountId: livePack.accountId,
              packageId: pkg.id,
            });
          }
        } catch (syncErr) {
          console.warn("[EnvioEcom] customer tracking package soft-sync failed:", pkg.id, syncErr);
        }
      }
      const refreshed = await db.select().from(ordersTable).where(eq(ordersTable.id, order.id)).limit(1);
      if (refreshed[0]) order = refreshed[0];
    } else if (order.envioecomShipmentId || order.envioecomBarcode || order.envioecomTrackingKey) {
      try {
        const livePack = await resolveLiveForOrder(order);
        const live = livePack.result;
        if (live.status || live.barcode || live.shipmentId) {
          await applyShipmentStatusToOrder({
            orderId: order.id,
            status: live.status || order.envioecomStatus || "Em atualização",
            barcode: live.barcode,
            shipmentId: live.shipmentId,
            trackingKey: live.trackingKey,
            deliveryMode: live.deliveryMode,
            description: live.statusHistory?.length ? null : "Status atualizado ao consultar rastreio",
            updatedAt: new Date().toISOString(),
            source: "customer-tracking",
            timeline: live.statusHistory,
            accountId: livePack.accountId,
          });
          const refreshed = await db
            .select()
            .from(ordersTable)
            .where(eq(ordersTable.id, order.id))
            .limit(1);
          if (refreshed[0]) order = refreshed[0];
        }
      } catch (syncErr) {
        console.warn("[EnvioEcom] customer tracking soft-sync failed:", syncErr);
      }
    }

    const packages = await listOrderShipments(order.id);
    const base = publicTrackingPayload(order, packages);
    const history = Array.isArray(order.envioecomStatusHistory)
      ? (order.envioecomStatusHistory as StatusHistoryEntry[])
      : [];
    const packageLocation = pickLatestPackageLocation(history);

    let distanceKmFromCustomerCity: number | null = null;
    let distancePackageCity: string | null = null;
    let distanceCustomerCity: string | null = null;

    // Só estima quando há local no histórico e o pedido já saiu da fase de embalagem.
    const statusLower = String(order.envioecomStatus || "").toLowerCase();
    const stillPacking =
      /pronto para envio|etiqueta emitida|etiqueta gerada|processando envio|aguardando (expedi[cç][aã]o|postagem)|dc-e emitida|dce emitida|envio criado|aguardando pagamento/.test(
        statusLower,
      );
    if (packageLocation && !stillPacking && !isDeliveredStatus(order.envioecomStatus || "")) {
      try {
        const estimatePromise = estimateDistanceKmToCustomerCity({
          packageLocation,
          customerCity: order.addressCity,
          customerState: order.addressState,
          customerCep: order.addressCep,
        });
        const estimate = await Promise.race([
          estimatePromise,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
        ]);
        if (estimate) {
          distanceKmFromCustomerCity = estimate.km;
          distancePackageCity = estimate.packageCityLabel;
          distanceCustomerCity = estimate.customerCityLabel;
        }
      } catch (geoErr) {
        console.warn("[EnvioEcom] customer tracking distance estimate failed:", geoErr);
      }
    }

    res.json({
      tracking: {
        ...base,
        distanceKmFromCustomerCity,
        distancePackageCity,
        distanceCustomerCity,
      },
    });
  } catch (err) {
    console.error("[EnvioEcom] customer tracking error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao buscar rastreio." });
  }
});

const OPEN_ENVIOECOM_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;

function autoSyncRank(status: string | null | undefined): number {
  const st = String(status || "");
  if (isLabelReadyStatus(st)) return 0;
  if (!st.trim() || isAwaitingPaymentStatus(st) || /envio criado|^created$/i.test(st)) return 1;
  if (isInTransitStatus(st)) return 2;
  return 3;
}

function hasEnvioEcomBinding(barcode: string | null | undefined, shipmentId: string | null | undefined): boolean {
  return Boolean(String(barcode || "").trim() || String(shipmentId || "").trim());
}

function statusTextSame(a: string | null | undefined, b: string | null | undefined): boolean {
  return String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
}

async function bumpEnvioEcomPollCursor(target: { orderId: string; packageId: string | null }) {
  const now = new Date();
  if (target.packageId) {
    await db
      .update(orderShipmentsTable)
      .set({ envioecomStatusUpdatedAt: now })
      .where(eq(orderShipmentsTable.id, target.packageId));
    return;
  }
  await db
    .update(ordersTable)
    .set({ envioecomStatusUpdatedAt: now })
    .where(eq(ordersTable.id, target.orderId));
}

type OpenSyncTarget = {
  orderId: string;
  packageId: string | null;
  status: string | null;
  barcode: string | null;
  shipmentId: string | null;
  trackingKey: string | null;
  externalOrderNumber: string | null;
  accountId: string | null;
  updatedAtMs: number;
};

/**
 * Puxa o status na API EnvioEcom dos envios ainda abertos (Processando envio,
 * aguardando coleta, trânsito). Entregue/cancelado ficam de fora.
 * Pedido dividido: cada pacote. Sem split: a linha do pedido.
 */
export async function syncOpenEnvioEcomShipments(limit = 8): Promise<{
  checked: number;
  updated: number;
  unchanged: number;
  failed: number;
}> {
  const empty = { checked: 0, updated: 0, unchanged: 0, failed: 0 };
  if (!(await hasAnyEnvioEcomAccount())) return empty;

  const cutoff = new Date(Date.now() - OPEN_ENVIOECOM_LOOKBACK_MS);
  const batchSize = Math.min(20, Math.max(1, limit));

  const pkgRows = await db
    .select({
      id: orderShipmentsTable.id,
      orderId: orderShipmentsTable.orderId,
      envioecomStatus: orderShipmentsTable.envioecomStatus,
      envioecomBarcode: orderShipmentsTable.envioecomBarcode,
      envioecomShipmentId: orderShipmentsTable.envioecomShipmentId,
      envioecomTrackingKey: orderShipmentsTable.envioecomTrackingKey,
      envioecomExternalOrderNumber: orderShipmentsTable.envioecomExternalOrderNumber,
      envioecomAccountId: orderShipmentsTable.envioecomAccountId,
      envioecomStatusUpdatedAt: orderShipmentsTable.envioecomStatusUpdatedAt,
    })
    .from(orderShipmentsTable)
    .where(gt(orderShipmentsTable.createdAt, cutoff));

  const packageCountByOrder = new Map<string, number>();
  for (const row of pkgRows) {
    packageCountByOrder.set(row.orderId, (packageCountByOrder.get(row.orderId) || 0) + 1);
  }

  const targets: OpenSyncTarget[] = [];
  for (const row of pkgRows) {
    if ((packageCountByOrder.get(row.orderId) || 0) < 2) continue;
    if (!hasEnvioEcomBinding(row.envioecomBarcode, row.envioecomShipmentId)) continue;
    if (!shouldPollEnvioEcomStatus(row.envioecomStatus)) continue;
    targets.push({
      orderId: row.orderId,
      packageId: row.id,
      status: row.envioecomStatus,
      barcode: row.envioecomBarcode,
      shipmentId: row.envioecomShipmentId,
      trackingKey: row.envioecomTrackingKey,
      externalOrderNumber: row.envioecomExternalOrderNumber,
      accountId: row.envioecomAccountId,
      updatedAtMs: row.envioecomStatusUpdatedAt?.getTime?.() ?? 0,
    });
  }

  const orderRows = await db
    .select({
      id: ordersTable.id,
      envioecomStatus: ordersTable.envioecomStatus,
      envioecomBarcode: ordersTable.envioecomBarcode,
      envioecomShipmentId: ordersTable.envioecomShipmentId,
      envioecomTrackingKey: ordersTable.envioecomTrackingKey,
      envioecomExternalOrderNumber: ordersTable.envioecomExternalOrderNumber,
      envioecomAccountId: ordersTable.envioecomAccountId,
      envioecomStatusUpdatedAt: ordersTable.envioecomStatusUpdatedAt,
    })
    .from(ordersTable)
    .where(and(
      gt(ordersTable.createdAt, cutoff),
      or(
        isNotNull(ordersTable.envioecomBarcode),
        isNotNull(ordersTable.envioecomShipmentId),
      ),
    ));

  for (const row of orderRows) {
    if ((packageCountByOrder.get(row.id) || 0) >= 2) continue;
    if (!hasEnvioEcomBinding(row.envioecomBarcode, row.envioecomShipmentId)) continue;
    if (!shouldPollEnvioEcomStatus(row.envioecomStatus)) continue;
    targets.push({
      orderId: row.id,
      packageId: null,
      status: row.envioecomStatus,
      barcode: row.envioecomBarcode,
      shipmentId: row.envioecomShipmentId,
      trackingKey: row.envioecomTrackingKey,
      externalOrderNumber: row.envioecomExternalOrderNumber,
      accountId: row.envioecomAccountId,
      updatedAtMs: row.envioecomStatusUpdatedAt?.getTime?.() ?? 0,
    });
  }

  targets.sort((a, b) => {
    const rank = autoSyncRank(a.status) - autoSyncRank(b.status);
    if (rank !== 0) return rank;
    return a.updatedAtMs - b.updatedAtMs;
  });

  const batch = targets.slice(0, batchSize);
  let updated = 0;
  let unchanged = 0;
  let failed = 0;

  for (const target of batch) {
    try {
      const rows = await db.select().from(ordersTable).where(eq(ordersTable.id, target.orderId)).limit(1);
      const order = rows[0];
      if (!order) {
        unchanged += 1;
        continue;
      }

      const livePack = await resolveLiveForOrder(order, {
        shipmentId: target.shipmentId || undefined,
        barcode: target.barcode || undefined,
        trackingKey: target.trackingKey || undefined,
        externalOrderNumber: target.externalOrderNumber || undefined,
        accountId: target.accountId || undefined,
        strictIdentifier: Boolean(target.packageId),
      });
      const live = livePack.result;
      const liveStatus = String(live.status || "").trim();
      const liveBarcode = String(live.barcode || "").trim();
      if (!live.shipmentId && !live.barcode) {
        await bumpEnvioEcomPollCursor(target);
        failed += 1;
        continue;
      }

      const storedBarcode = String(target.barcode || "").trim();
      const changed = Boolean(liveStatus) && (
        !statusTextSame(liveStatus, target.status) ||
        (liveBarcode.length > 0 && liveBarcode !== storedBarcode)
      );
      if (!changed) {
        await bumpEnvioEcomPollCursor(target);
        unchanged += 1;
      } else {
        await applyShipmentStatusToOrder({
          orderId: order.id,
          status: liveStatus,
          barcode: live.barcode,
          shipmentId: live.shipmentId,
          trackingKey: live.trackingKey,
          deliveryMode: live.deliveryMode,
          description: live.statusHistory?.length ? null : "Status sincronizado automaticamente",
          updatedAt: new Date().toISOString(),
          source: "auto-sync",
          timeline: live.statusHistory,
          accountId: livePack.accountId,
          packageId: target.packageId,
        });
        updated += 1;
        console.log(
          `[EnvioEcom sync] #${order.orderNumber ?? order.id} ${target.status || "—"} → ${liveStatus}`,
        );
      }
    } catch (err) {
      failed += 1;
      console.warn(
        "[EnvioEcom sync] falha",
        target.orderId,
        err instanceof Error ? err.message : err,
      );
      try {
        await bumpEnvioEcomPollCursor(target);
      } catch {
        /* cursor segue no próximo ciclo */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  return { checked: batch.length, updated, unchanged, failed };
}

export default router;
