import { Router, type IRouter } from "express";
import crypto from "crypto";
import { db, ordersTable } from "@workspace/db";
import { and, eq, notInArray } from "drizzle-orm";
import { affectedRowsOf, paymentEffectsAllowed } from "../lib/pix-settlement";
import { broadcastNotification } from "./notifications";
import {
  createPixChargeWithProvider,
  buildCallbackUrl,
  fetchDentpegDepositStatus,
  genIdentifier,
  PIX_DURATION_MS,
  isPaymentConfirmed,
} from "../gateway";
import { ensureOrderCommission } from "../lib/affiliates";
import { consumePromoStockForPaidOrder } from "../lib/promo-stock";
import { releasePageStockReservations } from "../lib/page-stock";
import { sendOutboundWebhook } from "../lib/outbound-webhook";
import { queueReportanaOrderSync } from "../lib/reportana";
import { queueOrderPaidWhatsapp } from "../lib/order-paid-whatsapp";
import { recordOrderActivity } from "../lib/order-activity";
import { getChannelPixGateway } from "../lib/checkout-channel-settings";
import { allocateShippingSlot, isStandardShipping } from "../lib/shipping-queue-allocator";
import { rememberIssuedPixTransaction } from "../lib/pix-issue";
import { settlePixAgainstDuplicate } from "../lib/duplicate-order-payment-store";
import { isPixChaveTransactionId, pixChaveDepositFound } from "../lib/pix-chave";
import { qrSvgDataUrl } from "../lib/qr-code";

const router: IRouter = Router();

const ENABLE_LEGACY_PIX_CALLBACK =
  String(process.env.ENABLE_LEGACY_PIX_CALLBACK || "false").toLowerCase() === "true";
const LEGACY_PIX_CALLBACK_TOKEN = String(process.env.LEGACY_PIX_CALLBACK_TOKEN || "").trim();

