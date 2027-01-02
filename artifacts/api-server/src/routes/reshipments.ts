import { Router, type IRouter } from "express";
import crypto from "crypto";
import { and, desc, eq } from "drizzle-orm";
import {
  db,
  inventoryBalancesTable,
  inventoryMinasBalancesTable,
  inventoryMotoboyBalancesTable,
  inventorySantaCatarinaBalancesTable,
  manualReshipmentsTable,
  manualReturnItemsTable,
  ordersTable,
  reshipmentsTable,
} from "@workspace/db";
import { getAdminScope, requireAdminAuth, requirePrimaryAdmin } from "./admin-auth";
import { forbidSellerStaff } from "../lib/seller-staff-access";
import { resolveManualInventoryExit } from "../lib/inventory-resolve";
import { normalizeProductId } from "../lib/inventory-catalog";
import {
  createManualReshipment,
  ensureReshipmentReservation,
  ensureReshipmentSendReversal,
  maybeDebitInventoryOnReshipmentSend,
  getInventoryOverview,
  getMotoboyInventoryOverview,
  getMinasInventoryOverview,
  getSantaCatarinaInventoryOverview,
  listReshipments,
  registerInventoryEntry,
  registerMotoboyInventoryEntry,
  registerMinasInventoryEntry,
  registerSantaCatarinaInventoryEntry,
  releasePendingReshipments,
  setManualReshipmentStatus,
  setReshipmentStatus,
} from "../lib/reshipments";
import { broadcastNotification } from "./notifications";
import { repairCompletedPurchaseExpenses } from "../lib/supplier-purchases";
import { readInventoryOverviewDates } from "../lib/inventory-date-range";
import { getR2ProductImageByPublicUrl } from "../lib/r2";
import {
  attachInventoryUndoFlags,
  InventoryUndoError,
  undoInventoryMovement,
} from "../lib/inventory-movement-undo";
import { parseInventoryPool } from "../lib/order-inventory-debit";

const router: IRouter = Router();

function readDebitedProducts(value: unknown): Array<{ productId: string; productName: string; quantity: number }> {
  if (!value || typeof value !== "object" || !("debitedProducts" in value)) return [];
  const list = (value as { debitedProducts?: unknown }).debitedProducts;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as { productId?: unknown; productName?: unknown; quantity?: unknown };
    const productId = String(row.productId || "");
    const productName = String(row.productName || "");
    const quantity = Number(row.quantity);
    if (!productId || !Number.isFinite(quantity)) return [];
    return [{ productId, productName, quantity }];
  });
}

function parseReshipmentProducts(raw: unknown): Array<{ id: string; name: string; quantity: number }> {
  const parsed = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? (() => {
          try {
            const json = JSON.parse(raw);
            return Array.isArray(json) ? json : [];
          } catch {
            return [];
          }
        })()
      : [];

  return parsed
    .map((item) => ({
      id: String((item as { id?: unknown })?.id || "").trim(),
      name: String((item as { name?: unknown })?.name || "Produto").trim() || "Produto",
      quantity: Number((item as { quantity?: unknown })?.quantity || 0),
    }))
    .filter((item) => item.id && item.quantity > 0);
}

function normalizeSellerCode(value: unknown): string | null {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized || null;
}

