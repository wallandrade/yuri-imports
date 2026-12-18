import crypto from "crypto";
import { pool } from "@workspace/db";
import { isMissingSchemaError } from "./admin-user-access";
import { recordOrderActivity } from "./order-activity";
import {
  decideDuplicatePayment,
  normalizeCustomerDocument,
  normalizeCustomerPhone,
  normalizeSellerCode,
  type DuplicateActor,
  type DuplicateConflict,
  type DuplicateDecision,
  type DuplicateOrderView,
} from "./duplicate-order-payment";

type OrderRow = {
  id: string;
  orderNumber: string | number | null;
  sellerCode: string | null;
  status: string | null;
  phone: string | null;
  document: string | null;
  parentOrderId: string | null;
  clientName: string | null;
  total: string | number | null;
};

const PHONE_NORM = `CASE
  WHEN CHAR_LENGTH(phone_digits) IN (12, 13) AND phone_digits LIKE '55%' THEN SUBSTRING(phone_digits, 3)
  WHEN CHAR_LENGTH(phone_digits) >= 11 AND phone_digits LIKE '0%' THEN SUBSTRING(phone_digits, 2)
  ELSE phone_digits
END`;

const PHONE_DIGITS = "REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(client_phone, '+', ''), '-', ''), '(', ''), ')', ''), ' ', ''), '.', ''), '/', '')";
const DOC_DIGITS = "REPLACE(REPLACE(REPLACE(REPLACE(client_document, '.', ''), '-', ''), '/', ''), ' ', '')";

function asRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value as Array<Record<string, unknown>> : [];
}

function text(value: unknown): string {
  return value == null ? "" : String(value);
}

function mapOrder(row: Record<string, unknown>): OrderRow {
  return {
    id: text(row.id),
    orderNumber: row.order_number == null ? null : text(row.order_number),
    sellerCode: text(row.seller_code) || null,
    status: text(row.status) || null,
    phone: text(row.client_phone) || null,
    document: text(row.client_document) || null,
    parentOrderId: text(row.parent_order_id) || null,
    clientName: text(row.client_name) || null,
    total: row.total == null ? null : text(row.total),
  };
}

async function queryRows(sql: string, params: unknown[]): Promise<Array<Record<string, unknown>>> {
  const [rows] = await pool.query(sql, params);
  return asRows(rows);
}

async function sellerNameMap(codes: string[]): Promise<Map<string, string>> {
  const unique = Array.from(new Set(codes.map(normalizeSellerCode).filter(Boolean)));
  const names = new Map<string, string>();
  if (unique.length === 0) return names;
  const marks = unique.map(() => "?").join(", ");
  const rows = await queryRows(
    `SELECT slug, display_name FROM sellers WHERE slug IN (${marks})`,
    unique,
  );
  for (const row of rows) {
    const slug = normalizeSellerCode(row.slug);
    const display = text(row.display_name).trim();
    if (slug) names.set(slug, display || slug);
  }
  return names;
}

function toView(order: OrderRow, names: Map<string, string>, preconfirmed: boolean, proofHashes: string[]): DuplicateOrderView {
  const sellerCode = normalizeSellerCode(order.sellerCode);
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    sellerCode,
    sellerName: names.get(sellerCode) || sellerCode,
    status: text(order.status),
    phone: text(order.phone),
    document: text(order.document),
    parentOrderId: order.parentOrderId,
    preconfirmed,
    proofHashes,
    clientName: order.clientName,
    total: order.total,
  };
}

async function loadOrder(orderId: string): Promise<OrderRow | null> {
  const rows = await queryRows(
    `SELECT id, order_number, seller_code, status, client_phone, client_document, parent_order_id, client_name, total
     FROM orders WHERE id = ? LIMIT 1`,
    [orderId],
  );
  return rows[0] ? mapOrder(rows[0]) : null;
}

