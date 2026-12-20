import { Router, type IRouter, type Request, type Response } from "express";
import crypto from "crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db, orderPaymentPreconfirmsTable, ordersTable, sellersTable } from "@workspace/db";
import { getAdminScope, requireAdminAuth, requirePrimaryAdmin } from "./admin-auth";
import {
  APPROVAL_ELIGIBLE_STATUSES,
  decidePreconfirm,
  isApprovalEligibleStatus,
  preconfirmListIncludesProof,
  preconfirmListProducts,
  preconfirmListProofFields,
  resolveApprovalClaim,
} from "../lib/payment-preconfirm-logic";
import { mysqlAffectedRows } from "../lib/mysql-affected-rows";
import { isMissingSchemaError } from "../lib/admin-user-access";
import { writeAdminAuditFromRequest } from "../lib/admin-audit";
import { clientIpFromRequest } from "../lib/admin-audit-payload";
import { incrementCouponUse } from "./coupons";
import { ensureOrderCommission } from "../lib/affiliates";
import { consumePromoStockForPaidOrder } from "../lib/promo-stock";
import { allocateShippingSlot, isStandardShipping } from "../lib/shipping-queue-allocator";
import { broadcastNotification } from "./notifications";
import { sendOutboundWebhook } from "../lib/outbound-webhook";
import { queueOrderPaidWhatsapp } from "../lib/order-paid-whatsapp";
import { queueReportanaOrderSync } from "../lib/reportana";
import { recordAdminActivity } from "../lib/order-activity";
import { coverageInputFromOrderRow, manualPaidAuditDetail, reconcileManualPaidAmount } from "../lib/order-edit-surplus-policy";
import {
  inspectPaymentProof,
  openPaymentProof,
  orderProofFromPreconfirm,
  paymentProofReadSecrets,
  paymentProofSendAccess,
  paymentProofViewAccess,
  persistPaymentProof,
  preconfirmProofPath,
  proofResponseHeaders,
  type ProofBlobStore,
} from "../lib/payment-proof";
import { getR2ObjectPrivate, isR2Configured, putR2ObjectPrivate } from "../lib/r2";
import { paymentProofSha256, type DuplicateConflict } from "../lib/duplicate-order-payment";
import {
  duplicateErrorCode,
  duplicateHttpStatus,
  forgetPreconfirmProofHash,
  dismissKaProofHold,
  listOpenPaymentHolds,
  loadDuplicateDecision,
  readOpenHoldAmount,
  recheckDuplicateLocked,
  recordPaymentProofHash,
  releasePaymentHold,
} from "../lib/duplicate-order-payment-store";

const router: IRouter = Router();
const NOTE_MAX = 2000;

function proofStore(): ProofBlobStore | null {
  if (!isR2Configured()) return null;
  return { put: putR2ObjectPrivate, get: getR2ObjectPrivate };
}

function routeId(value: string | string[]): string {
  return String(Array.isArray(value) ? value[0] : value || "").trim();
}

function isDuplicateKeyError(err: unknown): boolean {
  const record = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = String(record?.code || record?.cause?.code || "");
  const message = String(record?.message || record?.cause?.message || "");
  return code === "ER_DUP_ENTRY" || /duplicate/i.test(message);
}

function schemaFailure(res: { status: (code: number) => { json: (body: unknown) => void } }, err: unknown): boolean {
  if (!isMissingSchemaError(err)) return false;
  res.status(503).json({
    error: "MIGRATION_REQUIRED",
    message: "Falta aplicar a migration da vendedora. Nenhum pedido foi alterado.",
  });
  return true;
}

type PaidOrderSnapshot = {
  couponCode: string | null;
  total: string;
  clientName: string;
  shippingType: string;
};

/**
 * Efeitos da confirmação real. Só é chamada depois do commit, e só quando
 * o UPDATE do pedido afetou 1 linha. A pré-confirmação não chama isto.
 * Ponto de extensão: um aviso extra pela Z-API poderia entrar depois da aprovação.
 * Esta versão não envia mensagem nenhuma na pré-confirmação.
 */