function getReshipmentScope(req: Parameters<typeof router.get>[1] extends (req: infer R, _res: infer _S) => unknown ? R : never, res: Parameters<typeof router.get>[1] extends (_req: infer _R, res: infer S) => unknown ? S : never) {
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

async function isOrderInScope(orderId: string, scope: { hasGlobalAccess: boolean; sellerCode: string | null }): Promise<boolean> {
  if (scope.hasGlobalAccess) return true;
  const rows = await db
    .select({ id: ordersTable.id })
    .from(ordersTable)
    .where(and(eq(ordersTable.id, orderId), eq(ordersTable.sellerCode, scope.sellerCode!)))
    .limit(1);
  return !!rows[0];
}

router.get("/admin/inventory/overview", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    await repairCompletedPurchaseExpenses();
    const overviewDates = readInventoryOverviewDates(req.query as Record<string, unknown>);
    const [inventory, manualReturnItems] = await Promise.all([
      getInventoryOverview(overviewDates),
      db
        .select()
        .from(manualReturnItemsTable)
        .where(eq(manualReturnItemsTable.status, "pending"))
        .orderBy(desc(manualReturnItemsTable.createdAt)),
    ]);

    const pendingReshipments = manualReturnItems.map((item) => ({
      id: item.id,
      source: "manual_return",
      orderId: null,
      supportTicketId: null,
      status: "manual_return_pending",
      clientName: item.clientName,
      clientPhone: null,
      clientDocument: null,
      products: [{ id: item.productId, name: item.productName, quantity: Number(item.quantity) || 1 }],
      resolvedReason: item.returningOrder || null,
      notes: item.returningOrder || null,
      authorizedAt: item.createdAt?.toISOString() || null,
      sentAt: null,
      createdAt: item.createdAt?.toISOString() || null,
    }));

    res.json({
      balances: inventory.balances,
      movements: await attachInventoryUndoFlags("loja", inventory.movements),
      pendingReshipments,
    });
  } catch (err) {
    console.error("Inventory overview error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao carregar estoque." });
  }
});

/**
 * Foto de produto para montar a imagem do estoque no navegador.
 * A foto fica no R2 e o navegador não consegue desenhar foto de outro domínio na imagem;
 * aqui ela passa pelo mesmo domínio do painel. Só fotos da pasta products/ do R2.
 */
router.get("/admin/inventory/product-image", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    const raw = Array.isArray(req.query.url) ? req.query.url[0] : req.query.url;
    const image = await getR2ProductImageByPublicUrl(raw);
    if (!image) {
      res.status(404).json({ error: "NOT_FOUND", message: "Foto não encontrada." });
      return;
    }
    res.setHeader("Content-Type", image.contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("Content-Disposition", "inline");
    res.send(image.buffer);
  } catch (err) {
    console.error("Inventory product image error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao carregar foto." });
  }
});

router.post("/admin/manual-return-items", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    const clientName = String(req.body?.clientName ?? "").trim();
    const returningOrder = String(req.body?.returningOrder ?? "").trim();
    const productId = String(req.body?.productId ?? "").trim();
    const productName = String(req.body?.productName ?? "").trim();
    const quantity = Number(req.body?.quantity || 0);

    if (!clientName || !productId || !productName || !Number.isFinite(quantity) || quantity <= 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Preencha cliente, produto e quantidade válida." });
      return;
    }

    const id = crypto.randomBytes(8).toString("hex");
    await db.insert(manualReturnItemsTable).values({
      id,
      status: "pending",
      clientName,
      returningOrder: returningOrder || null,
      productId,
      productName,
      quantity,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    res.status(201).json({ ok: true, id });
  } catch (err) {
    console.error("Create manual return item error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao criar item de retorno manual." });
  }
});

router.patch("/admin/manual-return-items/:id/status", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    const id = String(req.params.id ?? "").trim();
    const status = String(req.body?.status ?? "").trim().toLowerCase();

    if (!id || !["pending", "done"].includes(status)) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Status inválido para retorno manual." });
      return;
    }

    const existing = await db
      .select({ id: manualReturnItemsTable.id })
      .from(manualReturnItemsTable)
      .where(eq(manualReturnItemsTable.id, id))
      .limit(1);

    if (!existing[0]) {
      res.status(404).json({ error: "NOT_FOUND", message: "Item de retorno manual não encontrado." });
      return;
    }

    await db
      .update(manualReturnItemsTable)
      .set({ status, updatedAt: new Date() })
      .where(eq(manualReturnItemsTable.id, id));

    res.json({ ok: true, id, status });
  } catch (err) {
    console.error("Update manual return item status error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao atualizar retorno manual." });
  }
});

