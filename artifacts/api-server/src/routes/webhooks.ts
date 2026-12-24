/**
 * Unified Gateway Webhook Handler
 *
 * The gateway calls these URLs when a PIX transaction status changes.
 * We update both orders and custom-charges tables accordingly, then
 * broadcast an SSE notification to all connected admin sessions.
 *
 * URL format:
 *   POST /api/webhook/pix/order/:token/:orderId
 *   POST /api/webhook/pix/charge/:token/:chargeId
 *   POST /api/webhook/pix        (generic — gateway uses transactionId to match)
 */
import { Router, type IRouter } from "express";
import { isPixChaveTransactionId } from "../lib/pix-chave";
import type { Request } from "express";
import crypto from "crypto";
import { db, ordersTable, customChargesTable } from "@workspace/db";
import { and, eq, notInArray } from "drizzle-orm";
import { broadcastNotification } from "./notifications";
import { fetchTransactionStatus, isPaymentConfirmed } from "../gateway";
import {
  affectedRowsOf,
  isPaymentCancelled,
  paymentEffectsAllowed,
  statusFromGatewayEvent,
} from "../lib/pix-settlement";
import { incrementCouponUse } from "./coupons";
import { ensureOrderCommission } from "../lib/affiliates";
import { consumePromoStockForPaidOrder } from "../lib/promo-stock";
import { releasePageStockReservations } from "../lib/page-stock";
import { sendOutboundWebhook } from "../lib/outbound-webhook";
import { queueReportanaOrderSync } from "../lib/reportana";
import { queueOrderPaidWhatsapp } from "../lib/order-paid-whatsapp";
import { recordOrderActivity } from "../lib/order-activity";
import { markSubscriptionFromWebhook } from "../lib/customer-subscription";
import { confirmRaffleReservationPayment } from "../lib/raffle-payment";
import { isOutboundRealEvent } from "../lib/outbound-webhook-url";
import { requirePrimaryAdmin } from "./admin-auth";
import { paidAmountForConfirmedPix } from "../lib/order-edit-surplus-policy";
import { applyConfirmedDifferenceCharge } from "../lib/difference-charge-apply";
import { settlePixAgainstDuplicate } from "../lib/duplicate-order-payment-store";

const router: IRouter = Router();

function recordPixPaid(orderId: string, detail?: string | null) {
  void recordOrderActivity({
    orderId,
    type: "status",
    label: "Pago (PIX)",
    actorType: "webhook",
    actorName: "PIX",
    detail: detail ?? null,
  });
}

const WEBHOOK_SHARED_SECRET = String(process.env.WEBHOOK_SHARED_SECRET || "").trim();
const WEBHOOK_DIRECT_TOKEN = String(process.env.WEBHOOK_DIRECT_TOKEN || WEBHOOK_SHARED_SECRET).trim();
const SECURITY_REQUIRE_WEBHOOK_SHARED_SECRET =
  String(process.env.SECURITY_REQUIRE_WEBHOOK_SHARED_SECRET || "true").toLowerCase() === "true";

interface GatewayCallback {
  transactionId?: string;
  identifier?: string;
  status?: string;
  amount?: number;
  paidAt?: string;
  metadata?: Record<string, string>;
}