async function loadSiblings(order: OrderRow): Promise<OrderRow[]> {
  const phone = normalizeCustomerPhone(order.phone);
  const document = normalizeCustomerDocument(order.document);
  if (!phone && !document) return [];
  const rows = await queryRows(
    `SELECT id, order_number, seller_code, status, client_phone, client_document, parent_order_id, client_name, total
     FROM (
       SELECT id, order_number, seller_code, status, client_phone, client_document, parent_order_id, client_name, total,
         ${PHONE_DIGITS} AS phone_digits,
         ${DOC_DIGITS} AS doc_digits
       FROM orders
       WHERE id <> ?
         AND (parent_order_id IS NULL OR parent_order_id = '')
         AND status NOT IN ('cancelled', 'cancelado', 'canceled')
     ) candidates
     WHERE (? <> '' AND CHAR_LENGTH(phone_digits) >= 10 AND ${PHONE_NORM} = ?)
        OR (? <> '' AND CHAR_LENGTH(doc_digits) IN (11, 14) AND doc_digits = ?)
     LIMIT 40`,
    [order.id, phone, phone, document, document],
  );
  return rows.map(mapOrder);
}

async function preconfirmedIds(orderIds: string[]): Promise<Set<string>> {
  const ids = Array.from(new Set(orderIds.filter(Boolean)));
  if (ids.length === 0) return new Set();
  try {
    const marks = ids.map(() => "?").join(", ");
    const rows = await queryRows(
      `SELECT order_id FROM order_payment_preconfirms WHERE status = 'pending_admin' AND order_id IN (${marks})`,
      ids,
    );
    return new Set(rows.map((row) => text(row.order_id)).filter(Boolean));
  } catch (err) {
    if (isMissingSchemaError(err)) return new Set();
    throw err;
  }
}

type HashRow = { orderId: string; sha256: string };

async function loadProofHashes(orderIds: string[], extraHashes: string[]): Promise<{ ready: boolean; rows: HashRow[] }> {
  const ids = Array.from(new Set(orderIds.filter(Boolean)));
  const hashes = Array.from(new Set(extraHashes.map((hash) => hash.trim().toLowerCase()).filter(Boolean)));
  if (ids.length === 0 && hashes.length === 0) return { ready: true, rows: [] };
  const parts: string[] = [];
  const params: unknown[] = [];
  if (ids.length > 0) {
    parts.push(`order_id IN (${ids.map(() => "?").join(", ")})`);
    params.push(...ids);
  }
  if (hashes.length > 0) {
    parts.push(`sha256 IN (${hashes.map(() => "?").join(", ")})`);
    params.push(...hashes);
  }
  try {
    const rows = await queryRows(
      `SELECT order_id, sha256 FROM order_payment_proof_hashes WHERE ${parts.join(" OR ")} LIMIT 80`,
      params,
    );
    return {
      ready: true,
      rows: rows.map((row) => ({ orderId: text(row.order_id), sha256: text(row.sha256).toLowerCase() })).filter((row) => row.orderId && row.sha256),
    };
  } catch (err) {
    if (isMissingSchemaError(err)) return { ready: false, rows: [] };
    throw err;
  }
}

async function ordersById(ids: string[]): Promise<Map<string, OrderRow>> {
  const unique = Array.from(new Set(ids.filter(Boolean)));
  const map = new Map<string, OrderRow>();
  if (unique.length === 0) return map;
  const rows = await queryRows(
    `SELECT id, order_number, seller_code, status, client_phone, client_document, parent_order_id, client_name, total
     FROM orders WHERE id IN (${unique.map(() => "?").join(", ")})`,
    unique,
  );
  for (const row of rows) {
    const order = mapOrder(row);
    map.set(order.id, order);
  }
  return map;
}