router.post("/admin/inventory/entries", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    let productId = String(req.body?.productId ?? "").trim();
    const quantity = Number(req.body?.quantity || 0);
    const movementType = String(req.body?.movementType ?? "entry").trim().toLowerCase();
    const entrySource = String(req.body?.entrySource ?? "purchase").trim().toLowerCase();
    const clientName = String(req.body?.clientName ?? "").trim();
    const clientPhone = String(req.body?.clientPhone ?? "").trim();
    const trackingCode = String(req.body?.trackingCode ?? "").trim();
    const reason = String(req.body?.reason ?? "").trim();
    const estornoMatch = reason.match(/^estorno de baixa do reenvio\s+([a-zA-Z0-9_\-]+)/i);
    const estornoReferenceId = estornoMatch?.[1] ? String(estornoMatch[1]).trim() : null;
    const isEstornoEntry = movementType === "entry" && Boolean(estornoReferenceId);

    if (!productId || !Number.isFinite(quantity) || quantity <= 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Produto e quantidade devem ser válidos." });
      return;
    }

    if (movementType !== "entry" && movementType !== "exit") {
      res.status(400).json({ error: "INVALID_INPUT", message: "Tipo de movimentação inválido." });
      return;
    }

    if (movementType === "entry" && entrySource !== "purchase" && entrySource !== "customer_return") {
      res.status(400).json({ error: "INVALID_INPUT", message: "Origem da entrada inválida." });
      return;
    }

    if (movementType === "entry" && estornoReferenceId) {
      const [supportReshipment, manualReshipment] = await Promise.all([
        db
          .select({ productsSnapshot: reshipmentsTable.productsSnapshot })
          .from(reshipmentsTable)
          .where(eq(reshipmentsTable.id, estornoReferenceId))
          .limit(1),
        db
          .select({ productsSnapshot: manualReshipmentsTable.productsSnapshot })
          .from(manualReshipmentsTable)
          .where(eq(manualReshipmentsTable.id, estornoReferenceId))
          .limit(1),
      ]);

      const productsSnapshot = supportReshipment[0]?.productsSnapshot ?? manualReshipment[0]?.productsSnapshot;
      if (!productsSnapshot) {
        res.status(400).json({
          error: "INVALID_RESHIPMENT_REFERENCE",
          message: `Reenvio ${estornoReferenceId} não encontrado para estorno.`,
        });
        return;
      }

      const reshipmentProducts = parseReshipmentProducts(productsSnapshot);
      const allowedProductIds = new Set(reshipmentProducts.map((item) => item.id));
      if (!allowedProductIds.has(productId)) {
        const expectedProducts = reshipmentProducts.map((item) => item.name).join(", ");
        res.status(400).json({
          error: "INVALID_RESHIPMENT_PRODUCT",
          message: `Produto informado não pertence ao reenvio ${estornoReferenceId}. Produtos esperados: ${expectedProducts}.`,
        });
        return;
      }
    }

    const signedQuantity = movementType === "exit" ? -quantity : quantity;

    if (signedQuantity < 0) {
      const balancesRows = await db
        .select({ productId: inventoryBalancesTable.productId, quantity: inventoryBalancesTable.quantity })
        .from(inventoryBalancesTable);
      const picked = await resolveManualInventoryExit(productId, quantity, balancesRows);
      if (picked.available < quantity) {
        res.status(400).json({ error: "INSUFFICIENT_STOCK", message: `Saldo insuficiente. Disponível: ${picked.available}.` });
        return;
      }
      productId = picked.productId;
    }

    const resolvedReason = reason || (() => {
      if (movementType === "exit") return "Saida manual de estoque";
      if (entrySource === "customer_return") {
        const byClient = clientName ? ` · Cliente: ${clientName}` : "";
        const withPhone = clientPhone ? ` · Telefone: ${clientPhone}` : "";
        const withTracking = trackingCode ? ` · Rastreio: ${trackingCode}` : "";
        return `Entrada de produto retornado${byClient}${withPhone}${withTracking}`;
      }
      return "Entrada por compra de estoque";
    })();

    await registerInventoryEntry({
      productId,
      quantity: signedQuantity,
      reason: resolvedReason,
      referenceId: movementType === "entry" && estornoReferenceId ? estornoReferenceId : undefined,
      entrySource: movementType === "entry" ? (entrySource === "customer_return" ? "customer_return" : "purchase") : undefined,
      clientName: movementType === "entry" && entrySource === "customer_return" ? clientName || null : null,
      clientPhone: movementType === "entry" && entrySource === "customer_return" ? clientPhone || null : null,
      trackingCode: movementType === "entry" && entrySource === "customer_return" ? trackingCode || null : null,
      affectBalance: !isEstornoEntry,
    });

    const releasedCount = movementType === "entry" && !isEstornoEntry ? await releasePendingReshipments() : 0;

    if (releasedCount > 0) {
      broadcastNotification({ type: "reshipment_stock_released", data: { releasedCount } });
    }

    res.status(201).json({ ok: true, releasedCount, balanceChanged: !isEstornoEntry });
  } catch (err) {
    console.error("Inventory entry error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao registrar entrada de estoque." });
  }
});