function safeTokenEquals(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// POST /api/pix/generate
// Creates a PIX charge via the gateway and links it to an existing order.
// ---------------------------------------------------------------------------
router.post("/pix/generate", async (req, res) => {
  try {
    const { client, amount, shippingType, includeInsurance, orderId } = req.body as {
      client: { name: string; email: string; phone: string; document: string };
      amount: number;
      shippingType?: string;
      includeInsurance?: boolean;
      orderId?: string;
    };

    if (!client?.name || !client?.email || !client?.phone || !client?.document) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Nome, e-mail, telefone e CPF são obrigatórios." });
      return;
    }

    if (!orderId) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Pedido obrigatório para gerar o PIX." });
      return;
    }

    const [orderRow] = await db
      .select({
        id: ordersTable.id,
        status: ordersTable.status,
        total: ordersTable.total,
        transactionId: ordersTable.transactionId,
        pixCode: ordersTable.pixCode,
      })
      .from(ordersTable)
      .where(eq(ordersTable.id, orderId))
      .limit(1);
    if (!orderRow) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    if (orderRow.status === "paid" || orderRow.status === "completed") {
      res.status(409).json({ error: "ALREADY_PAID", message: "Este pedido já está pago." });
      return;
    }
    // Pix pela chave da loja: o código não vence nem muda de valor. Devolve o
    // mesmo (com os mesmos centavos), sem gerar cobrança no gateway.
    if (isPixChaveTransactionId(orderRow.transactionId)) {
      if (orderRow.status === "cancelled" || !orderRow.pixCode) {
        res.status(409).json({ error: "ORDER_CLOSED", message: "Este pedido não está mais aguardando pagamento." });
        return;
      }
      const amount = Number(orderRow.total);
      res.json({
        transactionId: orderRow.transactionId,
        status: "PENDING",
        gatewayProvider: "chave",
        pixCode: orderRow.pixCode,
        pixBase64: qrSvgDataUrl(orderRow.pixCode),
        pixImage: "",
        pixAmount: Number.isFinite(amount) ? amount : null,
        expiresAt: new Date(Date.now() + PIX_DURATION_MS).toISOString(),
        orderId,
        receiptUrl: null,
      });
      return;
    }
    const chargeAmount = Number(orderRow.total);
    if (!Number.isFinite(chargeAmount) || chargeAmount <= 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "O pedido não tem valor em aberto." });
      return;
    }

    const gatewayProvider = await getChannelPixGateway("store");
    const identifier = genIdentifier();
    // Single fixed callback URL — avoids the gateway's 20-webhook registration limit.
    // The generic handler matches transactions by transactionId in the body.
    const webhookSecret = String(process.env.WEBHOOK_SHARED_SECRET || "").trim();
    const callbackBase = buildCallbackUrl(req as never, "/webhook/pix");
    const callbackUrl = webhookSecret
      ? `${callbackBase}${callbackBase.includes("?") ? "&" : "?"}whsec=${encodeURIComponent(webhookSecret)}`
      : callbackBase;
    console.log(`[PIX] Creating charge for order ${orderId} via ${gatewayProvider}`);

    let gatewayData;
    try {
      gatewayData = await createPixChargeWithProvider({
        identifier,
        amount: chargeAmount,
        provider: gatewayProvider,
        client: {
          name:     client.name,
          email:    client.email,
          phone:    client.phone,
          document: client.document,
        },
        metadata: {
          orderId:          orderId || identifier,
          shippingType:     shippingType || "normal",
          includeInsurance: String(includeInsurance ?? false),
        },
        callbackUrl,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Erro ao gerar pagamento PIX.";
      res.status(400).json({ error: "GATEWAY_ERROR", message: msg });
      return;
    }

    const expiresAt = new Date(Date.now() + PIX_DURATION_MS).toISOString();

    await rememberIssuedPixTransaction(gatewayData.transactionId);
    if (orderId) {
      try {
        await db
          .update(ordersTable)
          .set({
            transactionId: gatewayData.transactionId,
            pixCode: gatewayData.pix?.code || null,
            status: "awaiting_payment",
            updatedAt: new Date(),
          })
          .where(eq(ordersTable.id, orderId));
        queueReportanaOrderSync(orderId);
      } catch (dbErr) {
        console.error("[PIX] DB update error:", dbErr);
      }
    }

    res.json({
      transactionId: gatewayData.transactionId,
      status:        gatewayData.status,
      gatewayProvider: gatewayData.gatewayProvider || gatewayProvider,
      pixCode:       gatewayData.pix?.code   || "",
      pixBase64:     gatewayData.pix?.base64 || "",
      pixImage:      gatewayData.pix?.image  || "",
      expiresAt,
      orderId:       orderId || identifier,
      receiptUrl:    gatewayData.order?.receiptUrl || null,
    });
  } catch (err) {
    console.error("[PIX] generate error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro interno ao gerar pagamento. Tente novamente." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/pix/status/:transactionId
// Returns the order status from the local database only.
// Payment confirmation is handled exclusively by the webhook (POST /api/webhook/pix).
// The gateway blocks server-side polling ("Tentativa de polling bloqueada!"),
// so the DB is the sole source of truth for payment status.
// ---------------------------------------------------------------------------
router.get("/pix/status/:transactionId", async (req, res) => {
  try {
    const { transactionId } = req.params;

    const rows = await db
      .select({
        id: ordersTable.id,
        status: ordersTable.status,
        shippingType: ordersTable.shippingType,
        updatedAt: ordersTable.updatedAt,
        bankDepositMatchStatus: ordersTable.bankDepositMatchStatus,
        bankDepositFitid: ordersTable.bankDepositFitid,
      })
      .from(ordersTable)
      .where(eq(ordersTable.transactionId, transactionId))
      .limit(1);

    const row = rows[0];

    // DentPeg supports status lookup; for IDs like dep_* we can refresh status live.
    if (transactionId.startsWith("dep_")) {
      const live = await fetchDentpegDepositStatus(transactionId);
      if (live?.status && row) {
        const normalized = String(live.status).toLowerCase();
        const isPaid = normalized === "depix_sent";
        const isCancelled = ["expired", "canceled", "refunded", "error"].includes(normalized);
        const nextOrderStatus = isPaid ? "paid" : isCancelled ? "cancelled" : row.status;

        if (nextOrderStatus !== row.status) {
          await db
            .update(ordersTable)
            .set({ status: nextOrderStatus, updatedAt: new Date() })
            .where(eq(ordersTable.id, row.id));

          if (nextOrderStatus === "paid") {
            await ensureOrderCommission(row.id);
            await consumePromoStockForPaidOrder(row.id);
            if (isStandardShipping(row.shippingType)) void allocateShippingSlot(row.id);
          }
          if (nextOrderStatus === "cancelled") {
            await releasePageStockReservations(row.id, "cancelled");
          }
          queueReportanaOrderSync(row.id);
        }

        const status = isPaid ? "OK" : isCancelled ? "CANCELED" : "PENDING";
        res.json({ transactionId, status, paidAt: null });
        return;
      }
    }

    const dbStatusMap: Record<string, string> = {
      paid:             "OK",
      completed:        "OK",
      awaiting_payment: "PENDING",
      pending:          "PENDING",
      cancelled:        "CANCELED",
    };

    const status = row ? (dbStatusMap[row.status] ?? "PENDING") : "PENDING";
    res.json({
      transactionId,
      status,
      paidAt: null,
      // Pix pela chave: o Pix já foi achado no extrato; o pagamento ainda é
      // confirmado à mão. Só para transactionId "chave_…".
      ...(isPixChaveTransactionId(transactionId)
        ? { depositFound: pixChaveDepositFound(row ? { ...row, transactionId } : null) }
        : {}),
    });
  } catch (err) {
    console.error("[PIX] status error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao consultar status." });
  }
});

// ---------------------------------------------------------------------------
// Legacy callback route (kept for backward compat)
// ---------------------------------------------------------------------------
router.post("/pix/callback/:token", async (req, res) => {
  try {
    const token = String(req.params.token || "").trim();
    if (!ENABLE_LEGACY_PIX_CALLBACK) {
      res.status(410).json({
        error: "LEGACY_CALLBACK_DISABLED",
        message: "Callback legado desabilitado por segurança.",
      });
      return;
    }
    if (!safeTokenEquals(LEGACY_PIX_CALLBACK_TOKEN, token)) {
      console.warn("[PIX] Legacy callback rejected: invalid token", {
        ip: req.ip,
        ua: req.get("user-agent"),
      });
      res.status(403).json({ error: "FORBIDDEN", message: "Token inválido." });
      return;
    }

    const body = req.body as { transactionId?: string; status?: string; amount?: unknown; chargeAmount?: unknown; originalAmount?: unknown; currency?: unknown; originalCurrency?: unknown };
    console.log("[PIX] Legacy callback", { transactionId: body.transactionId || null, status: body.status || null });

    if (body.transactionId && isPaymentConfirmed(body.status || "")) {
      const existing = await db
        .select({
          id: ordersTable.id,
          status: ordersTable.status,
          shippingType: ordersTable.shippingType,
          clientName: ordersTable.clientName,
          total: ordersTable.total,
        })
        .from(ordersTable)
        .where(eq(ordersTable.transactionId, body.transactionId))
        .limit(1);

      if (existing[0] && existing[0].status !== "paid" && existing[0].status !== "completed") {
        const settled = await settlePixAgainstDuplicate({
          orderId: existing[0].id,
          amount: typeof body.amount === "number" ? body.amount : null,
          transactionId: body.transactionId || null,
          orderTotal: existing[0].total,
          markPaid: async (writer, paidAmount) => {
            const updated = await writer.update(ordersTable).set({
              status: "paid",
              ...(paidAmount ? { paidAmount } : {}),
              updatedAt: new Date(),
            }).where(and(
              eq(ordersTable.id, existing[0].id),
              notInArray(ordersTable.status, ["paid", "completed"]),
            ));
            return affectedRowsOf(updated);
          },
        });
        if (settled.held) {
          res.json({ ok: true, held: true });
          return;
        }
        if (settled.applied) {
          await ensureOrderCommission(existing[0].id);
          await consumePromoStockForPaidOrder(existing[0].id);
          if (isStandardShipping(existing[0].shippingType)) void allocateShippingSlot(existing[0].id);
          broadcastNotification({
            type: "order_paid",
            data: { transactionId: body.transactionId, status: "paid" },
          });
          void sendOutboundWebhook("order_paid", {
            id: existing[0].id,
            transactionId: body.transactionId,
            status: "paid",
            clientName: existing[0].clientName,
            total: existing[0].total,
            source: "legacy_pix_callback",
          });
          await queueOrderPaidWhatsapp(existing[0].id, true);
          queueReportanaOrderSync(existing[0].id);
          void recordOrderActivity({
            orderId: existing[0].id,
            type: "status",
            label: "Pago (PIX)",
            actorType: "webhook",
            actorName: "PIX",
          });
        }
        res.json({ ok: true, held: false });
        return;
      }

      const updated = await db
        .update(ordersTable)
        .set({ status: "paid", updatedAt: new Date() })
        .where(and(
          eq(ordersTable.transactionId, body.transactionId),
          notInArray(ordersTable.status, ["paid", "completed"]),
        ));

      if (existing[0] && existing[0].status !== "paid" && existing[0].status !== "completed" && paymentEffectsAllowed(affectedRowsOf(updated))) {
        await ensureOrderCommission(existing[0].id);
        await consumePromoStockForPaidOrder(existing[0].id);
        if (isStandardShipping(existing[0].shippingType)) void allocateShippingSlot(existing[0].id);
        broadcastNotification({
          type: "order_paid",
          data: { transactionId: body.transactionId, status: "paid" },
        });
        void sendOutboundWebhook("order_paid", {
          id: existing[0].id,
          transactionId: body.transactionId,
          status: "paid",
          clientName: existing[0].clientName,
          total: existing[0].total,
          source: "legacy_pix_callback",
        });
        await queueOrderPaidWhatsapp(existing[0].id, true);
        queueReportanaOrderSync(existing[0].id);
        void recordOrderActivity({
          orderId: existing[0].id,
          type: "status",
          label: "Pago (PIX)",
          actorType: "webhook",
          actorName: "PIX",
        });
      }
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("[PIX] Callback error:", err);
    res.json({ ok: false });
  }
});

export default router;