async function runPaidSideEffects(orderId: string, order: PaidOrderSnapshot): Promise<void> {
  if (order.couponCode) await incrementCouponUse(order.couponCode);
  await ensureOrderCommission(orderId);
  await consumePromoStockForPaidOrder(orderId);
  if (isStandardShipping(String(order.shippingType || ""))) {
    void allocateShippingSlot(orderId);
  }
  broadcastNotification({ type: "order_status_updated", data: { id: orderId, status: "paid" } });
  void sendOutboundWebhook("order_paid", {
    id: orderId,
    status: "paid",
    clientName: order.clientName,
    total: order.total,
    source: "admin_preconfirm_approval",
  });
  await queueOrderPaidWhatsapp(orderId, true);
  queueReportanaOrderSync(orderId);
}

router.get("/admin/orders/payment-preconfirms", requirePrimaryAdmin, async (req, res) => {
  try {
    getAdminScope(req);
    const status = String(req.query.status || "pending_admin");
    const includeProof = preconfirmListIncludesProof(req.query.includeProof);
    const allowed = status === "all" ? null : (status === "approved" || status === "rejected" ? status : "pending_admin");
    const columns = {
      id: orderPaymentPreconfirmsTable.id,
      orderId: orderPaymentPreconfirmsTable.orderId,
      status: orderPaymentPreconfirmsTable.status,
      confirmedBy: orderPaymentPreconfirmsTable.confirmedBy,
      confirmedAt: orderPaymentPreconfirmsTable.confirmedAt,
      note: orderPaymentPreconfirmsTable.note,
      reviewedBy: orderPaymentPreconfirmsTable.reviewedBy,
      reviewedAt: orderPaymentPreconfirmsTable.reviewedAt,
      reviewNote: orderPaymentPreconfirmsTable.reviewNote,
      createdAt: orderPaymentPreconfirmsTable.createdAt,
      hasProof: sql<number>`(${orderPaymentPreconfirmsTable.proofUrl} IS NOT NULL)`.as("has_proof"),
      proofHint: sql<string | null>`CONCAT(LEFT(${orderPaymentPreconfirmsTable.proofUrl}, 40), RIGHT(${orderPaymentPreconfirmsTable.proofUrl}, 40))`.as("proof_hint"),
    };
    const rows = allowed
      ? await db
        .select(columns)
        .from(orderPaymentPreconfirmsTable)
        .where(eq(orderPaymentPreconfirmsTable.status, allowed))
        .orderBy(asc(orderPaymentPreconfirmsTable.createdAt))
        .limit(200)
      : await db
        .select(columns)
        .from(orderPaymentPreconfirmsTable)
        .orderBy(desc(orderPaymentPreconfirmsTable.createdAt))
        .limit(200);

    const orderIds = Array.from(new Set(rows.map((row) => row.orderId)));
    const orders = orderIds.length
      ? await db
        .select({
          id: ordersTable.id,
          orderNumber: ordersTable.orderNumber,
          clientName: ordersTable.clientName,
          total: ordersTable.total,
          status: ordersTable.status,
          createdAt: ordersTable.createdAt,
          products: ordersTable.products,
          sellerCode: ordersTable.sellerCode,
        })
        .from(ordersTable)
        .where(inArray(ordersTable.id, orderIds))
      : [];
    const byId = new Map(orders.map((order) => [order.id, order]));
    let sellerNames = new Map<string, string>();
    try {
      const sellerRows = await db.select({ slug: sellersTable.slug, displayName: sellersTable.displayName }).from(sellersTable);
      sellerNames = new Map(sellerRows.map((seller) => [String(seller.slug || "").trim().toLowerCase(), String(seller.displayName || "").trim()]));
    } catch {
      sellerNames = new Map();
    }
    const conflictLists = await Promise.all(rows.map(async (row) => {
      try {
        const decision = await loadDuplicateDecision({
          orderId: row.orderId,
          actor: "primary_approve",
          actorIsPrimary: true,
        });
        return decision?.conflicts || [];
      } catch {
        return [] as DuplicateConflict[];
      }
    }));

    res.json({
      items: rows.map((row, index) => {
        const order = byId.get(row.orderId);
        const proof = preconfirmListProofFields(includeProof, row.proofHint, Boolean(Number(row.hasProof)), row.orderId);
        const sellerCode = String(order?.sellerCode || "").trim().toLowerCase();
        return {
          id: row.id,
          orderId: row.orderId,
          status: row.status,
          confirmedBy: row.confirmedBy,
          confirmedAt: row.confirmedAt,
          note: row.note,
          hasProof: proof.hasProof,
          proofUrl: proof.proofUrl,
          proofKind: proof.proofKind,
          proofPath: proof.proofPath,
          reviewedBy: row.reviewedBy,
          reviewedAt: row.reviewedAt,
          reviewNote: row.reviewNote,
          orderNumber: order?.orderNumber ?? null,
          clientName: order?.clientName ?? null,
          total: order?.total ?? null,
          orderStatus: order?.status ?? null,
          orderCreatedAt: order?.createdAt ?? null,
          sellerCode: sellerCode || null,
          sellerName: sellerNames.get(sellerCode) || sellerCode || null,
          products: preconfirmListProducts(order?.products),
          conflicts: conflictLists[index] || [],
        };
      }),
    });
  } catch (err) {
    if (schemaFailure(res, err)) return;
    console.error("[preconfirm] list error");
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar pré-confirmações." });
  }
});