router.get("/admin/inventory/motoboy/overview", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    await repairCompletedPurchaseExpenses();
    const inventory = await getMotoboyInventoryOverview(
      readInventoryOverviewDates(req.query as Record<string, unknown>),
    );
    res.json({
      balances: inventory.balances,
      movements: await attachInventoryUndoFlags("motoboy", inventory.movements),
    });
  } catch (err) {
    console.error("Motoboy inventory overview error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao carregar estoque Motoboy." });
  }
});

router.post("/admin/inventory/motoboy/entries", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    let productId = String(req.body?.productId ?? "").trim();
    const quantity = Number(req.body?.quantity || 0);
    const movementType = String(req.body?.movementType ?? "entry").trim().toLowerCase();
    const reason = String(req.body?.reason ?? "").trim();

    if (!productId || !Number.isFinite(quantity) || quantity <= 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Produto e quantidade devem ser válidos." });
      return;
    }

    if (movementType !== "entry" && movementType !== "exit") {
      res.status(400).json({ error: "INVALID_INPUT", message: "Tipo de movimentação inválido." });
      return;
    }

    const signedQuantity = movementType === "exit" ? -quantity : quantity;

    if (signedQuantity < 0) {
      const balancesRows = await db
        .select({ productId: inventoryMotoboyBalancesTable.productId, quantity: inventoryMotoboyBalancesTable.quantity })
        .from(inventoryMotoboyBalancesTable);
      const picked = await resolveManualInventoryExit(productId, quantity, balancesRows);
      if (picked.available < quantity) {
        res.status(400).json({
          error: "INSUFFICIENT_STOCK",
          message: `Saldo Motoboy insuficiente. Disponível: ${picked.available}.`,
        });
        return;
      }
      productId = picked.productId;
    }

    const resolvedReason = reason
      || (movementType === "exit" ? "Saida manual estoque Motoboy" : "Entrada manual estoque Motoboy");

    await registerMotoboyInventoryEntry({
      productId,
      quantity: signedQuantity,
      reason: resolvedReason,
      entrySource: movementType === "entry" ? "purchase" : undefined,
    });

    res.status(201).json({ ok: true });
  } catch (err) {
    console.error("Motoboy inventory entry error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao registrar movimento estoque Motoboy." });
  }
});

router.get("/admin/inventory/minas/overview", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    await repairCompletedPurchaseExpenses();
    const inventory = await getMinasInventoryOverview(
      readInventoryOverviewDates(req.query as Record<string, unknown>),
    );
    res.json({
      balances: inventory.balances,
      movements: await attachInventoryUndoFlags("minas", inventory.movements),
    });
  } catch (err) {
    console.error("Minas inventory overview error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao carregar estoque Minas." });
  }
});

