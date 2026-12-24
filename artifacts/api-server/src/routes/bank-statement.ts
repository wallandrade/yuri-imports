import { Router, type IRouter } from "express";
import { and, desc, eq, gte, inArray, isNotNull, lte, ne, or } from "drizzle-orm";
import { db, ordersTable } from "@workspace/db";
import { getAdminScope, requireAdminAuth } from "./admin-auth";
import { parseOfxStatement } from "../lib/ofx-bank-statement";
import { reconcileBankStatement } from "../lib/bank-statement-reconcile";
import {
  GROUP_DEPOSIT_UNDONE_STATUS,
  isGroupStatementFitid,
  isManualInterDepositOrder,
  splitCreditsAlreadyApplied,
} from "../lib/group-statement-deposits";
import { loadAppliedDeposits } from "../lib/group-statement-deposits-store";

const router: IRouter = Router();

function moneyToCents(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

function toIsoDateStart(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000Z`);
}

function addDaysYmd(ymd: string, days: number): string {
  const d = toIsoDateStart(ymd);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Candidato a depósito manual Inter (não PIX gateway CNPay/DentPeg). Regra em lib/group-statement-deposits. */
export { isManualInterDepositOrder };

// --------------------------------------------------------------------------
// GET /api/admin/bank-deposits — histórico persistente (confirmed_100 e opcionalmente ok)
// query: status?=confirmed_100|ok|all  limit?
// --------------------------------------------------------------------------
router.get("/admin/bank-deposits", requireAdminAuth, async (req, res) => {
  try {
    const adminScope = getAdminScope(req);
    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }

    const statusFilter = String(req.query.status || "confirmed_100").trim().toLowerCase();
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, limitRaw)) : 200;

    const conditions = [
      isNotNull(ordersTable.bankDepositFitid),
      or(
        eq(ordersTable.bankDepositMatchStatus, "confirmed_100"),
        eq(ordersTable.bankDepositMatchStatus, "ok"),
      )!,
    ];

    if (statusFilter === "confirmed_100") {
      conditions.length = 0;
      conditions.push(
        isNotNull(ordersTable.bankDepositFitid),
        eq(ordersTable.bankDepositMatchStatus, "confirmed_100"),
      );
    } else if (statusFilter === "ok") {
      conditions.length = 0;
      conditions.push(
        isNotNull(ordersTable.bankDepositFitid),
        eq(ordersTable.bankDepositMatchStatus, "ok"),
      );
    }

    if (!adminScope.hasGlobalAccess) {
      if (!adminScope.sellerCode) {
        res.status(403).json({ error: "FORBIDDEN", message: "Usuário sem seller vinculado." });
        return;
      }
      conditions.push(eq(ordersTable.sellerCode, adminScope.sellerCode));
    }

    const rows = await db
      .select({
        id: ordersTable.id,
        orderNumber: ordersTable.orderNumber,
        clientName: ordersTable.clientName,
        clientPhone: ordersTable.clientPhone,
        total: ordersTable.total,
        status: ordersTable.status,
        paymentMethod: ordersTable.paymentMethod,
        sellerCode: ordersTable.sellerCode,
        createdAt: ordersTable.createdAt,
        bankDepositMatchStatus: ordersTable.bankDepositMatchStatus,
        bankDepositFitid: ordersTable.bankDepositFitid,
        bankDepositAmount: ordersTable.bankDepositAmount,
        bankDepositPayerName: ordersTable.bankDepositPayerName,
        bankDepositPostedAt: ordersTable.bankDepositPostedAt,
        bankDepositMatchedAt: ordersTable.bankDepositMatchedAt,
      })
      .from(ordersTable)
      .where(and(...conditions))
      .orderBy(desc(ordersTable.bankDepositMatchedAt), desc(ordersTable.createdAt))
      .limit(limit);

    res.json({
      ok: true,
      deposits: rows.map((r) => ({
        orderId: r.id,
        orderNumber: r.orderNumber ?? null,
        clientName: r.clientName,
        clientPhone: r.clientPhone,
        orderTotal: Number(r.total),
        orderStatus: r.status,
        paymentMethod: r.paymentMethod || "pix",
        sellerCode: r.sellerCode,
        orderCreatedAt: r.createdAt?.toISOString?.() ?? null,
        matchStatus: r.bankDepositMatchStatus,
        fitid: r.bankDepositFitid,
        amount: r.bankDepositAmount != null ? Number(r.bankDepositAmount) : null,
        payerName: r.bankDepositPayerName,
        postedAt: r.bankDepositPostedAt,
        matchedAt: r.bankDepositMatchedAt?.toISOString?.() ?? null,
      })),
      total: rows.length,
    });
  } catch (err) {
    console.error("[bank-statement] list deposits error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar depósitos." });
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/bank-statement/analyze
// body: { ofxText, dateWindowDays? }
// --------------------------------------------------------------------------
router.post("/admin/bank-statement/analyze", requireAdminAuth, async (req, res) => {
  try {
    const adminScope = getAdminScope(req);
    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }

    const ofxText = String(req.body?.ofxText || "");
    if (ofxText.length < 50) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Cole ou envie o conteúdo do arquivo OFX." });
      return;
    }
    if (ofxText.length > 12_000_000) {
      res.status(400).json({ error: "TOO_LARGE", message: "Arquivo OFX muito grande." });
      return;
    }

    const dateWindowDays = Number(req.body?.dateWindowDays);
    let parsed;
    try {
      parsed = parseOfxStatement(ofxText);
    } catch (err) {
      res.status(400).json({
        error: "OFX_PARSE_ERROR",
        message: err instanceof Error ? err.message : "Falha ao ler o OFX.",
      });
      return;
    }

    if (!parsed.credits.length) {
      res.status(400).json({
        error: "NO_CREDITS",
        message: "Nenhum crédito (PIX recebido) encontrado no extrato.",
        meta: parsed.meta,
      });
      return;
    }

    const window = Number.isFinite(dateWindowDays) ? dateWindowDays : 5;
    const startYmd = parsed.meta.dateStart || parsed.credits[0]!.postedAt;
    const endYmd = parsed.meta.dateEnd || parsed.credits[parsed.credits.length - 1]!.postedAt;
    // Pedidos um pouco antes do extrato (compra D-1) e até fim + janela
    const rangeStart = toIsoDateStart(addDaysYmd(startYmd, -2));
    const rangeEnd = toIsoDateStart(addDaysYmd(endYmd, Math.max(1, window) + 1));
    rangeEnd.setUTCHours(23, 59, 59, 999);

    const conditions = [
      gte(ordersTable.createdAt, rangeStart),
      lte(ordersTable.createdAt, rangeEnd),
      ne(ordersTable.status, "cancelled"),
    ];
    if (!adminScope.hasGlobalAccess) {
      if (!adminScope.sellerCode) {
        res.status(403).json({ error: "FORBIDDEN", message: "Usuário sem seller vinculado." });
        return;
      }
      conditions.push(eq(ordersTable.sellerCode, adminScope.sellerCode));
    }

    const rows = await db
      .select({
        id: ordersTable.id,
        orderNumber: ordersTable.orderNumber,
        clientName: ordersTable.clientName,
        clientDocument: ordersTable.clientDocument,
        total: ordersTable.total,
        createdAt: ordersTable.createdAt,
        status: ordersTable.status,
        paymentMethod: ordersTable.paymentMethod,
        transactionId: ordersTable.transactionId,
        bankDepositMatchStatus: ordersTable.bankDepositMatchStatus,
        bankDepositFitid: ordersTable.bankDepositFitid,
      })
      .from(ordersTable)
      .where(and(...conditions));

    // Só depósito manual Inter (exclui PIX gateway com transactionId)
    const manualRows = rows.filter((r) =>
      isManualInterDepositOrder({
        paymentMethod: r.paymentMethod,
        transactionId: r.transactionId,
      }),
    );

    // Depósitos já gravados (pelo OFX ou pelo extrato CSV do grupo). O mesmo
    // Pix já gravado pelo grupo (outro FITID) conta como usado aqui.
    const applied = await loadAppliedDeposits();
    const { fresh: creditsFresh, usedFitids, linkedByFitid: linkedDeposits } = splitCreditsAlreadyApplied(
      parsed.credits,
      applied,
      "ofx",
    );
    const linkedByFitid = new Map<
      string,
      { orderId: string; orderNumber: number | null; createdAt: string | null }
    >();
    for (const [fitid, deposit] of linkedDeposits) {
      linkedByFitid.set(fitid, {
        orderId: deposit.orderId,
        orderNumber: deposit.orderNumber,
        createdAt: deposit.createdAt,
      });
    }
    const skippedDuplicateCredits = parsed.credits.length - creditsFresh.length;

    const report = reconcileBankStatement({
      credits: creditsFresh,
      orders: manualRows.map((r) => ({
        id: r.id,
        orderNumber: r.orderNumber ?? null,
        clientName: r.clientName,
        clientDocument: r.clientDocument,
        totalCents: moneyToCents(r.total),
        createdAt: r.createdAt?.toISOString?.() ?? new Date().toISOString(),
        status: r.status,
        bankDepositMatchStatus: r.bankDepositMatchStatus,
        bankDepositFitid: r.bankDepositFitid,
      })),
      dateWindowDays: window,
      usedFitids,
    });

    const linkableOrders = manualRows.map((r) => ({
      orderId: r.id,
      orderNumber: r.orderNumber ?? null,
      clientName: r.clientName,
      total: Number(r.total),
      createdAt: r.createdAt?.toISOString?.() ?? null,
      status: r.status,
      bankDepositMatchStatus: r.bankDepositMatchStatus,
      bankDepositFitid: r.bankDepositFitid,
    }));

    res.json({
      ok: true,
      meta: parsed.meta,
      debitCount: parsed.debitCount,
      skippedDuplicateCredits,
      ordersInRange: rows.length,
      ordersManualOnly: manualRows.length,
      creditsTotal: parsed.credits.length,
      creditsNew: creditsFresh.length,
      /** Todos os créditos do OFX (novos + já usados) p/ busca manual por nome. */
      credits: parsed.credits.map((c) => {
        const linked = linkedByFitid.get(c.fitid) || null;
        return {
          fitid: c.fitid,
          amount: c.amount,
          postedAt: c.postedAt,
          name: c.name,
          memo: c.memo,
          alreadyUsed: Boolean(linked),
          linkedOrderId: linked?.orderId ?? null,
          linkedOrderNumber: linked?.orderNumber ?? null,
          linkedOrderCreatedAt: linked?.createdAt ?? null,
        };
      }),
      /** Pedidos manuais no período (p/ vincular busca → pedido). */
      linkableOrders,
      report,
    });
  } catch (err) {
    console.error("[bank-statement] analyze error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao analisar extrato." });
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/bank-statement/clear
// body: { orderId }
// Zera vínculo de depósito no pedido (desfazer apply). Não altera status pago.
// --------------------------------------------------------------------------
router.post("/admin/bank-statement/clear", requireAdminAuth, async (req, res) => {
  try {
    const adminScope = getAdminScope(req);
    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }

    const orderId = String(req.body?.orderId || "").trim();
    if (!orderId) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Informe orderId." });
      return;
    }

    const rows = await db.select().from(ordersTable).where(eq(ordersTable.id, orderId)).limit(1);
    const order = rows[0];
    if (!order) {
      res.status(404).json({ error: "NOT_FOUND", message: "Pedido não encontrado." });
      return;
    }
    if (!adminScope.hasGlobalAccess && order.sellerCode !== adminScope.sellerCode) {
      res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão neste pedido." });
      return;
    }

    const hadMatch =
      order.bankDepositMatchStatus === "ok" ||
      order.bankDepositMatchStatus === "confirmed_100" ||
      Boolean(order.bankDepositFitid);

    // Depósito vindo do extrato do grupo: guarda o FITID com status
    // "group_undone" pra o grupo não vincular esse pedido de novo sozinho.
    // O FITID não conta como usado (só ok/confirmed_100 contam).
    const fromGroup = isGroupStatementFitid(order.bankDepositFitid);
    await db
      .update(ordersTable)
      .set({
        bankDepositMatchStatus: fromGroup ? GROUP_DEPOSIT_UNDONE_STATUS : null,
        bankDepositFitid: fromGroup ? order.bankDepositFitid : null,
        bankDepositAmount: null,
        bankDepositPayerName: null,
        bankDepositPostedAt: null,
        bankDepositMatchedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(ordersTable.id, orderId));

    res.json({
      ok: true,
      orderId,
      cleared: hadMatch,
      previousFitid: order.bankDepositFitid ?? null,
      previousMatchStatus: order.bankDepositMatchStatus ?? null,
    });
  } catch (err) {
    console.error("[bank-statement] clear error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao desfazer depósito." });
  }
});

// --------------------------------------------------------------------------
// POST /api/admin/bank-statement/apply
// body: {
//   matches?: [{ orderId, creditFitid, creditAmount, creditPostedAt, creditName?, nameScore?, matchStatus? }],
//   notFoundOrderIds?: string[],
//   onlyConfirmed100?: boolean  // se true, só aplica matches com nameScore >= 1 (ou matchStatus confirmed_100)
// }
// --------------------------------------------------------------------------
router.post("/admin/bank-statement/apply", requireAdminAuth, async (req, res) => {
  try {
    const adminScope = getAdminScope(req);
    if (!adminScope) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Sessão inválida." });
      return;
    }

    const onlyConfirmed100 = Boolean(req.body?.onlyConfirmed100);
    const matchesRaw = Array.isArray(req.body?.matches) ? req.body.matches : [];
    const notFoundOrderIds: string[] = Array.isArray(req.body?.notFoundOrderIds)
      ? req.body.notFoundOrderIds.map((id: unknown) => String(id || "").trim()).filter((id: string) => id.length > 0)
      : [];

    const matches = onlyConfirmed100
      ? matchesRaw.filter((raw: { nameScore?: unknown; matchStatus?: unknown }) => {
          const status = String(raw?.matchStatus || "").trim();
          if (status === "confirmed_100") return true;
          const score = Number(raw?.nameScore);
          return Number.isFinite(score) && score >= 0.999;
        })
      : matchesRaw;

    if (!matches.length && !notFoundOrderIds.length) {
      res.status(400).json({
        error: "INVALID_INPUT",
        message: onlyConfirmed100
          ? "Nenhum match com score 100% para aplicar."
          : "Envie matches e/ou notFoundOrderIds.",
      });
      return;
    }

    let appliedOk = 0;
    let appliedConfirmed100 = 0;
    let appliedNotFound = 0;
    const errors: Array<{ orderId?: string; message: string }> = [];

    for (const raw of matches) {
      const orderId = String(raw?.orderId || "").trim();
      const creditFitid = String(raw?.creditFitid || "").trim();
      const creditAmount = Number(raw?.creditAmount);
      const creditPostedAt = String(raw?.creditPostedAt || "").trim().slice(0, 10);
      const creditName = raw?.creditName != null ? String(raw.creditName).trim().slice(0, 255) : null;
      const nameScore = Number(raw?.nameScore);
      const requestedStatus = String(raw?.matchStatus || "").trim();
      const isConfirmed100 =
        requestedStatus === "confirmed_100" ||
        (Number.isFinite(nameScore) && nameScore >= 0.999) ||
        onlyConfirmed100;
      const matchStatus = isConfirmed100 ? "confirmed_100" : "ok";

      if (!orderId || !creditFitid || !Number.isFinite(creditAmount)) {
        errors.push({ orderId, message: "Match incompleto." });
        continue;
      }

      const rows = await db.select().from(ordersTable).where(eq(ordersTable.id, orderId)).limit(1);
      const order = rows[0];
      if (!order) {
        errors.push({ orderId, message: "Pedido não encontrado." });
        continue;
      }
      if (!adminScope.hasGlobalAccess && order.sellerCode !== adminScope.sellerCode) {
        errors.push({ orderId, message: "Sem permissão neste pedido." });
        continue;
      }

      const dup = await db
        .select({ id: ordersTable.id })
        .from(ordersTable)
        .where(
          and(
            eq(ordersTable.bankDepositFitid, creditFitid),
            or(
              eq(ordersTable.bankDepositMatchStatus, "ok"),
              eq(ordersTable.bankDepositMatchStatus, "confirmed_100"),
            ),
            ne(ordersTable.id, orderId),
          ),
        )
        .limit(1);
      if (dup[0]) {
        errors.push({ orderId, message: `FITID já usado no pedido ${dup[0].id}.` });
        continue;
      }

      if (moneyToCents(order.total) !== moneyToCents(creditAmount)) {
        errors.push({ orderId, message: "Valor do crédito ≠ total do pedido." });
        continue;
      }

      await db
        .update(ordersTable)
        .set({
          bankDepositMatchStatus: matchStatus,
          bankDepositFitid: creditFitid,
          bankDepositAmount: String(Math.round(creditAmount * 100) / 100),
          bankDepositPayerName: creditName,
          bankDepositPostedAt: creditPostedAt || null,
          bankDepositMatchedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(ordersTable.id, orderId));

      if (matchStatus === "confirmed_100") appliedConfirmed100 += 1;
      else appliedOk += 1;
    }

    if (notFoundOrderIds.length) {
      const uniqueIds = [...new Set(notFoundOrderIds.map((id) => String(id)))];
      const rows = await db.select().from(ordersTable).where(inArray(ordersTable.id, uniqueIds));
      for (const order of rows) {
        if (!adminScope.hasGlobalAccess && order.sellerCode !== adminScope.sellerCode) {
          errors.push({ orderId: order.id, message: "Sem permissão neste pedido." });
          continue;
        }
        if (order.bankDepositMatchStatus === "ok" || order.bankDepositMatchStatus === "confirmed_100") {
          continue;
        }
        await db
          .update(ordersTable)
          .set({
            bankDepositMatchStatus: "not_found",
            bankDepositMatchedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(ordersTable.id, order.id));
        appliedNotFound += 1;
      }
    }

    res.json({
      ok: true,
      appliedOk,
      appliedConfirmed100,
      appliedNotFound,
      errors,
    });
  } catch (err) {
    console.error("[bank-statement] apply error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao aplicar conciliação." });
  }
});

export default router;
