import { Router, type IRouter } from "express";
import { db, customChargesTable, ordersTable, sellersTable } from "@workspace/db";
import { desc, and, gte, lte, eq, ne, notInArray } from "drizzle-orm";
import { affectedRowsOf, legacyBodyMayConfirm } from "../lib/pix-settlement";
import { pixSecretBoundColumn, rememberIssuedPixTransaction, transactionWasIssuedWithSecret } from "../lib/pix-issue";
import crypto from "crypto";
import { getAdminScope, requireAdminAuth } from "./admin-auth";
import { broadcastNotification } from "./notifications";
import {
  createPixChargeWithProvider,
  buildCallbackUrl,
  genIdentifier,
  PIX_DURATION_MS,
  isPaymentConfirmed,
} from "../gateway";
import { getChannelPixGateway } from "../lib/checkout-channel-settings";
import { consumePromoStockForPaidOrder } from "../lib/promo-stock";
import { queueOrderPaidWhatsapp } from "../lib/order-paid-whatsapp";
import { scheduleFilmagemPaidNotice } from "../lib/order-filmagem-whatsapp";
import { appendChargeProof, applyConfirmedDifferenceCharge } from "../lib/difference-charge-apply";
import { adminProofDataError } from "../lib/admin-proof-data";
import { acceptedPublicSellerCode } from "../lib/public-seller-code";
import { chargeStatusLeavePaidBlocked, legacyChargeCallbackMayApply, manualChargeMayMarkPaid } from "../lib/order-edit-surplus-policy";
import { hasValidDirectToken, hasValidWebhookSecret } from "./webhooks";

const router: IRouter = Router();

function normalizeSellerCode(value: unknown): string | null {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized || null;
}

function getScopedSellerOrReject(req: Parameters<typeof router.get>[1] extends (req: infer R, _res: infer _S) => unknown ? R : never, res: Parameters<typeof router.get>[1] extends (_req: infer _R, res: infer S) => unknown ? S : never): { hasGlobalAccess: boolean; sellerCode: string | null } | null {
  const scope = getAdminScope(req as never);
  if (!scope) {
    (res as any).status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
    return null;
  }
  if (!scope.hasGlobalAccess && !scope.sellerCode) {
    (res as any).status(403).json({ error: "FORBIDDEN", message: "Usuário sem seller vinculado." });
    return null;
  }
  return { hasGlobalAccess: scope.hasGlobalAccess, sellerCode: normalizeSellerCode(scope.sellerCode) };
}

async function ensureChargeScopeOrReject(
  req: Parameters<typeof router.get>[1] extends (req: infer R, _res: infer _S) => unknown ? R : never,
  res: Parameters<typeof router.get>[1] extends (_req: infer _R, res: infer S) => unknown ? S : never,
  chargeId: string,
) {
  const scope = getScopedSellerOrReject(req, res);
  if (!scope) return null;

  const rows = await db
    .select({ id: customChargesTable.id, sellerCode: customChargesTable.sellerCode, orderId: customChargesTable.orderId, status: customChargesTable.status, amount: customChargesTable.amount, proofUrl: customChargesTable.proofUrl, proofUrls: customChargesTable.proofUrls })
    .from(customChargesTable)
    .where(eq(customChargesTable.id, chargeId))
    .limit(1);

  const charge = rows[0];
  if (!charge) {
    (res as any).status(404).json({ error: "NOT_FOUND", message: "Cobrança não encontrada." });
    return null;
  }

  if (scope.hasGlobalAccess) {
    return { scope, charge };
  }

  const chargeSellerCode = normalizeSellerCode(charge.sellerCode);
  if (chargeSellerCode && chargeSellerCode === scope.sellerCode) {
    return { scope, charge };
  }

  if (charge.orderId) {
    const parentOrderRows = await db
      .select({ sellerCode: ordersTable.sellerCode })
      .from(ordersTable)
      .where(eq(ordersTable.id, charge.orderId))
      .limit(1);
    const parentSellerCode = normalizeSellerCode(parentOrderRows[0]?.sellerCode);
    if (parentSellerCode && parentSellerCode === scope.sellerCode) {
      return { scope, charge };
    }
  }

  (res as any).status(404).json({ error: "NOT_FOUND", message: "Cobrança não encontrada." });
  return null;
}