router.post("/admin/inventory/minas/entries", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    let productId = String(req.body?.productId ?? "").trim();
    const quantity = Number(req.body?.quantity || 0);
    const movementType = String(req.body?.movementType ?? "entry").trim().toLowerCase();
    const reason = String(req.body?.reason ?? "").trim();

    if (!productId || !Number.isFinite(quantity) || quantity <= 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Produto e quantidade devem ser válidos." });
      return;
    }

    if (movementType !== "entry" && movementType !== "exit") {
      res.status(400).json({ error: "INVALID_INPUT", message: "Tipo de movimentação inválido." });
      return;
    }

    const signedQuantity = movementType === "exit" ? -quantity : quantity;

    if (signedQuantity < 0) {
      const balancesRows = await db
        .select({ productId: inventoryMinasBalancesTable.productId, quantity: inventoryMinasBalancesTable.quantity })
        .from(inventoryMinasBalancesTable);
      const picked = await resolveManualInventoryExit(productId, quantity, balancesRows);
      if (picked.available < quantity) {
        res.status(400).json({
          error: "INSUFFICIENT_STOCK",
          message: `Saldo Minas insuficiente. Disponível: ${picked.available}.`,
        });
        return;
      }
      productId = picked.productId;
    }

    const resolvedReason = reason
      || (movementType === "exit" ? "Saida manual estoque Minas" : "Entrada manual estoque Minas");

    await registerMinasInventoryEntry({
      productId,
      quantity: signedQuantity,
      reason: resolvedReason,
      entrySource: movementType === "entry" ? "purchase" : undefined,
    });

    res.status(201).json({ ok: true });
  } catch (err) {
    console.error("Minas inventory entry error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao registrar movimento estoque Minas." });
  }
});

router.get("/admin/inventory/santa_catarina/overview", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    await repairCompletedPurchaseExpenses();
    const inventory = await getSantaCatarinaInventoryOverview(
      readInventoryOverviewDates(req.query as Record<string, unknown>),
    );
    res.json({
      balances: inventory.balances,
      movements: await attachInventoryUndoFlags("santa_catarina", inventory.movements),
    });
  } catch (err) {
    console.error("Santa Catarina inventory overview error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao carregar estoque Santa Catarina." });
  }
});

router.post("/admin/inventory/santa_catarina/entries", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    let productId = String(req.body?.productId ?? "").trim();
    const quantity = Number(req.body?.quantity || 0);
    const movementType = String(req.body?.movementType ?? "entry").trim().toLowerCase();
    const reason = String(req.body?.reason ?? "").trim();

    if (!productId || !Number.isFinite(quantity) || quantity <= 0) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Produto e quantidade devem ser válidos." });
      return;
    }

    if (movementType !== "entry" && movementType !== "exit") {
      res.status(400).json({ error: "INVALID_INPUT", message: "Tipo de movimentação inválido." });
      return;
    }

    const signedQuantity = movementType === "exit" ? -quantity : quantity;

    if (signedQuantity < 0) {
      const balancesRows = await db
        .select({ productId: inventorySantaCatarinaBalancesTable.productId, quantity: inventorySantaCatarinaBalancesTable.quantity })
        .from(inventorySantaCatarinaBalancesTable);
      const picked = await resolveManualInventoryExit(productId, quantity, balancesRows);
      if (picked.available < quantity) {
        res.status(400).json({
          error: "INSUFFICIENT_STOCK",
          message: `Saldo Santa Catarina insuficiente. Disponível: ${picked.available}.`,
        });
        return;
      }
      productId = picked.productId;
    }

    const resolvedReason = reason
      || (movementType === "exit" ? "Saida manual estoque Santa Catarina" : "Entrada manual estoque Santa Catarina");

    await registerSantaCatarinaInventoryEntry({
      productId,
      quantity: signedQuantity,
      reason: resolvedReason,
      entrySource: movementType === "entry" ? "purchase" : undefined,
    });

    res.status(201).json({ ok: true });
  } catch (err) {
    console.error("Santa Catarina inventory entry error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao registrar movimento estoque Santa Catarina." });
  }
});

router.post("/admin/inventory/:pool/movements/:id/undo", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    const pool = parseInventoryPool(req.params.pool);
    if (!pool) {
      res.status(400).json({ error: "INVALID_POOL", message: "Pool de estoque inválido." });
      return;
    }
    const result = await undoInventoryMovement({
      pool,
      movementId: String(req.params.id || ""),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof InventoryUndoError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    console.error("Inventory movement undo error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao desfazer movimentação de estoque." });
  }
});