export async function loadDuplicateDecision(input: {
  orderId: string;
  actor: DuplicateActor;
  incomingProofHash?: string | null;
  releaseLegitimate?: boolean;
  actorIsPrimary?: boolean;
}): Promise<DuplicateDecision | null> {
  const order = await loadOrder(input.orderId);
  if (!order) return null;
  const incoming = String(input.incomingProofHash || "").trim().toLowerCase();
  const siblings = await loadSiblings(order);
  const hashLoad = await loadProofHashes(
    [order.id, ...siblings.map((item) => item.id)],
    incoming ? [incoming] : [],
  );
  const extraIds = hashLoad.rows.map((row) => row.orderId).filter((id) => id !== order.id && !siblings.some((item) => item.id === id));
  const extraOrders = await ordersById(extraIds);
  const everyone = [order, ...siblings, ...extraOrders.values()];
  const pending = await preconfirmedIds(everyone.map((item) => item.id));
  const names = await sellerNameMap(everyone.map((item) => text(item.sellerCode)));
  const hashesByOrder = new Map<string, string[]>();
  for (const row of hashLoad.rows) {
    const list = hashesByOrder.get(row.orderId) || [];
    list.push(row.sha256);
    hashesByOrder.set(row.orderId, list);
  }
  const view = toView(order, names, pending.has(order.id), hashesByOrder.get(order.id) || []);
  const others = [...siblings, ...extraOrders.values()].map((item) => toView(
    item,
    names,
    pending.has(item.id),
    hashesByOrder.get(item.id) || [],
  ));
  const own = new Set([incoming, ...view.proofHashes].filter(Boolean));
  const proofOwners: DuplicateConflict[] = [];
  for (const other of others) {
    if (!other.proofHashes.some((hash) => own.has(hash))) continue;
    if (String(other.parentOrderId || "").trim()) continue;
    if (other.status === "cancelled" || other.status === "cancelado" || other.status === "canceled") continue;
    proofOwners.push({
      orderId: other.id,
      orderNumber: other.orderNumber,
      sellerCode: other.sellerCode,
      sellerName: other.sellerName || other.sellerCode,
      state: other.status === "paid" || other.status === "completed" ? "paid" : "preconfirmed",
      clientName: other.clientName ? String(other.clientName) : null,
      total: other.total ?? null,
      status: other.status,
    });
  }
  return decideDuplicatePayment({
    actor: input.actor,
    order: view,
    others,
    incomingProofHash: incoming || null,
    proofOwners,
    releaseLegitimate: input.releaseLegitimate,
    actorIsPrimary: input.actorIsPrimary,
    proofRegistryReady: hashLoad.ready,
  });
}

export async function recordPaymentProofHash(orderId: string, sha256: string, source: string): Promise<"ok" | "missing"> {
  const hash = String(sha256 || "").trim().toLowerCase();
  const id = String(orderId || "").trim();
  if (!hash || !id) return "ok";
  try {
    await pool.query(
      `INSERT INTO order_payment_proof_hashes (id, order_id, sha256, source) VALUES (?, ?, ?, ?)`,
      [crypto.randomBytes(16).toString("hex"), id, hash, source.slice(0, 32)],
    );
    return "ok";
  } catch (err) {
    if (isMissingSchemaError(err)) return "missing";
    const record = err as { code?: string; message?: string };
    if (record.code === "ER_DUP_ENTRY" || /duplicate/i.test(String(record.message || ""))) return "ok";
    throw err;
  }
}

export function duplicateHttpStatus(decision: DuplicateDecision): number | null {
  if (decision.outcome === "hold" || decision.outcome === "block_same_proof") return 409;
  if (decision.outcome === "registry_missing") return 503;
  return null;
}

/**
 * PIX que confirmaria um segundo pedido fica segurado.
 * Falha da consulta não desfaz PIX antigo: a confirmação segue.
 */
export async function pixDuplicateHold(orderId: string): Promise<{ hold: boolean; message: string }> {
  try {
    const decision = await loadDuplicateDecision({ orderId, actor: "pix" });
    if (!decision || (decision.outcome !== "hold" && decision.outcome !== "block_same_proof")) {
      return { hold: false, message: "" };
    }
    await recordOrderActivity({
      orderId,
      type: "status",
      label: "PIX segurado",
      actorType: "webhook",
      actorName: "PIX",
      detail: decision.message,
    });
    console.warn("[PIX] pagamento segurado por outro pedido do mesmo cliente", { orderId });
    return { hold: true, message: decision.message };
  } catch {
    console.error("[PIX] checagem de pedido duplicado falhou; a confirmação segue");
    return { hold: false, message: "" };
  }
}

export function duplicateErrorCode(decision: DuplicateDecision): string | undefined {
  if (decision.outcome === "hold") return "DUPLICATE_PAYMENT_HOLD";
  if (decision.outcome === "block_same_proof") return "DUPLICATE_PROOF";
  if (decision.outcome === "registry_missing") return "MIGRATION_REQUIRED";
  return undefined;
}