router.post("/admin/orders/:id/payment-preconfirm", requireAdminAuth, async (req, res) => {
  const scope = getAdminScope(req);
  const sendAccess = paymentProofSendAccess({
    authenticated: Boolean(scope),
    role: scope?.role || "",
  });
  if (!sendAccess.ok || !scope) {
    const denied = sendAccess.ok
      ? { status: 403 as const, error: "FORBIDDEN", message: "Só a vendedora pode pré-confirmar." }
      : sendAccess;
    res.status(denied.status).json({ error: denied.error, message: denied.message });
    return;
  }

  const orderId = routeId(req.params.id);
  const body = (req.body || {}) as { note?: string; proofUrl?: string };
  const note = String(body.note || "").trim();
  const proofUrl = String(body.proofUrl || "").trim();
  let incomingProofHash: string | null = null;
  if (note.length > NOTE_MAX) {
    res.status(400).json({ error: "INVALID_INPUT", message: "Observação longa demais." });
    return;
  }
  if (proofUrl) {
    const checked = inspectPaymentProof(proofUrl);
    if (!checked.ok) {
      res.status(checked.status).json({ error: checked.error, message: checked.message });
      return;
    }
    incomingProofHash = paymentProofSha256(checked.buffer);
  }

  try {
    const existingOrder = await db
      .select({
        id: ordersTable.id,
        status: ordersTable.status,
      })
      .from(ordersTable)
      .where(eq(ordersTable.id, orderId))
      .limit(1);
    if (!existingOrder[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const pending = await db
      .select({ id: orderPaymentPreconfirmsTable.id })
      .from(orderPaymentPreconfirmsTable)
      .where(and(
        eq(orderPaymentPreconfirmsTable.orderId, orderId),
        eq(orderPaymentPreconfirmsTable.status, "pending_admin"),
      ))
      .limit(1);

    const decision = decidePreconfirm({
      orderStatus: existingOrder[0].status,
      pendingExists: Boolean(pending[0]),
    });
    if (!decision.ok) {
      res.status(409).json({ error: decision.error, message: decision.message });
      return;
    }

    const duplicate = await loadDuplicateDecision({
      orderId,
      actor: "limited_preconfirm",
      incomingProofHash,
    });
    const duplicateStatus = duplicate ? duplicateHttpStatus(duplicate) : null;
    if (duplicate && duplicateStatus) {
      res.status(duplicateStatus).json({
        ok: false,
        error: duplicateErrorCode(duplicate),
        message: duplicate.message,
        conflicts: duplicate.conflicts,
        held: duplicate.outcome === "hold",
      });
      return;
    }

    let proofReference: string | null = null;
    if (proofUrl) {
      const saved = await persistPaymentProof({
        orderId,
        raw: proofUrl,
        secret: process.env.PAYMENT_PROOF_SECRET || "",
        legacySecret: process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY || "",
        store: proofStore(),
      });
      if (!saved.ok) {
        res.status(saved.status).json({ error: saved.error, message: saved.message });
        return;
      }
      proofReference = saved.reference;
    }

    const id = crypto.randomBytes(16).toString("hex");
    const confirmedAt = new Date();
    await db.insert(orderPaymentPreconfirmsTable).values({
      id,
      orderId,
      status: "pending_admin",
      confirmedBy: scope.username,
      confirmedAt,
      note: note || null,
      proofUrl: proofReference,
    });

    const audit = await writeAdminAuditFromRequest(req, {
      actorUsername: scope.username,
      actorRole: "vendedora",
      action: "payment_preconfirm",
      entityType: "order",
      entityId: orderId,
      before: { orderStatus: existingOrder[0].status, preconfirm: null },
      after: {
        orderStatus: existingOrder[0].status,
        preconfirm: { id, status: "pending_admin", note: note || null, hasProof: Boolean(proofReference) },
      },
    });
    if (audit !== "ok") {
      await db.delete(orderPaymentPreconfirmsTable).where(eq(orderPaymentPreconfirmsTable.id, id));
      res.status(503).json({
        error: "AUDIT_FAILED",
        message: "Não foi possível registrar a auditoria. Nada foi pré-confirmado.",
      });
      return;
    }

    if (incomingProofHash) {
      const recorded = await recordPaymentProofHash(orderId, incomingProofHash, "preconfirm");
      if (recorded === "missing") {
        console.warn("[pagamento-duplicado] comprovante gravado sem a tabela de hash; a checagem de imagem repetida ficou de fora", { orderId });
      }
    }

    recordAdminActivity(
      req,
      orderId,
      "payment_preconfirm",
      "Pré-confirmou o pagamento",
      note || (proofReference ? "Comprovante anexado. Aguardando o admin principal" : "Aguardando o admin principal"),
    );
    res.status(201).json({
      ok: true,
      id,
      orderId,
      status: "pending_admin",
      orderStatus: existingOrder[0].status,
      confirmedBy: scope.username,
      confirmedAt,
      hasProof: Boolean(proofReference),
      proofPath: proofReference ? preconfirmProofPath(orderId) : null,
      conflicts: duplicate?.conflicts || [],
      message: duplicate?.outcome === "warn" ? duplicate.message : undefined,
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      res.status(409).json({ error: "ALREADY_PENDING", message: "Já existe uma pré-confirmação aguardando o admin." });
      return;
    }
    if (schemaFailure(res, err)) return;
    console.error("[preconfirm] create error");
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao pré-confirmar." });
  }
});

async function review(req: Request, res: Response, decision: "approve" | "reject") {
  const scope = getAdminScope(req);
  if (!scope?.isPrimary) {
    res.status(403).json({ error: "FORBIDDEN", message: "Apenas o administrador principal pode revisar." });
    return;
  }
  const orderId = routeId(req.params.id);
  const reviewBody = (req.body || {}) as { note?: string; releaseLegitimate?: boolean };
  const reviewNote = String(reviewBody.note || "").trim().slice(0, NOTE_MAX);
  const releaseLegitimate = reviewBody.releaseLegitimate === true;

  try {
    const pending = await db
      .select()
      .from(orderPaymentPreconfirmsTable)
      .where(and(
        eq(orderPaymentPreconfirmsTable.orderId, orderId),
        eq(orderPaymentPreconfirmsTable.status, "pending_admin"),
      ))
      .orderBy(desc(orderPaymentPreconfirmsTable.createdAt))
      .limit(1);
    if (!pending[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Não há pré-confirmação pendente neste pedido." });
      return;
    }

    const orderRows = await db
      .select({
        status: ordersTable.status,
        couponCode: ordersTable.couponCode,
        total: ordersTable.total,
        paidAmount: ordersTable.paidAmount,
        clientName: ordersTable.clientName,
        shippingType: ordersTable.shippingType,
        proofUrl: ordersTable.proofUrl,
      })
      .from(ordersTable)
      .where(eq(ordersTable.id, orderId))
      .limit(1);
    if (!orderRows[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }

    const order = orderRows[0];
    const beforeStatus = order.status;
    let duplicateConflicts: DuplicateConflict[] = [];
    let duplicateMessage = "";
    if (decision === "approve") {
      const duplicate = await loadDuplicateDecision({
        orderId,
        actor: "primary_approve",
        actorIsPrimary: true,
        releaseLegitimate,
      });
      if (duplicate) {
        const blocked = duplicateHttpStatus(duplicate);
        if (blocked) {
          recordAdminActivity(req, orderId, "payment_preconfirm", "Aprovação segurada", duplicate.message);
          res.status(blocked).json({
            ok: false,
            error: duplicateErrorCode(duplicate),
            message: duplicate.message,
            conflicts: duplicate.conflicts,
            held: duplicate.outcome === "hold",
            preconfirmStatus: "pending_admin",
            orderStatus: beforeStatus,
            confirmPayment: false,
          });
          return;
        }
        duplicateConflicts = duplicate.conflicts;
        duplicateMessage = duplicate.message;
      }
    }
    const reviewedAt = new Date();
    const eligible = decision === "approve" && isApprovalEligibleStatus(order.status);
    const obsoleteNote = "Pedido não está pendente de pagamento. Pré-confirmação obsoleta.";
    const nextPreconfirmStatus = decision === "reject" || !eligible ? "rejected" : "approved";

    const claim = await db.transaction(async (tx) => {
      if (decision === "approve") {
        const freshDuplicate = await recheckDuplicateLocked(tx, {
          orderId,
          actor: "primary_approve",
          actorIsPrimary: true,
          releaseLegitimate,
        });
        if (freshDuplicate && (freshDuplicate.outcome === "hold" || freshDuplicate.outcome === "block_same_proof")) {
          return {
            duplicateHeld: freshDuplicate,
            preconfirmRowsAffected: 0,
            orderRowsAffected: 0,
            confirmedDifference: 0,
            paidAmount: null as number | null,
          };
        }
      }
      const preResult = await tx.update(orderPaymentPreconfirmsTable).set({
        status: nextPreconfirmStatus,
        reviewedBy: scope.username,
        reviewedAt,
        reviewNote: reviewNote || (eligible ? null : obsoleteNote),
      }).where(and(
        eq(orderPaymentPreconfirmsTable.id, pending[0].id),
        eq(orderPaymentPreconfirmsTable.status, "pending_admin"),
      ));
      const preconfirmRowsAffected = mysqlAffectedRows(preResult);
      if (preconfirmRowsAffected !== 1 || !eligible) {
        return { preconfirmRowsAffected, orderRowsAffected: 0, confirmedDifference: 0, paidAmount: null as number | null };
      }

      const [locked] = await tx.select({
        status: ordersTable.status,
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
        proofUrl: ordersTable.proofUrl,
      }).from(ordersTable).where(eq(ordersTable.id, orderId)).for("update").limit(1);
      if (!locked || !isApprovalEligibleStatus(locked.status)) {
        await tx.update(orderPaymentPreconfirmsTable).set({
          status: "rejected",
          reviewNote: reviewNote || obsoleteNote,
        }).where(eq(orderPaymentPreconfirmsTable.id, pending[0].id));
        return { preconfirmRowsAffected, orderRowsAffected: 0, confirmedDifference: 0, paidAmount: null as number | null };
      }
      const plan = reconcileManualPaidAmount({
        isPrimary: true,
        order: coverageInputFromOrderRow(locked),
      });
      if (plan.blocked) {
        await tx.update(orderPaymentPreconfirmsTable).set({
          status: "rejected",
          reviewNote: reviewNote || obsoleteNote,
        }).where(eq(orderPaymentPreconfirmsTable.id, pending[0].id));
        return { preconfirmRowsAffected, orderRowsAffected: 0, confirmedDifference: 0, paidAmount: null as number | null };
      }
      const updates: Record<string, unknown> = {
        status: "paid",
        editDifferenceOpen: plan.editDifferenceOpen,
        updatedAt: new Date(),
      };
      if (plan.paidAmount != null && plan.paidAmount > 0) updates.paidAmount = plan.paidAmount.toFixed(2);
      if (releaseLegitimate) {
        const heldAmount = await readOpenHoldAmount(orderId);
        if (heldAmount) updates.paidAmount = heldAmount;
      }
      const copiedProof = orderProofFromPreconfirm(pending[0].proofUrl);
      if (copiedProof && !locked.proofUrl) updates.proofUrl = copiedProof;

      const orderResult = await tx.update(ordersTable).set(updates).where(and(
        eq(ordersTable.id, orderId),
        inArray(ordersTable.status, [...APPROVAL_ELIGIBLE_STATUSES]),
      ));
      const orderRowsAffected = mysqlAffectedRows(orderResult);
      if (orderRowsAffected !== 1) {
        await tx.update(orderPaymentPreconfirmsTable).set({
          status: "rejected",
          reviewNote: reviewNote || obsoleteNote,
        }).where(eq(orderPaymentPreconfirmsTable.id, pending[0].id));
        return { preconfirmRowsAffected, orderRowsAffected, confirmedDifference: 0, paidAmount: null as number | null };
      }
      return {
        preconfirmRowsAffected,
        orderRowsAffected,
        confirmedDifference: plan.confirmedDifference,
        paidAmount: plan.paidAmount,
      };
    });

    if ("duplicateHeld" in claim && claim.duplicateHeld) {
      recordAdminActivity(req, orderId, "payment_preconfirm", "Aprovação segurada", claim.duplicateHeld.message);
      res.status(409).json({
        ok: false,
        error: duplicateErrorCode(claim.duplicateHeld),
        message: claim.duplicateHeld.message,
        conflicts: claim.duplicateHeld.conflicts,
        held: claim.duplicateHeld.outcome === "hold",
        preconfirmStatus: "pending_admin",
        orderStatus: beforeStatus,
        confirmPayment: false,
      });
      return;
    }

    const resolution = resolveApprovalClaim({
      decision,
      orderStatus: beforeStatus,
      preconfirmRowsAffected: claim.preconfirmRowsAffected,
      orderRowsAffected: claim.orderRowsAffected,
    });

    if (resolution.runSideEffects) {
      await runPaidSideEffects(orderId, order);
      if (releaseLegitimate) await releasePaymentHold(orderId, scope.username);
      const detail = manualPaidAuditDetail({
        confirmedDifference: claim.confirmedDifference,
        who: scope.username,
        fromStatus: beforeStatus,
        toStatus: "paid",
      }) || `De ${beforeStatus} para paid`;
      recordAdminActivity(req, orderId, "status", "Aprovou a pré-confirmação e marcou como pago", detail);
    } else if (resolution.reason === "rejected") {
      if (decision === "reject") await forgetPreconfirmProofHash(orderId);
      recordAdminActivity(req, orderId, "payment_preconfirm", "Rejeitou a pré-confirmação", reviewNote || "Sem observação");
    } else if (resolution.reason === "obsolete") {
      recordAdminActivity(req, orderId, "payment_preconfirm", "Encerrou a pré-confirmação sem confirmar", obsoleteNote);
    }

    if (resolution.reason !== "lost_race") {
      await writeAdminAuditFromRequest(req, {
        actorUsername: scope.username,
        actorRole: "admin",
        action: resolution.reason === "confirm"
          ? "payment_preconfirm_approve"
          : resolution.reason === "rejected"
            ? "payment_preconfirm_reject"
            : "payment_preconfirm_obsolete",
        entityType: "order",
        entityId: orderId,
        ip: clientIpFromRequest(req),
        before: { orderStatus: beforeStatus, preconfirmStatus: "pending_admin" },
        after: {
          orderStatus: resolution.orderStatusAfter,
          preconfirmStatus: resolution.preconfirmStatus,
          confirmPayment: resolution.runSideEffects,
          reason: resolution.reason,
          confirmedDifference: claim.confirmedDifference,
          paidAmount: claim.paidAmount,
          reviewedBy: scope.username,
        },
      });
    }

    res.status(resolution.statusCode).json({
      ok: resolution.statusCode === 200,
      error: resolution.statusCode === 409
        ? (resolution.reason === "lost_race" ? "NOT_PENDING" : "NOT_ELIGIBLE")
        : undefined,
      orderId,
      message: resolution.runSideEffects && duplicateMessage
        ? `Pagamento confirmado. ${duplicateMessage}`
        : resolution.message,
      conflicts: duplicateConflicts,
      preconfirmStatus: resolution.preconfirmStatus,
      orderStatus: resolution.orderStatusAfter,
      confirmPayment: resolution.runSideEffects,
      reason: resolution.reason,
    });
  } catch (err) {
    if (schemaFailure(res, err)) return;
    console.error("[preconfirm] review error");
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao revisar a pré-confirmação." });
  }
}

router.get("/admin/orders/:id/payment-preconfirm/proof", requireAdminAuth, async (req, res) => {
  const scope = getAdminScope(req);
  const access = paymentProofViewAccess({
    authenticated: Boolean(scope),
  });
  if (!access.ok) {
    res.status(access.status).json({ error: access.error, message: access.message });
    return;
  }
  const orderId = routeId(req.params.id);
  try {
    const rows = await db
      .select({
        status: orderPaymentPreconfirmsTable.status,
        proofUrl: orderPaymentPreconfirmsTable.proofUrl,
      })
      .from(orderPaymentPreconfirmsTable)
      .where(eq(orderPaymentPreconfirmsTable.orderId, orderId))
      .orderBy(desc(orderPaymentPreconfirmsTable.createdAt))
      .limit(20);
    const pending = rows.find((row) => row.status === "pending_admin" && row.proofUrl);
    const stored = pending?.proofUrl || rows.find((row) => row.proofUrl)?.proofUrl || "";
    if (!stored) {
      res.status(404).json({ error: "NOT_FOUND", message: "Este pedido não tem comprovante." });
      return;
    }
    const opened = await openPaymentProof({
      reference: stored,
      secret: paymentProofReadSecrets(process.env),
      store: proofStore(),
    });
    if (!opened.ok) {
      res.status(opened.status).json({ error: opened.error, message: opened.message });
      return;
    }
    const headers = proofResponseHeaders(opened.mime, opened.filename);
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    res.setHeader("Content-Length", String(opened.body.length));
    res.status(200).end(opened.body);
  } catch (err) {
    if (schemaFailure(res, err)) return;
    console.error("[preconfirm] proof read error");
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao abrir o comprovante." });
  }
});

router.get("/admin/orders/payment-holds", requirePrimaryAdmin, async (_req, res) => {
  try {
    const items = await listOpenPaymentHolds();
    res.json({ items });
  } catch {
    console.error("[pagamento-duplicado] lista de PIX segurado");
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar PIX segurado." });
  }
});

/**
 * Fecha o aviso de comprovante de pedido da Ka (grupo interno). Só a
 * pendência "ka:<id>" muda; nada é marcado como pago aqui nem na Ka.
 */
router.post("/admin/orders/payment-holds/ka/dismiss", requirePrimaryAdmin, async (req, res) => {
  const orderRef = String((req.body as { orderRef?: unknown } | undefined)?.orderRef ?? "").trim();
  if (!orderRef.startsWith("ka:")) {
    res.status(400).json({ error: "INVALID_ORDER_REF", message: "Pendência da Ka inválida." });
    return;
  }
  try {
    const scope = getAdminScope(req);
    const closed = await dismissKaProofHold(orderRef, scope?.username || "admin");
    if (closed === 0) {
      res.status(404).json({ error: "NOT_FOUND", message: "Aviso não encontrado ou já fechado." });
      return;
    }
    res.json({ ok: true, closed });
  } catch {
    console.error("[pagamento-duplicado] dispensar aviso da Ka");
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao fechar o aviso." });
  }
});

router.post("/admin/orders/:id/payment-preconfirm/approve", requirePrimaryAdmin, async (req, res) => {
  await review(req, res, "approve");
});

router.post("/admin/orders/:id/payment-preconfirm/reject", requirePrimaryAdmin, async (req, res) => {
  await review(req, res, "reject");
});

export default router;