router.post("/admin/inventory/zero-balances", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    const pool = String(req.body?.pool ?? "loja").trim().toLowerCase();
    if (pool !== "loja" && pool !== "motoboy" && pool !== "minas" && pool !== "santa_catarina") {
      res.status(400).json({ error: "INVALID_POOL", message: "Pool inválido." });
      return;
    }

    const balancesRows = pool === "motoboy"
      ? await db
        .select({ productId: inventoryMotoboyBalancesTable.productId, quantity: inventoryMotoboyBalancesTable.quantity })
        .from(inventoryMotoboyBalancesTable)
      : pool === "minas"
        ? await db
          .select({ productId: inventoryMinasBalancesTable.productId, quantity: inventoryMinasBalancesTable.quantity })
          .from(inventoryMinasBalancesTable)
        : pool === "santa_catarina"
          ? await db
            .select({ productId: inventorySantaCatarinaBalancesTable.productId, quantity: inventorySantaCatarinaBalancesTable.quantity })
            .from(inventorySantaCatarinaBalancesTable)
          : await db
            .select({ productId: inventoryBalancesTable.productId, quantity: inventoryBalancesTable.quantity })
            .from(inventoryBalancesTable);

    const reason = pool === "motoboy"
      ? "Zerar saldo manual Motoboy"
      : pool === "minas"
        ? "Zerar saldo manual Minas"
        : pool === "santa_catarina"
          ? "Zerar saldo manual Santa Catarina"
          : "Zerar saldo manual Foz Guaçu";

    let zeroed = 0;
    for (const row of balancesRows) {
      const productId = normalizeProductId(row.productId);
      const quantity = Number(row.quantity) || 0;
      if (!productId || quantity <= 0) continue;
      if (pool === "motoboy") {
        await registerMotoboyInventoryEntry({ productId, quantity: -quantity, reason });
      } else if (pool === "minas") {
        await registerMinasInventoryEntry({ productId, quantity: -quantity, reason });
      } else if (pool === "santa_catarina") {
        await registerSantaCatarinaInventoryEntry({ productId, quantity: -quantity, reason });
      } else {
        await registerInventoryEntry({ productId, quantity: -quantity, reason });
      }
      zeroed += 1;
    }

    res.json({ ok: true, zeroed });
  } catch (err) {
    console.error("Zero inventory balances error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao zerar estoque." });
  }
});

router.post("/admin/reshipments/manual", requirePrimaryAdmin, forbidSellerStaff, async (req, res) => {
  try {
    const clientName = String(req.body?.clientName ?? "").trim();
    const clientPhone = String(req.body?.clientPhone ?? "").trim();
    const clientDocument = String(req.body?.clientDocument ?? "").trim() || null;
    const addressCep = String(req.body?.addressCep ?? "").trim();
    const addressStreet = String(req.body?.addressStreet ?? "").trim();
    const addressNumber = String(req.body?.addressNumber ?? "").trim();
    const addressComplement = String(req.body?.addressComplement ?? "").trim() || null;
    const addressNeighborhood = String(req.body?.addressNeighborhood ?? "").trim();
    const addressCity = String(req.body?.addressCity ?? "").trim();
    const addressState = String(req.body?.addressState ?? "").trim();
    const notes = String(req.body?.notes ?? "").trim() || null;
    const productId = String(req.body?.productId ?? "").trim();
    const quantity = Number(req.body?.quantity || 0);

    if (
      !clientName ||
      !clientPhone ||
      !addressCep ||
      !addressStreet ||
      !addressNumber ||
      !addressNeighborhood ||
      !addressCity ||
      !addressState ||
      !productId ||
      !Number.isFinite(quantity) ||
      quantity <= 0
    ) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Preencha cliente, endereço e produto/quantidade válidos." });
      return;
    }

    const createdByUsername = String((req as any).adminSession?.username || "").trim() || null;

    const created = await createManualReshipment({
      clientName,
      clientPhone,
      clientDocument,
      addressCep,
      addressStreet,
      addressNumber,
      addressComplement,
      addressNeighborhood,
      addressCity,
      addressState,
      notes,
      productId,
      quantity,
      createdByUsername,
    });

    broadcastNotification({
      type: "support_ticket_reshipment_authorized",
      data: { id: created.id, orderId: null, clientName },
    });

    res.status(201).json({ ok: true, ...created });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro ao criar reenvio manual.";
    res.status(400).json({ error: "INVALID_INPUT", message });
  }
});