// ---------------------------------------------------------------------------
// POST /api/custom-charges  (public)
// Create a custom PIX charge (payment link page).
// ---------------------------------------------------------------------------
router.post("/custom-charges", async (req, res) => {
  const requestId = Math.random().toString(36).slice(2, 9).toUpperCase();
  const t0 = Date.now();
  console.log(`[CustomCharge:${requestId}] ===== Incoming POST /api/custom-charges =====`);
  console.log(`[CustomCharge:${requestId}] Time: ${new Date().toISOString()}`);
  console.log(`[CustomCharge:${requestId}] pedido de cobrança`);

  try {
    const { client, address, amount, description, sellerCode } = req.body as {
      client: { name: string; email: string; phone: string; document: string };
      address?: {
        cep?: string; street?: string; number?: string; complement?: string;
        neighborhood?: string; city?: string; state?: string;
      };
      amount: number;
      description?: string;
      sellerCode?: string;
    };

    if (!client?.name || !client?.email || !client?.phone || !client?.document) {
      console.log(`[CustomCharge:${requestId}] Validation FAILED — missing fields`);
      res.status(400).json({ error: "INVALID_INPUT", message: "Nome, e-mail, telefone e CPF são obrigatórios." });
      return;
    }

    if (!amount || Number(amount) <= 0) {
      console.log(`[CustomCharge:${requestId}] Validation FAILED — invalid amount: ${amount}`);
      res.status(400).json({ error: "INVALID_INPUT", message: "Valor inválido." });
      return;
    }

    const knownSellers = sellerCode
      ? await db.select({ slug: sellersTable.slug }).from(sellersTable).where(eq(sellersTable.slug, String(sellerCode).trim().toLowerCase())).limit(1)
      : [];
    const publicSellerCode = acceptedPublicSellerCode(sellerCode, knownSellers.map((row) => row.slug));
    console.log(`[CustomCharge:${requestId}] Validation OK — amount=${amount} seller=${publicSellerCode || "none"}`);

    const id = crypto.randomBytes(8).toString("hex");
    const gatewayProvider = await getChannelPixGateway("store");
    const identifier = genIdentifier();
    // Single fixed callback URL — avoids the gateway's 20-webhook registration limit.
    // The generic handler matches transactions by transactionId in the body.
    const webhookSecret = String(process.env.WEBHOOK_SHARED_SECRET || "").trim();
    const callbackBase = buildCallbackUrl(req as never, "/webhook/pix");
    const callbackUrl = webhookSecret
      ? `${callbackBase}${callbackBase.includes("?") ? "&" : "?"}whsec=${encodeURIComponent(webhookSecret)}`
      : callbackBase;

    console.log(`[CustomCharge:${requestId}] Calling gateway — id=${id} amount=${Number(amount)}`);

    let gatewayData;
    try {
      gatewayData = await createPixChargeWithProvider({
        identifier,
        amount: Number(amount),
        provider: gatewayProvider,
        client: {
          name:     client.name,
          email:    client.email,
          phone:    client.phone,
          document: client.document,
        },
        metadata: { chargeId: id, description: description || "" },
        callbackUrl,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Erro ao gerar PIX.";
      console.error(`[CustomCharge:${requestId}] Gateway ERROR — ${msg} (${Date.now() - t0}ms)`);
      res.status(400).json({ error: "GATEWAY_ERROR", message: msg });
      return;
    }

    await rememberIssuedPixTransaction(gatewayData.transactionId);
    console.log(`[CustomCharge:${requestId}] Gateway OK — txId=${gatewayData.transactionId} (${Date.now() - t0}ms)`);

    await db.insert(customChargesTable).values({
      id,
      clientName:          client.name,
      clientEmail:         client.email,
      clientPhone:         client.phone,
      clientDocument:      client.document,
      addressCep:          address?.cep          || null,
      addressStreet:       address?.street       || null,
      addressNumber:       address?.number       || null,
      addressComplement:   address?.complement   || null,
      addressNeighborhood: address?.neighborhood || null,
      addressCity:         address?.city         || null,
      addressState:        address?.state        || null,
      description:         description || null,
      sellerCode:          publicSellerCode,
      amount:              String(amount),
      status:              "awaiting_payment",
      transactionId:       gatewayData.transactionId,
      pixSecretBound:      pixSecretBoundColumn(),
    });

    broadcastNotification({
      type: "new_charge",
      data: { id, clientName: client.name, amount, createdAt: new Date().toISOString() },
    });

    const expiresAt = new Date(Date.now() + PIX_DURATION_MS).toISOString();

    console.log(`[CustomCharge:${requestId}] SUCCESS — id=${id} txId=${gatewayData.transactionId} total=${Date.now() - t0}ms`);

    res.status(201).json({
      id,
      transactionId: gatewayData.transactionId,
      gatewayProvider: gatewayData.gatewayProvider || gatewayProvider,
      pixCode:   gatewayData.pix?.code   || "",
      pixBase64: gatewayData.pix?.base64 || "",
      pixImage:  gatewayData.pix?.image  || "",
      expiresAt,
      status: "awaiting_payment",
    });
  } catch (err) {
    console.error(`[CustomCharge:${requestId}] INTERNAL ERROR (${Date.now() - t0}ms):`, err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro interno. Tente novamente." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/custom-charges/status/:transactionId  (public)
// Returns the charge status from the local database only.
// Payment confirmation is handled exclusively by the webhook (POST /api/webhook/pix).
// The gateway blocks server-side polling ("Tentativa de polling bloqueada!"),
// so the DB is the sole source of truth for payment status.
// ---------------------------------------------------------------------------
router.get("/custom-charges/status/:transactionId", async (req, res) => {
  try {
    const { transactionId } = req.params;

    const rows = await db
      .select({ id: customChargesTable.id, status: customChargesTable.status })
      .from(customChargesTable)
      .where(eq(customChargesTable.transactionId, transactionId))
      .limit(1);

    const row = rows[0];

    const dbStatusMap: Record<string, string> = {
      paid:             "OK",
      awaiting_payment: "PENDING",
      pending:          "PENDING",
      cancelled:        "CANCELED",
    };

    const status = row ? (dbStatusMap[row.status] ?? "PENDING") : "PENDING";
    res.json({ transactionId, status });
  } catch (err) {
    console.error("[CustomCharge] status error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao consultar status." });
  }
});

// ---------------------------------------------------------------------------
// Legacy callback (kept for backward compat)
// ---------------------------------------------------------------------------
router.post("/custom-charges/callback/:token/:chargeId", async (req, res) => {
  try {
    const token = String(Array.isArray(req.params.token) ? req.params.token[0] : req.params.token || "").trim();
    const chargeId = String(Array.isArray(req.params.chargeId) ? req.params.chargeId[0] : req.params.chargeId || "").trim();
    if (!hasValidWebhookSecret(req) && !hasValidDirectToken(token)) {
      res.status(401).json({ ok: false, error: "UNTRUSTED_CALLBACK" });
      return;
    }
    const body = req.body as { transactionId?: string; status?: string };
    console.log("[CustomCharge] Legacy callback", { chargeId, status: body.status || null });

    if (isPaymentConfirmed(body.status || "")) {
      const existing = await db
        .select({ id: customChargesTable.id, status: customChargesTable.status, orderId: customChargesTable.orderId, amount: customChargesTable.amount, pixSecretBound: customChargesTable.pixSecretBound, transactionId: customChargesTable.transactionId })
        .from(customChargesTable)
        .where(eq(customChargesTable.id, chargeId))
        .limit(1);
      if (!existing[0]) {
        res.status(404).json({ ok: false, error: "NOT_FOUND" });
        return;
      }

      const incomingBound = await transactionWasIssuedWithSecret(body.transactionId || existing[0].transactionId);
      if (!legacyBodyMayConfirm({
        entitySecretBound: existing[0].pixSecretBound,
        incomingTransactionBound: incomingBound,
      })) {
        res.json({ ok: true, ignored: true, reason: "secret_bound" });
        return;
      }

      const parent = existing[0].orderId
        ? (await db.select({ status: ordersTable.status }).from(ordersTable).where(eq(ordersTable.id, existing[0].orderId)).limit(1))[0]
        : null;
      if (!legacyChargeCallbackMayApply({
        tokenValid: true,
        chargeStatus: existing[0].status,
        hasOrder: Boolean(existing[0].orderId),
        orderStatus: parent?.status ?? null,
      })) {
        res.json({ ok: true, ignored: true, reason: "status" });
        return;
      }

      if (existing[0]) {
        const applied = await applyConfirmedDifferenceCharge({
          chargeId,
          gatewayAmount: null,
          incomingTransactionId: body.transactionId,
        });
        if (applied.chargeBecamePaid) {
          broadcastNotification({ type: "charge_paid", data: { id: chargeId } });
        }
        if (applied.duplicate || !applied.applied) {
          res.json({ ok: true, duplicate: applied.duplicate });
          return;
        }
        if (applied.orderId && applied.status) {
          if (applied.status === "paid") {
            await consumePromoStockForPaidOrder(applied.orderId);
            await scheduleFilmagemPaidNotice(applied.orderId);
          }
          broadcastNotification({ type: "order_paid", data: { id: applied.orderId, status: applied.status } });
        }
      }
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("[CustomCharge] Callback error:", err);
    res.json({ ok: false });
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/custom-charges  (protected)
// ---------------------------------------------------------------------------
router.get("/admin/custom-charges", requireAdminAuth, async (req, res) => {
  try {
    const scope = getScopedSellerOrReject(req, res);
    if (!scope) return;

    const { dateFrom, dateTo, status, sellerCode } = req.query as Record<string, string>;
    const SP_OFFSET_MS = 3 * 60 * 60 * 1000;
    const conditions = [];

    if (dateFrom) {
      const from = new Date(dateFrom + "T00:00:00.000Z");
      from.setTime(from.getTime() + SP_OFFSET_MS);
      conditions.push(gte(customChargesTable.createdAt, from));
    }
    if (dateTo) {
      const to = new Date(dateTo + "T23:59:59.999Z");
      to.setTime(to.getTime() + SP_OFFSET_MS);
      conditions.push(lte(customChargesTable.createdAt, to));
    }
    if (status && status !== "all") {
      conditions.push(eq(customChargesTable.status, status));
    }
    if (!scope.hasGlobalAccess) {
      if (sellerCode && sellerCode !== "all" && normalizeSellerCode(sellerCode) !== scope.sellerCode) {
        res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para acessar outro seller." });
        return;
      }
      conditions.push(eq(customChargesTable.sellerCode, scope.sellerCode!));
    } else if (sellerCode && sellerCode !== "all") {
      conditions.push(eq(customChargesTable.sellerCode, sellerCode));
    }

    const charges = await db
      .select()
      .from(customChargesTable)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(customChargesTable.createdAt));

    res.json({
      charges: charges.map((c) => {
        let proofUrls: string[] = [];
        if (c.proofUrls) {
          try { proofUrls = JSON.parse(c.proofUrls); } catch { proofUrls = []; }
        }
        if (c.proofUrl && !proofUrls.includes(c.proofUrl)) {
          proofUrls = [c.proofUrl, ...proofUrls];
        }
        return {
          id:                  c.id,
          clientName:          c.clientName,
          clientEmail:         c.clientEmail,
          clientPhone:         c.clientPhone,
          clientDocument:      c.clientDocument,
          addressCep:          c.addressCep,
          addressStreet:       c.addressStreet,
          addressNumber:       c.addressNumber,
          addressComplement:   c.addressComplement,
          addressNeighborhood: c.addressNeighborhood,
          addressCity:         c.addressCity,
          addressState:        c.addressState,
          description:         c.description,
          sellerCode:          c.sellerCode ?? null,
          amount:              Number(c.amount),
          status:              c.status,
          transactionId:       c.transactionId,
          proofUrl:            c.proofUrl ?? null,
          proofUrls,
          observation:         c.observation ?? null,
          createdAt:           c.createdAt?.toISOString() ?? new Date().toISOString(),
        };
      }),
    });
  } catch (err) {
    console.error("[CustomCharge] admin list error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao buscar cobranças." });
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/custom-charges/export  (protected)
// ---------------------------------------------------------------------------
router.get("/admin/custom-charges/export", requireAdminAuth, async (req, res) => {
  try {
    const scope = getScopedSellerOrReject(req, res);
    if (!scope) return;

    const { dateFrom, dateTo, status, sellerCode } = req.query as Record<string, string>;
    const conditions = [];

    if (dateFrom) {
      // SP = UTC-3: midnight SP = 03:00 UTC
      const SP_OFFSET_MS = 3 * 60 * 60 * 1000;
      const from = new Date(dateFrom + "T00:00:00.000Z");
      from.setTime(from.getTime() + SP_OFFSET_MS);
      conditions.push(gte(customChargesTable.createdAt, from));
    }
    if (dateTo) {
      const SP_OFFSET_MS = 3 * 60 * 60 * 1000;
      const to = new Date(dateTo + "T23:59:59.999Z");
      to.setTime(to.getTime() + SP_OFFSET_MS);
      conditions.push(lte(customChargesTable.createdAt, to));
    }
    if (status && status !== "all") {
      conditions.push(eq(customChargesTable.status, status));
    }
    if (!scope.hasGlobalAccess) {
      if (sellerCode && sellerCode !== "all" && normalizeSellerCode(sellerCode) !== scope.sellerCode) {
        res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para acessar outro seller." });
        return;
      }
      conditions.push(eq(customChargesTable.sellerCode, scope.sellerCode!));
    } else if (sellerCode && sellerCode !== "all") {
      conditions.push(eq(customChargesTable.sellerCode, sellerCode));
    }

    const charges = await db
      .select()
      .from(customChargesTable)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(customChargesTable.createdAt));

    const header = "ID;Data;Cliente;Email;Telefone;CPF;Descrição;Vendedor;Valor;Status;Transação";
    const rows = charges.map((c) => [
      c.id,
      c.createdAt?.toLocaleString("pt-BR") ?? "",
      c.clientName,
      c.clientEmail,
      c.clientPhone,
      c.clientDocument,
      `"${c.description || ""}"`,
      c.sellerCode ?? "",
      c.amount,
      c.status,
      c.transactionId ?? "",
    ].join(";"));

    const csv = [header, ...rows].join("\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="cobranças-${Date.now()}.csv"`);
    res.send("\uFEFF" + csv);
  } catch (err) {
    console.error("[CustomCharge] export error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao exportar." });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/custom-charges/:id/status  (protected)
// Manually update a charge status (paid / cancelled / etc).
// ---------------------------------------------------------------------------
router.patch("/admin/custom-charges/:id/status", requireAdminAuth, async (req, res) => {
  try {
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const { status } = req.body as { status: string };

    const allowed = ["paid", "cancelled", "awaiting_payment", "pending"];
    if (!allowed.includes(status)) {
      res.status(400).json({ error: "INVALID_STATUS" });
      return;
    }

    const scoped = await ensureChargeScopeOrReject(req, res, id);
    if (!scoped) return;
    const existing = scoped.charge;

    if (chargeStatusLeavePaidBlocked(existing.status, status)) {
      res.status(409).json({ error: "CHARGE_ALREADY_PAID", message: "Cobrança paga não volta para outro status." });
      return;
    }
    if (status === "paid" && !manualChargeMayMarkPaid(Boolean(getAdminScope(req)?.isPrimary))) {
      res.status(409).json({ error: "PRIMARY_REQUIRED", message: "Só o admin principal pode marcar esta cobrança como paga." });
      return;
    }
    if (status !== "paid") {
      const updated = await db.update(customChargesTable).set({ status, updatedAt: new Date() }).where(and(
        eq(customChargesTable.id, id),
        ne(customChargesTable.status, "paid"),
      ));
      if (affectedRowsOf(updated) !== 1) {
        res.status(409).json({ error: "CHARGE_ALREADY_PAID", message: "Cobrança paga não volta para outro status." });
        return;
      }
      broadcastNotification({ type: "charge_status_updated", data: { id, status } });
      res.json({ ok: true, status });
      return;
    }

    const applied = await applyConfirmedDifferenceCharge({ chargeId: id, gatewayAmount: null });
    if (!applied.found) {
      res.status(404).json({ error: "NOT_FOUND", message: "Cobrança não encontrada." });
      return;
    }
    if (applied.chargeBecamePaid) {
      broadcastNotification({ type: "charge_paid", data: { id, status: "paid" } });
    }
    if (applied.applied) {
      if (applied.orderId && applied.status) {
        broadcastNotification({
          type: applied.status === "paid" || applied.status === "completed" ? "order_paid" : "order_status_updated",
          data: { id: applied.orderId, status: applied.status },
        });
        if (applied.status === "paid" || applied.status === "completed") {
          await queueOrderPaidWhatsapp(
            applied.orderId,
            applied.previousOrderStatus !== "paid" && applied.previousOrderStatus !== "completed",
          );
        }
      }
    }

    res.json({ ok: true, status });
  } catch (err) {
    console.error("[CustomCharge] status update error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/custom-charges/:id/proof  (protected)
// Upload proof of payment (base64 data URL).
// ---------------------------------------------------------------------------
router.patch("/admin/custom-charges/:id/proof", requireAdminAuth, async (req, res) => {
  try {
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const { proofData } = req.body as { proofData: string };

    const proofError = adminProofDataError(proofData);
    if (proofError) {
      res.status(400).json({ error: "INVALID_PROOF", message: proofError });
      return;
    }

    const scoped = await ensureChargeScopeOrReject(req, res, id);
    if (!scoped) return;

    const isPrimary = manualChargeMayMarkPaid(Boolean(getAdminScope(req)?.isPrimary));
    if (!isPrimary) {
      const attached = await appendChargeProof({ chargeId: id, proofUrl: proofData });
      if (!attached.found) {
        res.status(404).json({ error: "NOT_FOUND" });
        return;
      }
      if (!attached.proofSaved) {
        res.status(500).json({ error: "PROOF_NOT_SAVED" });
        return;
      }
      res.json({ ok: true, proofUrls: attached.proofUrls, propagated: false });
      return;
    }
    const applied = await applyConfirmedDifferenceCharge({
      chargeId: id,
      gatewayAmount: null,
      proofUrl: proofData,
    });
    if (!applied.found) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }
    if (!applied.proofSaved) {
      res.status(500).json({ error: "PROOF_NOT_SAVED" });
      return;
    }
    if (applied.chargeBecamePaid) {
      broadcastNotification({ type: "charge_paid", data: { id, status: "paid" } });
    }
    if (applied.applied) {
      if (applied.orderId && applied.status) {
        broadcastNotification({
          type: applied.status === "paid" || applied.status === "completed" ? "order_paid" : "order_status_updated",
          data: { id: applied.orderId, status: applied.status },
        });
        if (applied.status === "paid" || applied.status === "completed") {
          await queueOrderPaidWhatsapp(
            applied.orderId,
            applied.previousOrderStatus !== "paid" && applied.previousOrderStatus !== "completed",
          );
        }
      }
    }

    res.json({ ok: true, proofUrls: applied.proofUrls, propagated: applied.applied });
  } catch (err) {
    console.error("[CustomCharge] proof upload error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/custom-charges/:id/observation  (protected)
// ---------------------------------------------------------------------------
router.patch("/admin/custom-charges/:id/observation", requireAdminAuth, async (req, res) => {
  try {
    let id = req.params.id;
    if (Array.isArray(id)) id = id[0];
    const scoped = await ensureChargeScopeOrReject(req, res, id);
    if (!scoped) return;

    const { observation } = req.body as { observation?: string };
    await db
      .update(customChargesTable)
      .set({ observation: observation?.trim() || null, updatedAt: new Date() })
      .where(eq(customChargesTable.id, id));
    res.json({ ok: true });
  } catch (err) {
    console.error("[CustomCharge] observation update error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR" });
  }
});

export default router;