function safeTokenEquals(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readWebhookSecret(req: Request): string {
  const headerSecret = String(req.get("x-webhook-secret") || req.get("x-signature") || "").trim();
  if (headerSecret) return headerSecret;
  const querySecret = req.query?.whsec;
  return typeof querySecret === "string" ? querySecret.trim() : "";
}

export function hasValidWebhookSecret(req: Request): boolean {
  if (!WEBHOOK_SHARED_SECRET) {
    return !SECURITY_REQUIRE_WEBHOOK_SHARED_SECRET;
  }
  return safeTokenEquals(WEBHOOK_SHARED_SECRET, readWebhookSecret(req));
}

export function hasValidDirectToken(token: string | undefined): boolean {
  return safeTokenEquals(WEBHOOK_DIRECT_TOKEN, String(token || "").trim());
}

async function handleCallback(body: GatewayCallback) {
  const { transactionId, identifier, status, metadata } = body;

  console.log("[WEBHOOK] Received", { transactionId: transactionId || null, status: status || null });

  if (!status) {
    console.log("[WEBHOOK] No status, ignoring.");
    return { matched: false, reason: "no_status" };
  }

  // Pix pela chave da loja ("chave_…") não passa por gateway: só o admin
  // confirma. Nenhum aviso de gateway mexe nesse pedido.
  if (isPixChaveTransactionId(transactionId)) {
    console.warn("[WEBHOOK] Ignored gateway callback for store-key Pix order");
    return { matched: false, reason: "pix_chave_manual" };
  }

  const confirmed = isPaymentConfirmed(status);
  const cancelled = isPaymentCancelled(status);

  // -----------------------------------------------------------------------
  // 1. Try to update orders table
  // -----------------------------------------------------------------------
  let orderUpdated = false;

  if (transactionId) {
    const existing = await db
      .select({ id: ordersTable.id, status: ordersTable.status, couponCode: ordersTable.couponCode, total: ordersTable.total, paidAmount: ordersTable.paidAmount, clientName: ordersTable.clientName })
      .from(ordersTable)
      .where(eq(ordersTable.transactionId, transactionId))
      .limit(1);

    if (existing.length > 0) {
      const row = existing[0]!;
      if (row.status !== "paid" && row.status !== "completed") {
        const newStatus = confirmed ? "paid" : cancelled ? "cancelled" : row.status;
        if (newStatus !== row.status) {
          if (confirmed && newStatus === "paid") {
            const settled = await settlePixAgainstDuplicate({
              orderId: row.id,
              amount: body.amount,
              transactionId: transactionId || null,
              orderTotal: row.total,
              existingPaidAmount: row.paidAmount,
              markPaid: async (writer, paidAmount) => {
                const updated = await writer.update(ordersTable).set({
                  status: "paid",
                  ...(paidAmount ? { paidAmount } : {}),
                  updatedAt: new Date(),
                }).where(and(
                  eq(ordersTable.id, row.id),
                  notInArray(ordersTable.status, ["paid", "completed"]),
                ));
                return affectedRowsOf(updated);
              },
            });
            if (settled.applied) {
              if (row.couponCode) await incrementCouponUse(row.couponCode);
              await ensureOrderCommission(row.id);
              await consumePromoStockForPaidOrder(row.id);
              broadcastNotification({
                type: "order_paid",
                data: { id: row.id, transactionId, status: "paid" },
              });
              void sendOutboundWebhook("order_paid", {
                id: row.id,
                transactionId,
                status: "paid",
                clientName: row.clientName,
                total: row.total,
              });
              await queueOrderPaidWhatsapp(row.id, true);
              recordPixPaid(row.id);
              queueReportanaOrderSync(row.id);
              console.log(`[WEBHOOK] Order ${row.id} updated to paid`);
            }
          } else {
          const pixCash = confirmed ? paidAmountForConfirmedPix({ gatewayAmount: body.amount, orderTotal: row.total, existingPaidAmount: row.paidAmount }) : null;
          const setPaidAmount = pixCash ? { paidAmount: pixCash } : {};
          const updated = await db
            .update(ordersTable)
            .set({ status: newStatus, ...setPaidAmount, updatedAt: new Date() })
            .where(and(
              eq(ordersTable.id, row.id),
              notInArray(ordersTable.status, ["paid", "completed"]),
            ));
          if (paymentEffectsAllowed(affectedRowsOf(updated))) {
            if (!confirmed && newStatus === "cancelled") {
              await releasePageStockReservations(row.id, "cancelled");
            }
            broadcastNotification({
              type: "order_status_updated",
              data: { id: row.id, transactionId, status: newStatus },
            });
            queueReportanaOrderSync(row.id);
            console.log(`[WEBHOOK] Order ${row.id} updated to ${newStatus}`);
          }
          }
        }
      }
      orderUpdated = true;
    }
  }

  // -----------------------------------------------------------------------
  // 2. Try to update custom charges table
  // -----------------------------------------------------------------------
  let chargeUpdated = false;

  if (transactionId || metadata?.chargeId) {
    let rows: Array<{ id: string; status: string; orderId: string | null; amount: string | null; transactionId: string | null }> = [];

    if (metadata?.chargeId) {
      rows = await db
        .select({ id: customChargesTable.id, status: customChargesTable.status, orderId: customChargesTable.orderId, amount: customChargesTable.amount, transactionId: customChargesTable.transactionId })
        .from(customChargesTable)
        .where(eq(customChargesTable.id, metadata.chargeId))
        .limit(1);
    }

    if (rows.length === 0 && transactionId) {
      rows = await db
        .select({ id: customChargesTable.id, status: customChargesTable.status, orderId: customChargesTable.orderId, amount: customChargesTable.amount, transactionId: customChargesTable.transactionId })
        .from(customChargesTable)
        .where(eq(customChargesTable.transactionId, transactionId))
        .limit(1);
    }

    if (rows.length > 0) {
      const row = rows[0]!;
      if (confirmed) {
        const applied = await applyConfirmedDifferenceCharge({
          chargeId: row.id,
          gatewayAmount: body.amount,
          incomingTransactionId: transactionId,
        });
        if (applied.chargeBecamePaid) {
          broadcastNotification({ type: "charge_paid", data: { id: row.id, transactionId, status: "paid" } });
        }
        if (applied.applied && applied.orderId && applied.status) {
          broadcastNotification({
            type: applied.status === "paid" || applied.status === "completed" ? "order_paid" : "order_status_updated",
            data: { id: applied.orderId, status: applied.status },
          });
          if (applied.status === "paid" || applied.status === "completed") {
            void sendOutboundWebhook("order_paid", {
              id: applied.orderId,
              status: applied.status,
              clientName: applied.clientName,
              total: applied.orderTotal,
              source: "difference_charge",
            });
            await queueOrderPaidWhatsapp(
              applied.orderId,
              applied.previousOrderStatus !== "paid" && applied.previousOrderStatus !== "completed",
            );
            recordPixPaid(applied.orderId, "Cobrança de diferença");
            await ensureOrderCommission(applied.orderId);
            if (applied.previousOrderStatus !== "paid" && applied.previousOrderStatus !== "completed") {
              await consumePromoStockForPaidOrder(applied.orderId);
            }
          }
          queueReportanaOrderSync(applied.orderId);
        }
      } else if (row.status !== "paid" && cancelled) {
        const cancelledCharge = await db.update(customChargesTable).set({ status: "cancelled", updatedAt: new Date() }).where(and(
          eq(customChargesTable.id, row.id),
          notInArray(customChargesTable.status, ["paid"]),
        ));
        if (affectedRowsOf(cancelledCharge) > 0) {
          broadcastNotification({ type: "charge_status_updated", data: { id: row.id, transactionId, status: "cancelled" } });
        }
      }
      chargeUpdated = true;
    }
  }

  const subscriptionUpdated = await markSubscriptionFromWebhook({
    transactionId,
    confirmed,
    cancelled,
  });
  if (subscriptionUpdated && confirmed) {
    console.log(`[WEBHOOK] Subscription ${transactionId} marked paid`);
  }

  const raffleResult = transactionId
    ? await confirmRaffleReservationPayment({ transactionId, confirmed })
    : { matched: false, confirmed: false };
  const raffleUpdated = Boolean(confirmed && raffleResult.matched);
  if (raffleUpdated) {
    console.log(`[WEBHOOK] Raffle reservation ${raffleResult.reservationId} ${raffleResult.ignored ? "ignored" : "paid"}`);
  }

  return {
    matched: orderUpdated || chargeUpdated || subscriptionUpdated || raffleUpdated,
    orderUpdated,
    chargeUpdated,
    subscriptionUpdated,
    raffleUpdated,
  };
}

// Generic webhook — gateway can call with just the transactionId/status
// Handles APPCNPay format: { event, transaction: { id, status, ... }, client }
router.post("/webhook/pix", async (req, res) => {
  try {
    const trustedWebhook = hasValidWebhookSecret(req);
    const raw = req.body as Record<string, unknown>;
    console.log("[WEBHOOK/pix] aviso", { event: typeof raw.event === "string" ? raw.event : null });

    const tx = (raw.transaction as Record<string, unknown>) ?? raw;
    const dentpegData = (raw.data as Record<string, unknown>) ?? {};
    const normalized: GatewayCallback = {
      transactionId: String(tx.id || dentpegData.depositId || raw.transactionId || raw.transaction_id || "").trim() || undefined,
      identifier:    String(tx.identifier || raw.identifier || "").trim() || undefined,
      status:        String(tx.status || dentpegData.status || raw.status || "").trim() || undefined,
    };

    if (!normalized.status && raw.event) {
      const fromEvent = statusFromGatewayEvent(raw.event);
      if (fromEvent) normalized.status = fromEvent;
    }

    if (!trustedWebhook) {
      if (!normalized.transactionId) {
        console.warn("[WEBHOOK/pix] Rejected untrusted webhook without transactionId", {
          ip: req.ip,
          ua: req.get("user-agent"),
        });
        res.status(403).json({ ok: false, error: "UNTRUSTED_WEBHOOK", reason: "missing_transaction_id" });
        return;
      }

      const gatewayStatus = await fetchTransactionStatus(normalized.transactionId);
      if (!gatewayStatus?.status) {
        console.warn("[WEBHOOK/pix] Rejected untrusted webhook due to unverifiable transaction", {
          transactionId: normalized.transactionId,
          ip: req.ip,
          ua: req.get("user-agent"),
        });
        res.status(403).json({ ok: false, error: "UNTRUSTED_WEBHOOK", reason: "gateway_verification_failed" });
        return;
      }

      normalized.status = gatewayStatus.status;
      console.warn("[WEBHOOK/pix] Untrusted webhook accepted only after gateway verification", {
        transactionId: normalized.transactionId,
        verifiedStatus: gatewayStatus.status,
      });
    }

    console.log("[WEBHOOK/pix] Normalized", { transactionId: normalized.transactionId || null, status: normalized.status || null });

    const result = await handleCallback(normalized);
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[WEBHOOK] Error:", err);
    res.json({ ok: false });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// UNIVERSAL WEBHOOK — accepts any payment gateway or platform
//
// Accepted status values (case-insensitive):
//   PAID / OK / APPROVED / CONFIRMED / COMPLETED / SUCCESS  → mark paid
//   CANCELED / CANCELLED / REJECTED / FAILED / REFUNDED     → mark cancelled
//
// Accepted body formats:
//   { transactionId, status }                              (APPCNPay, generic)
//   { id, status }                                         (many gateways)
//   { transaction_id, status }                             (snake_case variant)
//   { payment: { id, status } }                            (nested)
//   { data: { id, status } }                               (webhook wrapper)
//   { orderId, status }                                    (direct order update)
// ─────────────────────────────────────────────────────────────────────────────
router.post("/webhook", async (req, res) => {
  try {
    const trustedWebhook = hasValidWebhookSecret(req);
    // Normalize various payload shapes into our standard GatewayCallback
    const body = req.body as Record<string, unknown>;

    // Unwrap common wrapper fields
    const payload: Record<string, unknown> =
      (body.payment  as Record<string, unknown>) ||
      (body.data     as Record<string, unknown>) ||
      (body.event    as Record<string, unknown>) ||
      body;

    const rawTxId: string =
      String(payload.transactionId  || payload.transaction_id || payload.txid ||
             payload.id             || payload.identifier     || payload.externalId ||
             payload.external_id    || payload.reference      || payload.charge_id ||
             (body.data as Record<string, unknown> | undefined)?.depositId || "");

    let rawStatus: string =
      String(payload.status || payload.state || payload.situation || payload.paymentStatus ||
             payload.payment_status || (body.data as Record<string, unknown> | undefined)?.status || body.event || "");

    const metadata = payload.metadata;
    const metadataOrderId = metadata && typeof metadata === "object" && "orderId" in metadata
      ? (metadata as { orderId?: unknown }).orderId
      : "";
    const rawOrderId: string =
      String(body.orderId || payload.orderId || payload.order_id || metadataOrderId || "");

    if (!trustedWebhook) {
      if (rawOrderId) {
        console.warn("[WEBHOOK/universal] Rejected untrusted direct order update", {
          orderId: rawOrderId,
          ip: req.ip,
          ua: req.get("user-agent"),
        });
        res.status(403).json({ ok: false, error: "UNTRUSTED_WEBHOOK", reason: "direct_order_update_forbidden" });
        return;
      }
      if (!rawTxId) {
        console.warn("[WEBHOOK/universal] Rejected untrusted webhook without transactionId", {
          ip: req.ip,
          ua: req.get("user-agent"),
        });
        res.status(403).json({ ok: false, error: "UNTRUSTED_WEBHOOK", reason: "missing_transaction_id" });
        return;
      }

      const gatewayStatus = await fetchTransactionStatus(rawTxId);
      if (!gatewayStatus?.status) {
        console.warn("[WEBHOOK/universal] Rejected untrusted webhook due to unverifiable transaction", {
          transactionId: rawTxId,
          ip: req.ip,
          ua: req.get("user-agent"),
        });
        res.status(403).json({ ok: false, error: "UNTRUSTED_WEBHOOK", reason: "gateway_verification_failed" });
        return;
      }
      rawStatus = gatewayStatus.status;
      console.warn("[WEBHOOK/universal] Untrusted webhook accepted only after gateway verification", {
        transactionId: rawTxId,
        verifiedStatus: rawStatus,
      });
    }

    console.log(`[WEBHOOK/universal] txId=${rawTxId} status=${rawStatus} orderId=${rawOrderId}`);

    if (!rawStatus) {
      console.log("[WEBHOOK/universal] No status field found, ignoring.");
      res.json({ ok: true, matched: false, reason: "no_status" });
      return;
    }

    const eventName = typeof body.event === "string" ? body.event : "";
    const fromEvent = statusFromGatewayEvent(eventName);
    if (!rawStatus && fromEvent) rawStatus = fromEvent;
    const isConfirmed = isPaymentConfirmed(rawStatus);
    const isCanceled = isPaymentCancelled(rawStatus);

    const normalized: GatewayCallback = {
      transactionId: rawTxId || undefined,
      status: isConfirmed ? rawStatus : isCanceled ? "CANCELED" : rawStatus,
    };

    if (rawOrderId && trustedWebhook) {
      const rows = await db
        .select({
          id: ordersTable.id,
          status: ordersTable.status,
          couponCode: ordersTable.couponCode,
          total: ordersTable.total,
          paidAmount: ordersTable.paidAmount,
          clientName: ordersTable.clientName,
          transactionId: ordersTable.transactionId,
        })
        .from(ordersTable)
        .where(eq(ordersTable.id, rawOrderId))
        .limit(1);

      const row = rows[0];
      if (row && isPixChaveTransactionId(row.transactionId)) {
        console.warn("[WEBHOOK/universal] Ignored gateway webhook for store-key Pix order", { orderId: rawOrderId });
        res.json({ ok: true, ignored: "pix_chave_manual" });
        return;
      }
      if (row && row.status !== "paid" && row.status !== "completed") {
        const newStatus = isConfirmed ? "paid" : isCanceled ? "cancelled" : row.status;
        let heldDuplicate = false;
        if (newStatus !== row.status && isConfirmed && newStatus === "paid") {
          const settled = await settlePixAgainstDuplicate({
            orderId: rawOrderId,
            amount: typeof body.amount === "number" ? body.amount : null,
            transactionId: rawTxId || null,
            orderTotal: row.total,
            existingPaidAmount: row.paidAmount,
            markPaid: async (writer, paidAmount) => {
              const updated = await writer.update(ordersTable).set({
                status: "paid",
                ...(paidAmount ? { paidAmount } : {}),
                updatedAt: new Date(),
              }).where(and(
                eq(ordersTable.id, rawOrderId),
                notInArray(ordersTable.status, ["paid", "completed"]),
              ));
              return affectedRowsOf(updated);
            },
          });
          heldDuplicate = settled.held;
          if (settled.applied) {
            if (row.couponCode) await incrementCouponUse(row.couponCode);
            await ensureOrderCommission(rawOrderId);
            await consumePromoStockForPaidOrder(rawOrderId);
            broadcastNotification({ type: "order_paid", data: { id: rawOrderId, status: "paid" } });
            void sendOutboundWebhook("order_paid", {
              id: rawOrderId,
              status: "paid",
              clientName: row.clientName,
              total: row.total,
              source: "universal_webhook",
            });
            await queueOrderPaidWhatsapp(rawOrderId, true);
            recordPixPaid(rawOrderId);
            queueReportanaOrderSync(rawOrderId);
            console.log(`[WEBHOOK/universal] Order ${rawOrderId} → paid`);
          }
        } else if (newStatus !== row.status) {
          const updated = await db.update(ordersTable).set({ status: newStatus, updatedAt: new Date() }).where(and(
            eq(ordersTable.id, rawOrderId),
            notInArray(ordersTable.status, ["paid", "completed"]),
          ));
          if (paymentEffectsAllowed(affectedRowsOf(updated))) {
            if (newStatus === "cancelled") await releasePageStockReservations(rawOrderId, "cancelled");
            broadcastNotification({ type: "order_status_updated", data: { id: rawOrderId, status: newStatus } });
            queueReportanaOrderSync(rawOrderId);
            console.log(`[WEBHOOK/universal] Order ${rawOrderId} → ${newStatus}`);
          }
        }
        res.json({
          ok: true,
          matched: true,
          updated: heldDuplicate ? "held" : "order",
          id: rawOrderId,
          status: heldDuplicate ? row.status : newStatus,
          held: heldDuplicate || undefined,
        });
        return;
      }
    }

    const result = await handleCallback(normalized);
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[WEBHOOK/universal] Error:", err);
    res.json({ ok: false });
  }
});

// Per-order webhook URL
router.post("/webhook/pix/order/:token/:orderId", async (req, res) => {
  try {
    const { token, orderId } = req.params;
    const trustedWebhook = hasValidWebhookSecret(req) || hasValidDirectToken(token);
    if (!trustedWebhook) {
      console.warn("[WEBHOOK/order] Rejected webhook with invalid token/secret", {
        orderId,
        ip: req.ip,
        ua: req.get("user-agent"),
      });
      res.status(403).json({ ok: false, error: "UNTRUSTED_WEBHOOK" });
      return;
    }
    const raw = req.body as Record<string, unknown>;
    const incomingTx = String(raw.transactionId || raw.transaction_id || "").trim();

    if (orderId && isPaymentConfirmed(String(raw.status || ""))) {
      const rows = await db
        .select({
          id: ordersTable.id,
          status: ordersTable.status,
          couponCode: ordersTable.couponCode,
          total: ordersTable.total,
          paidAmount: ordersTable.paidAmount,
          clientName: ordersTable.clientName,
          transactionId: ordersTable.transactionId,
        })
        .from(ordersTable)
        .where(eq(ordersTable.id, orderId))
        .limit(1);
      const row = rows[0];
      if (row && isPixChaveTransactionId(row.transactionId)) {
        console.warn("[WEBHOOK] Ignored direct webhook for store-key Pix order", { orderId });
        res.json({ ok: true, ignored: "pix_chave_manual" });
        return;
      }
      if (row && row.status !== "paid" && row.status !== "completed") {
        const settled = await settlePixAgainstDuplicate({
          orderId: String(orderId),
          amount: typeof raw.amount === "number" ? raw.amount : null,
          transactionId: incomingTx || null,
          orderTotal: row.total,
          existingPaidAmount: row.paidAmount,
          markPaid: async (writer, paidAmount) => {
            const updated = await writer.update(ordersTable).set({
              status: "paid",
              ...(incomingTx ? { transactionId: incomingTx } : {}),
              ...(paidAmount ? { paidAmount } : {}),
              updatedAt: new Date(),
            }).where(and(eq(ordersTable.id, orderId), notInArray(ordersTable.status, ["paid", "completed"])));
            return affectedRowsOf(updated);
          },
        });
        if (settled.held) {
          res.json({ ok: true, held: true });
          return;
        }
        if (settled.applied) {
          if (row.couponCode) await incrementCouponUse(row.couponCode);
          await ensureOrderCommission(String(orderId));
          await consumePromoStockForPaidOrder(String(orderId));
          broadcastNotification({ type: "order_paid", data: { id: orderId, status: "paid" } });
          void sendOutboundWebhook("order_paid", {
            id: orderId,
            status: "paid",
            clientName: row.clientName,
            total: row.total,
            source: "direct_order_webhook",
          });
          await queueOrderPaidWhatsapp(String(orderId), true);
          recordPixPaid(String(orderId));
          queueReportanaOrderSync(String(orderId));
          console.log(`[WEBHOOK] Order ${orderId} paid via direct URL`);
        }
      }
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("[WEBHOOK] Order webhook error:", err);
    res.json({ ok: false });
  }
});

// Per-charge webhook URL
router.post("/webhook/pix/charge/:token/:chargeId", async (req, res) => {
  try {
    const { token, chargeId } = req.params;
    const trustedWebhook = hasValidWebhookSecret(req) || hasValidDirectToken(token);
    if (!trustedWebhook) {
      console.warn("[WEBHOOK/charge] Rejected webhook with invalid token/secret", {
        chargeId,
        ip: req.ip,
        ua: req.get("user-agent"),
      });
      res.status(403).json({ ok: false, error: "UNTRUSTED_WEBHOOK" });
      return;
    }
    const raw = req.body as Record<string, unknown>;
    const incomingTx = String(raw.transactionId || raw.transaction_id || "").trim();

    if (chargeId && isPaymentConfirmed(String(raw.status || ""))) {
      const rows = await db
        .select({
          id: customChargesTable.id,
          status: customChargesTable.status,
          orderId: customChargesTable.orderId,
          amount: customChargesTable.amount,
          transactionId: customChargesTable.transactionId,
        })
        .from(customChargesTable)
        .where(eq(customChargesTable.id, chargeId))
        .limit(1);
      const row = rows[0];

      if (row && isPaymentConfirmed(String(raw.status || ""))) {
        const gatewayAmount = Number(raw.amount ?? raw.value ?? 0);
        const applied = await applyConfirmedDifferenceCharge({
          chargeId,
          gatewayAmount,
          incomingTransactionId: incomingTx,
        });
        if (applied.chargeBecamePaid) {
          broadcastNotification({ type: "charge_paid", data: { id: chargeId, status: "paid" } });
        }
        if (applied.duplicate || !applied.applied) {
          res.json({ ok: true, duplicate: applied.duplicate });
          return;
        }
        if (applied.orderId && applied.status) {
          broadcastNotification({
            type: applied.status === "paid" || applied.status === "completed" ? "order_paid" : "order_status_updated",
            data: { id: applied.orderId, status: applied.status },
          });
          if (applied.status === "paid" || applied.status === "completed") {
            void sendOutboundWebhook("order_paid", {
              id: applied.orderId,
              status: applied.status,
              clientName: applied.clientName,
              total: applied.orderTotal,
              source: "direct_charge_webhook",
            });
            await queueOrderPaidWhatsapp(
              applied.orderId,
              applied.previousOrderStatus !== "paid" && applied.previousOrderStatus !== "completed",
            );
            recordPixPaid(applied.orderId, "Cobrança de diferença");
            await ensureOrderCommission(applied.orderId);
            if (applied.previousOrderStatus !== "paid" && applied.previousOrderStatus !== "completed") {
              await consumePromoStockForPaidOrder(applied.orderId);
            }
          }
          queueReportanaOrderSync(applied.orderId);
        }
      }
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("[WEBHOOK] Charge webhook error:", err);
    res.json({ ok: false });
  }
});

router.post("/admin/outbound-webhook/test", requirePrimaryAdmin, async (req, res) => {
  try {
    const eventRaw = String((req.body as { event?: string } | undefined)?.event || "new_order").trim();
    const eventType = isOutboundRealEvent(eventRaw) ? eventRaw : "new_order";
    const result = await sendOutboundWebhook(eventType, {
      message: "Teste manual disparado pelo painel administrativo.",
      clientName: "Cliente teste",
      total: 150,
      triggeredAt: new Date().toISOString(),
    }, { force: true });

    if (!result.sent) {
      res.status(400).json({ ok: false, error: result.error || "send_failed" });
      return;
    }

    res.json({ ok: true, status: result.status || 200 });
  } catch (err) {
    console.error("[OUTBOUND_WEBHOOK_TEST] Error:", err);
    res.status(500).json({ ok: false, error: "internal_error" });
  }
});

export default router;