router.get("/admin/reshipments", requireAdminAuth, async (req, res) => {
  try {
    const scope = getReshipmentScope(req, res);
    if (!scope) return;

    const status = String(req.query?.status ?? "all");
    const reshipments = await listReshipments(status);
    if (!scope.hasGlobalAccess) {
      const orderRows = await db
        .select({ id: ordersTable.id })
        .from(ordersTable)
        .where(eq(ordersTable.sellerCode, scope.sellerCode!));
      const allowedOrderIds = new Set(orderRows.map((row) => row.id));
      res.json({
        reshipments: reshipments.filter((item) => !!item.orderId && allowedOrderIds.has(item.orderId)),
      });
      return;
    }

    res.json({ reshipments });
  } catch (err) {
    console.error("List reshipments error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao listar reenvios." });
  }
});

router.patch("/admin/reshipments/:id/status", requireAdminAuth, async (req, res) => {
  try {
    const scope = getReshipmentScope(req, res);
    if (!scope) return;

    const id = String(req.params.id ?? "").trim();
    const skipStockValidation = Boolean(req.body?.skipStockValidation);
    const status = String(req.body?.status ?? "").trim() as
      | "reenvio_aguardando_estoque"
      | "reenvio_pronto_para_envio"
      | "reenvio_resolvido_sem_entrada"
      | "reenvio_enviado";

    if (!id || !["reenvio_aguardando_estoque", "reenvio_pronto_para_envio", "reenvio_resolvido_sem_entrada", "reenvio_enviado"].includes(status)) {
      res.status(400).json({ error: "INVALID_INPUT", message: "Status de reenvio inválido." });
      return;
    }

    const rows = await db
      .select({ orderId: reshipmentsTable.orderId, currentStatus: reshipmentsTable.status })
      .from(reshipmentsTable)
      .where(eq(reshipmentsTable.id, id))
      .limit(1);

    if (rows[0]) {
      if (!(await isOrderInScope(rows[0].orderId, scope))) {
        res.status(404).json({ error: "NOT_FOUND", message: "Reenvio não encontrado." });
        return;
      }

      let debitSummary: Array<{ productId: string; productName: string; quantity: number }> = [];
      let restoredSummary: Array<{ productId: string; productName: string; quantity: number }> = [];
      let alreadySent = false;
      if (status === "reenvio_pronto_para_envio" || status === "reenvio_enviado") {
        if (status === "reenvio_pronto_para_envio" && skipStockValidation) {
          // Manual return-flow action can clear pending card without forcing stock reconciliation.
        } else {
        if (status === "reenvio_enviado" && rows[0].currentStatus === "reenvio_enviado") {
          alreadySent = true;
        }
        const reservation = status === "reenvio_enviado"
          ? await maybeDebitInventoryOnReshipmentSend({ id, source: "support", alreadySent })
          : await ensureReshipmentReservation({ id, source: "support" });
        if (!reservation.ok) {
          if (reservation.notFound) {
            res.status(404).json({ error: "NOT_FOUND", message: "Reenvio não encontrado." });
            return;
          }
          if (reservation.invalidProducts) {
            res.status(400).json({ error: "INVALID_RESHIPMENT_PRODUCTS", message: "Reenvio sem produtos válidos para reservar estoque." });
            return;
          }
          res.status(400).json({
            error: "INSUFFICIENT_STOCK",
            message: `Estoque insuficiente para o reenvio: ${(reservation.missingProducts || []).join(", ")}.`,
            missingProducts: reservation.missingProducts || [],
          });
          return;
        }
        if (status === "reenvio_enviado") {
          debitSummary = readDebitedProducts(reservation);
          console.info("[ReshipmentSendDebit] support", { id, requestedStatus: status, debitedProducts: debitSummary });
        }
        }
      }

      if (rows[0].currentStatus === "reenvio_enviado" && status !== "reenvio_enviado") {
        const reversal = await ensureReshipmentSendReversal({ id, source: "support" });
        if (!reversal.ok && reversal.notFound) {
          res.status(404).json({ error: "NOT_FOUND", message: "Reenvio não encontrado." });
          return;
        }
        restoredSummary = reversal.restoredProducts || [];
      }

      const nextStatus = status;

      const updated = await setReshipmentStatus(id, nextStatus);
      if (!updated) {
        res.status(404).json({ error: "NOT_FOUND", message: "Reenvio não encontrado." });
        return;
      }

      broadcastNotification({ type: "reshipment_updated", data: { id, status: nextStatus } });
      res.json({
        ok: true,
        id,
        status: nextStatus,
        requestedStatus: status,
        debitedProducts: debitSummary,
        restoredProducts: restoredSummary,
        alreadySent,
      });
      return;
    } else {
      const manualRows = await db
        .select({ id: manualReshipmentsTable.id, currentStatus: manualReshipmentsTable.status })
        .from(manualReshipmentsTable)
        .where(eq(manualReshipmentsTable.id, id))
        .limit(1);

      if (!manualRows[0]) {
        res.status(404).json({ error: "NOT_FOUND", message: "Reenvio não encontrado." });
        return;
      }

      const adminScope = getAdminScope(req as never);
      if (!adminScope?.isPrimary) {
        res.status(403).json({ error: "FORBIDDEN", message: "Somente admin primário pode atualizar reenvio manual." });
        return;
      }

      let debitSummary: Array<{ productId: string; productName: string; quantity: number }> = [];
      let restoredSummary: Array<{ productId: string; productName: string; quantity: number }> = [];
      let alreadySent = false;
      if (status === "reenvio_pronto_para_envio" || status === "reenvio_enviado") {
        if (status === "reenvio_pronto_para_envio" && skipStockValidation) {
          // Manual return-flow action can clear pending card without forcing stock reconciliation.
        } else {
        if (status === "reenvio_enviado" && manualRows[0].currentStatus === "reenvio_enviado") {
          alreadySent = true;
        }
        const reservation = status === "reenvio_enviado"
          ? await maybeDebitInventoryOnReshipmentSend({ id, source: "manual", alreadySent })
          : await ensureReshipmentReservation({ id, source: "manual" });
        if (!reservation.ok) {
          if (reservation.notFound) {
            res.status(404).json({ error: "NOT_FOUND", message: "Reenvio não encontrado." });
            return;
          }
          if (reservation.invalidProducts) {
            res.status(400).json({ error: "INVALID_RESHIPMENT_PRODUCTS", message: "Reenvio sem produtos válidos para reservar estoque." });
            return;
          }
          res.status(400).json({
            error: "INSUFFICIENT_STOCK",
            message: `Estoque insuficiente para o reenvio: ${(reservation.missingProducts || []).join(", ")}.`,
            missingProducts: reservation.missingProducts || [],
          });
          return;
        }
        if (status === "reenvio_enviado") {
          debitSummary = readDebitedProducts(reservation);
          console.info("[ReshipmentSendDebit] manual", { id, requestedStatus: status, debitedProducts: debitSummary });
        }
        }
      }

      if (manualRows[0].currentStatus === "reenvio_enviado" && status !== "reenvio_enviado") {
        const reversal = await ensureReshipmentSendReversal({ id, source: "manual" });
        if (!reversal.ok && reversal.notFound) {
          res.status(404).json({ error: "NOT_FOUND", message: "Reenvio não encontrado." });
          return;
        }
        restoredSummary = reversal.restoredProducts || [];
      }

      const nextStatus = status;

      const updatedManual = await setManualReshipmentStatus(id, nextStatus);
      if (!updatedManual) {
        res.status(404).json({ error: "NOT_FOUND", message: "Reenvio não encontrado." });
        return;
      }

      broadcastNotification({ type: "reshipment_updated", data: { id, status: nextStatus } });
      res.json({
        ok: true,
        id,
        status: nextStatus,
        requestedStatus: status,
        debitedProducts: debitSummary,
        restoredProducts: restoredSummary,
        alreadySent,
      });
      return;
    }
  } catch (err) {
    console.error("Update reshipment status error:", err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao atualizar reenvio." });
  }
});

export default router;
