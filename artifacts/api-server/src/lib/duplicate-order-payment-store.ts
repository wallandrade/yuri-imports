import crypto from "crypto";
import { db, pool } from "@workspace/db";
import { sql } from "drizzle-orm";
import { isMissingSchemaError } from "./admin-user-access";
import { recordOrderActivity } from "./order-activity";
import { paidAmountForConfirmedPix } from "./order-edit-surplus-policy";
import { isoFromDb, statementPostedDay, statementPostedTime } from "./payment-hold-dates";
import { isProofHoldVisible } from "./proof-hold-visibility";
import {
  decideDuplicatePayment,
  isLockContentionError,
  isPixStopOutcome,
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
  createdAt: Date | null;
};

type SqlExecutor = {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
};

const PHONE_NORM = `CASE
  WHEN CHAR_LENGTH(phone_digits) >= 12 AND phone_digits LIKE '55%' AND SUBSTRING(phone_digits, 3, 1) = '0' AND CHAR_LENGTH(phone_digits) > 12
    THEN SUBSTRING(phone_digits, 4)
  WHEN CHAR_LENGTH(phone_digits) >= 12 AND phone_digits LIKE '55%'
    THEN SUBSTRING(phone_digits, 3)
  WHEN phone_digits LIKE '0%' AND CHAR_LENGTH(phone_digits) >= 11
    THEN SUBSTRING(phone_digits, 2)
  ELSE phone_digits
END`;

const PHONE_DIGITS = "REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(client_phone, '+', ''), '-', ''), '(', ''), ')', ''), ' ', ''), '.', ''), '/', '')";
const DOC_DIGITS = "REPLACE(REPLACE(REPLACE(REPLACE(client_document, '.', ''), '-', ''), '/', ''), ' ', '')";

const ORDER_COLUMNS = `id, order_number, seller_code, status, client_phone, client_document, parent_order_id, client_name, total, created_at`;

let proofTableWarned = false;

function warnProofTableMissing(): void {
  if (proofTableWarned) return;
  proofTableWarned = true;
  console.warn("[pagamento-duplicado] tabela order_payment_proof_hashes ausente; a checagem de imagem repetida ficou de fora");
}

function asRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value as Array<Record<string, unknown>> : [];
}

function sqlRows(result: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(result)) return [];
  const head = result[0];
  if (Array.isArray(head)) return head as Array<Record<string, unknown>>;
  if (head && typeof head === "object" && !("affectedRows" in head)) return result as Array<Record<string, unknown>>;
  return [];
}

function text(value: unknown): string {
  return value == null ? "" : String(value);
}

function mapOrder(row: Record<string, unknown>): OrderRow {
  const rawCreated = row.created_at;
  const createdAt = rawCreated instanceof Date
    ? rawCreated
    : rawCreated
      ? new Date(String(rawCreated))
      : null;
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
    createdAt: createdAt && Number.isFinite(createdAt.getTime()) ? createdAt : null,
  };
}

async function queryRows(sqlText: string, params: unknown[], exec?: SqlExecutor | null): Promise<Array<Record<string, unknown>>> {
  if (exec) return sqlRows(await exec.execute(sqlWithParams(sqlText, params)));
  const [rows] = await pool.query(sqlText, params);
  return asRows(rows);
}

/**
 * Converte SQL com "?" para a forma do drizzle. Dentro da transação a
 * leitura usa a mesma conexão travada, sem pedir outra ao pool.
 */
export function sqlWithParams(sqlText: string, params: unknown[]): ReturnType<typeof sql> {
  const chunks = sqlText.split("?");
  if (chunks.length - 1 !== params.length) {
    throw new Error(`sqlWithParams: ${chunks.length - 1} marcadores para ${params.length} valores`);
  }
  const parts: Array<ReturnType<typeof sql>> = [sql.raw(chunks[0] ?? "")];
  for (let index = 0; index < params.length; index += 1) {
    parts.push(sql`${params[index]}`);
    parts.push(sql.raw(chunks[index + 1] ?? ""));
  }
  return sql.join(parts, sql.raw(""));
}

async function sellerNameMap(codes: string[], exec?: SqlExecutor | null): Promise<Map<string, string>> {
  const unique = Array.from(new Set(codes.map(normalizeSellerCode).filter(Boolean)));
  const names = new Map<string, string>();
  if (unique.length === 0) return names;
  const marks = unique.map(() => "?").join(", ");
  const rows = await queryRows(
    `SELECT slug, display_name FROM sellers WHERE slug IN (${marks})`,
    unique,
    exec,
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
    createdAt: order.createdAt,
  };
}

async function loadOrder(orderId: string): Promise<OrderRow | null> {
  const rows = await queryRows(
    `SELECT ${ORDER_COLUMNS} FROM orders WHERE id = ? LIMIT 1`,
    [orderId],
  );
  return rows[0] ? mapOrder(rows[0]) : null;
}

async function loadSiblings(order: OrderRow): Promise<OrderRow[]> {
  const phone = normalizeCustomerPhone(order.phone);
  const document = normalizeCustomerDocument(order.document);
  if (!phone && !document) return [];
  const created = order.createdAt ?? new Date();
  const rows = await queryRows(
    `SELECT id, order_number, seller_code, status, client_phone, client_document, parent_order_id, client_name, total, created_at
     FROM (
       SELECT ${ORDER_COLUMNS},
         ${PHONE_DIGITS} AS phone_digits,
         ${DOC_DIGITS} AS doc_digits
       FROM orders
       WHERE id <> ?
         AND (parent_order_id IS NULL OR parent_order_id = '')
         AND status NOT IN ('cancelled', 'cancelado', 'canceled')
         AND created_at >= DATE_SUB(?, INTERVAL 48 HOUR)
         AND created_at <= DATE_ADD(?, INTERVAL 48 HOUR)
     ) candidates
     WHERE (? <> '' AND CHAR_LENGTH(phone_digits) >= 10 AND ${PHONE_NORM} = ?)
        OR (? <> '' AND CHAR_LENGTH(doc_digits) IN (11, 14) AND doc_digits = ?)
     ORDER BY created_at DESC
     LIMIT 40`,
    [order.id, created, created, phone, phone, document, document],
  );
  return rows.map(mapOrder);
}

async function preconfirmedIds(orderIds: string[], exec?: SqlExecutor | null): Promise<Set<string>> {
  const ids = Array.from(new Set(orderIds.filter(Boolean)));
  if (ids.length === 0) return new Set();
  try {
    const marks = ids.map(() => "?").join(", ");
    const rows = await queryRows(
      `SELECT order_id FROM order_payment_preconfirms WHERE status = 'pending_admin' AND order_id IN (${marks})`,
      ids,
      exec,
    );
    return new Set(rows.map((row) => text(row.order_id)).filter(Boolean));
  } catch (err) {
    if (isMissingSchemaError(err)) return new Set();
    throw err;
  }
}

type HashRow = { orderId: string; sha256: string };

async function loadProofHashes(orderIds: string[], extraHashes: string[], exec?: SqlExecutor | null): Promise<{ ready: boolean; rows: HashRow[] }> {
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
      exec,
    );
    return {
      ready: true,
      rows: rows.map((row) => ({ orderId: text(row.order_id), sha256: text(row.sha256).toLowerCase() })).filter((row) => row.orderId && row.sha256),
    };
  } catch (err) {
    if (isMissingSchemaError(err)) {
      warnProofTableMissing();
      return { ready: false, rows: [] };
    }
    throw err;
  }
}

async function ordersById(ids: string[], exec?: SqlExecutor | null): Promise<Map<string, OrderRow>> {
  const unique = Array.from(new Set(ids.filter(Boolean)));
  const map = new Map<string, OrderRow>();
  if (unique.length === 0) return map;
  const rows = await queryRows(
    `SELECT ${ORDER_COLUMNS} FROM orders WHERE id IN (${unique.map(() => "?").join(", ")})`,
    unique,
    exec,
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

export class DuplicateHoldSignal extends Error {
  readonly decision: DuplicateDecision;
  constructor(decision: DuplicateDecision) {
    super(decision.message);
    this.decision = decision;
  }
}

export async function forgetPreconfirmProofHash(orderId: string): Promise<void> {
  const id = String(orderId || "").trim();
  if (!id) return;
  try {
    await pool.query(
      `DELETE FROM order_payment_proof_hashes WHERE order_id = ? AND source = 'preconfirm'`,
      [id],
    );
  } catch (err) {
    if (isMissingSchemaError(err)) return;
    throw err;
  }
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
    if (isMissingSchemaError(err)) {
      warnProofTableMissing();
      return "missing";
    }
    const record = err as { code?: string; message?: string };
    if (record.code === "ER_DUP_ENTRY" || /duplicate/i.test(String(record.message || ""))) return "ok";
    throw err;
  }
}

export function duplicateHttpStatus(decision: DuplicateDecision): number | null {
  if (decision.outcome === "hold" || decision.outcome === "block_same_proof") return 409;
  return null;
}

/**
 * Dentro da transação que vai marcar pago: trava este pedido e os irmãos
 * na ordem do id, relê o status e só então decide. A segunda confirmação
 * espera o commit da primeira.
 */
export async function recheckDuplicateLocked(
  tx: SqlExecutor,
  input: {
    orderId: string;
    actor: DuplicateActor;
    incomingProofHash?: string | null;
    releaseLegitimate?: boolean;
    actorIsPrimary?: boolean;
  },
): Promise<DuplicateDecision | null> {
  const id = String(input.orderId || "").trim();
  if (!id) return null;
  const currentRows = sqlRows(await tx.execute(sql`
    SELECT ${sql.raw(ORDER_COLUMNS)}
    FROM orders
    WHERE id = ${id}
    LIMIT 1
  `));
  const order = currentRows[0] ? mapOrder(currentRows[0]) : null;
  if (!order) return null;
  const phone = normalizeCustomerPhone(order.phone);
  const document = normalizeCustomerDocument(order.document);
  const created = order.createdAt ?? new Date();
  let siblingIds: string[] = [];
  if (phone || document) {
    const found = await queryRows(
      `SELECT id
       FROM (
         SELECT id, created_at,
           ${PHONE_DIGITS} AS phone_digits,
           ${DOC_DIGITS} AS doc_digits
         FROM orders
         WHERE id <> ?
           AND (parent_order_id IS NULL OR parent_order_id = '')
           AND status NOT IN ('cancelled', 'cancelado', 'canceled')
           AND created_at >= DATE_SUB(?, INTERVAL 48 HOUR)
           AND created_at <= DATE_ADD(?, INTERVAL 48 HOUR)
       ) candidates
       WHERE (? <> '' AND CHAR_LENGTH(phone_digits) >= 10 AND ${PHONE_NORM} = ?)
          OR (? <> '' AND CHAR_LENGTH(doc_digits) IN (11, 14) AND doc_digits = ?)
       ORDER BY created_at DESC
       LIMIT 40`,
      [order.id, created, created, phone, phone, document, document],
      tx,
    );
    siblingIds = found.map((row) => text(row.id)).filter(Boolean);
  }
  const lockIds = Array.from(new Set([order.id, ...siblingIds])).sort();
  const locked = sqlRows(await tx.execute(sql`
    SELECT ${sql.raw(ORDER_COLUMNS)}
    FROM orders
    WHERE id IN (${sql.join(lockIds.map((item) => sql`${item}`), sql`, `)})
    ORDER BY id
    FOR UPDATE
  `));
  const lockedRows = locked.map(mapOrder);
  const freshOrder = lockedRows.find((row) => row.id === order.id) || order;
  const siblings = lockedRows.filter((row) => row.id !== freshOrder.id);
  const incoming = String(input.incomingProofHash || "").trim().toLowerCase();
  const hashLoad = await loadProofHashes(
    [freshOrder.id, ...siblings.map((item) => item.id)],
    incoming ? [incoming] : [],
    tx,
  );
  // Quem já usou o mesmo arquivo, mesmo sem ser do mesmo telefone ou CPF,
  // também conta como dono do comprovante, igual à checagem de fora.
  const extraIds = hashLoad.rows
    .map((row) => row.orderId)
    .filter((rowId) => rowId !== freshOrder.id && !siblings.some((item) => item.id === rowId));
  const extraOrders = await ordersById(extraIds, tx);
  const everyone = [freshOrder, ...siblings, ...extraOrders.values()];
  const pending = await preconfirmedIds(everyone.map((item) => item.id), tx);
  const names = await sellerNameMap(everyone.map((item) => text(item.sellerCode)), tx);
  const hashesByOrder = new Map<string, string[]>();
  for (const row of hashLoad.rows) {
    const list = hashesByOrder.get(row.orderId) || [];
    list.push(row.sha256);
    hashesByOrder.set(row.orderId, list);
  }
  const view = toView(freshOrder, names, pending.has(freshOrder.id), hashesByOrder.get(freshOrder.id) || []);
  const others = [...siblings, ...extraOrders.values()].map((item) => toView(item, names, pending.has(item.id), hashesByOrder.get(item.id) || []));
  const own = new Set([incoming, ...view.proofHashes].filter(Boolean));
  const proofOwners: DuplicateConflict[] = [];
  if (hashLoad.ready) {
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

export type PaymentHoldItem = {
  orderId: string;
  /** "ka" = comprovante de pedido da Ka no grupo (orderId "ka:<id>"); só dá pra dispensar o aviso aqui. */
  store: "yuri" | "ka";
  orderNumber: string | null;
  clientName: string | null;
  sellerCode: string | null;
  sellerName: string | null;
  amount: string | null;
  transactionId: string | null;
  otherOrderId: string | null;
  otherOrderNumber: string | null;
  otherSellerName: string | null;
  message: string | null;
  /** Origem do hold: "pix" (2º pedido do mesmo cliente) ou "whatsapp_group" (comprovante do grupo). */
  source: string | null;
  /** Status atual do pedido (null na Ka: o pedido mora no banco da Ka). */
  orderStatus: string | null;
  /** Total do pedido, pra conferir com o extrato (null na Ka). */
  orderTotal: string | null;
  /**
   * Conferência com extrato do comprovante do grupo: "matched" (o extrato
   * confirmou o Pix), "needs_review" (o extrato foi lido e não confirmou)
   * ou null (sem conferência registrada). "awaiting_statement" não chega
   * aqui: esse aviso fica guardado até o extrato.
   */
  statementStatus: string | null;
  /** Quando o pedido foi feito (ISO). Na Ka, o retrato salvo quando o comprovante chegou. */
  orderCreatedAt: string | null;
  /**
   * Dia em que o Pix caiu, na linha do extrato que confirmou o comprovante
   * ("AAAA-MM-DD", dia do banco). Só com statementStatus "matched".
   */
  statementPostedDate: string | null;
  /** Hora dessa linha ("HH:MM", horário do banco), quando o extrato traz hora. */
  statementPostedTime: string | null;
  createdAt: string | null;
};

/** Conferência de extrato mais nova deste aviso (criada junto ou depois dele). */
const HOLD_LATEST_CHECK_WHERE = `c.order_id = h.order_id AND c.created_at >= h.created_at
   ORDER BY c.created_at DESC LIMIT 1`;

/** Status da conferência de extrato mais nova deste aviso. */
const HOLD_STATEMENT_STATUS_SQL = `(SELECT c.status FROM whatsapp_proof_statement_checks c
   WHERE ${HOLD_LATEST_CHECK_WHERE})`;

/**
 * Dia e hora da linha do extrato que casou com essa mesma conferência
 * (statement_line_id só existe quando ela casou). Texto, no horário do banco.
 */
const HOLD_STATEMENT_DAY_SQL = `(SELECT DATE_FORMAT(l.posted_date, '%Y-%m-%d')
   FROM whatsapp_proof_statement_checks c
   LEFT JOIN whatsapp_bank_statement_lines l ON l.id = c.statement_line_id
   WHERE ${HOLD_LATEST_CHECK_WHERE})`;

const HOLD_STATEMENT_TIME_SQL = `(SELECT DATE_FORMAT(l.posted_at, '%H:%i')
   FROM whatsapp_proof_statement_checks c
   LEFT JOIN whatsapp_bank_statement_lines l ON l.id = c.statement_line_id
   WHERE ${HOLD_LATEST_CHECK_WHERE})`;

type HoldStatementSql = { status: string; day: string; time: string };

/**
 * Roda a consulta com a conferência de extrato. Sem a tabela de linhas do
 * extrato, roda só com o status; sem a de conferências (migration de
 * extratos), roda sem nada e tudo aparece como antes.
 */
async function queryHoldRows(buildSql: (statement: HoldStatementSql) => string): Promise<Array<Record<string, unknown>>> {
  const attempts: HoldStatementSql[] = [
    { status: HOLD_STATEMENT_STATUS_SQL, day: HOLD_STATEMENT_DAY_SQL, time: HOLD_STATEMENT_TIME_SQL },
    { status: HOLD_STATEMENT_STATUS_SQL, day: "NULL", time: "NULL" },
    { status: "NULL", day: "NULL", time: "NULL" },
  ];
  for (let i = 0; i < attempts.length; i += 1) {
    try {
      return await queryRows(buildSql(attempts[i]!), []);
    } catch (err) {
      if (!isMissingSchemaError(err) || i === attempts.length - 1) throw err;
    }
  }
  return [];
}

/** Dia/hora do extrato só valem quando o extrato confirmou o comprovante. */
function holdStatementDates(row: Record<string, unknown>): { day: string | null; time: string | null } {
  if (text(row.statement_status) !== "matched") return { day: null, time: null };
  const day = statementPostedDay(row.statement_day);
  return { day, time: day ? statementPostedTime(row.statement_time) : null };
}

function visibleHoldRow(row: Record<string, unknown>): boolean {
  return isProofHoldVisible({
    source: text(row.source) || null,
    otherOrderId: text(row.other_order_id) || null,
    statementStatus: text(row.statement_status) || null,
  });
}

async function savePaymentHold(input: {
  orderId: string;
  amount: string | null;
  transactionId: string | null;
  decision: DuplicateDecision;
}): Promise<void> {
  const other = input.decision.conflicts[0];
  const amount = input.amount;
  const transactionId = String(input.transactionId || "").trim() || null;
  try {
    await pool.query(
      `INSERT INTO order_payment_holds
        (id, order_id, status, source, amount, transaction_id, other_order_id, other_order_number, other_seller_name, message)
       VALUES (?, ?, 'held', 'pix', ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         amount = IF(amount IS NULL OR amount = 0, VALUES(amount), amount),
         transaction_id = IF(transaction_id IS NULL OR transaction_id = '', VALUES(transaction_id), transaction_id),
         other_order_id = VALUES(other_order_id),
         other_order_number = VALUES(other_order_number),
         other_seller_name = VALUES(other_seller_name),
         message = VALUES(message)`,
      [
        crypto.randomBytes(16).toString("hex"),
        input.orderId,
        amount,
        transactionId,
        other?.orderId || null,
        other?.orderNumber == null ? null : String(other.orderNumber),
        other?.sellerName || null,
        input.decision.message,
      ],
    );
  } catch (err) {
    if (isMissingSchemaError(err)) {
      console.warn("[pagamento-duplicado] tabela order_payment_holds ausente; o valor ficou só na atividade do pedido");
      return;
    }
    throw err;
  }
}

export async function listOpenPaymentHolds(): Promise<PaymentHoldItem[]> {
  try {
    const rows = (await queryHoldRows((statement) =>
      `SELECT h.order_id, h.amount, h.transaction_id, h.other_order_id, h.other_order_number,
              h.other_seller_name, h.message, h.source, h.created_at,
              ${statement.status} AS statement_status,
              ${statement.day} AS statement_day,
              ${statement.time} AS statement_time,
              o.order_number, o.client_name, o.seller_code, o.status AS order_status, o.total AS order_total,
              o.created_at AS order_created_at
       FROM order_payment_holds h
       JOIN orders o ON o.id = h.order_id
       WHERE h.status = 'held'
         AND o.status NOT IN ('paid', 'completed')
       ORDER BY h.created_at DESC
       LIMIT 200`,
    )).filter(visibleHoldRow).slice(0, 50);
    const names = await sellerNameMap(rows.map((row) => text(row.seller_code)));
    const items: PaymentHoldItem[] = rows.map((row) => {
      const sellerCode = normalizeSellerCode(row.seller_code);
      const statementDates = holdStatementDates(row);
      return {
        orderId: text(row.order_id),
        store: "yuri" as const,
        orderNumber: row.order_number == null ? null : text(row.order_number),
        clientName: text(row.client_name) || null,
        sellerCode: sellerCode || null,
        sellerName: names.get(sellerCode) || sellerCode || null,
        amount: row.amount == null ? null : text(row.amount),
        transactionId: text(row.transaction_id) || null,
        otherOrderId: text(row.other_order_id) || null,
        otherOrderNumber: text(row.other_order_number) || null,
        otherSellerName: text(row.other_seller_name) || null,
        message: text(row.message) || null,
        source: text(row.source) || null,
        orderStatus: text(row.order_status) || null,
        orderTotal: row.order_total == null ? null : text(row.order_total),
        statementStatus: text(row.statement_status) || null,
        orderCreatedAt: isoFromDb(row.order_created_at),
        statementPostedDate: statementDates.day,
        statementPostedTime: statementDates.time,
        createdAt: row.created_at == null ? null : new Date(String(row.created_at)).toISOString(),
      };
    });
    const kaItems = await listOpenKaProofHolds();
    return [...items, ...kaItems]
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
      .slice(0, 50);
  } catch (err) {
    if (isMissingSchemaError(err)) return [];
    throw err;
  }
}

/**
 * Pendências de comprovante de pedido da Ka (grupo interno). O pedido mora
 * no banco da Ka: aqui só aparece o aviso, com o retrato salvo. Sem a
 * tabela de retrato, nenhuma.
 */
async function listOpenKaProofHolds(): Promise<PaymentHoldItem[]> {
  try {
    const rows = (await queryHoldRows((statement) =>
      `SELECT h.order_id, h.amount, h.transaction_id, h.other_order_id, h.other_order_number,
              h.other_seller_name, h.message, h.source, h.created_at,
              ${statement.status} AS statement_status,
              ${statement.day} AS statement_day,
              ${statement.time} AS statement_time,
              x.order_number, x.client_name, x.order_created_at
       FROM order_payment_holds h
       JOIN whatsapp_proof_external_orders x ON x.order_ref = h.order_id
       WHERE h.status = 'held' AND h.order_id LIKE 'ka:%'
       ORDER BY h.created_at DESC
       LIMIT 200`,
    )).filter(visibleHoldRow).slice(0, 50);
    return rows.map((row) => {
      const statementDates = holdStatementDates(row);
      return {
        orderId: text(row.order_id),
        store: "ka" as const,
        orderNumber: row.order_number == null ? null : text(row.order_number),
        clientName: text(row.client_name) || null,
        sellerCode: null,
        sellerName: null,
        amount: row.amount == null ? null : text(row.amount),
        transactionId: text(row.transaction_id) || null,
        otherOrderId: text(row.other_order_id) || null,
        otherOrderNumber: text(row.other_order_number) || null,
        otherSellerName: text(row.other_seller_name) || null,
        message: text(row.message) || null,
        source: text(row.source) || null,
        orderStatus: null,
        orderTotal: null,
        statementStatus: text(row.statement_status) || null,
        orderCreatedAt: isoFromDb(row.order_created_at),
        statementPostedDate: statementDates.day,
        statementPostedTime: statementDates.time,
        createdAt: row.created_at == null ? null : new Date(String(row.created_at)).toISOString(),
      };
    });
  } catch (err) {
    if (isMissingSchemaError(err)) return [];
    throw err;
  }
}

/**
 * Fecha o aviso de comprovante de um pedido da Ka. Só mexe em pendência
 * "ka:<id>": não marca nada como pago (o pagamento da Ka é no painel da Ka).
 * Devolve quantas pendências fechou.
 */
export async function dismissKaProofHold(orderRef: string, dismissedBy: string): Promise<number> {
  const ref = String(orderRef || "").trim();
  if (!/^ka:[^\s]{1,250}$/.test(ref)) return 0;
  try {
    const [result] = await pool.query(
      `UPDATE order_payment_holds
       SET status = 'released', released_at = CURRENT_TIMESTAMP, released_by = ?
       WHERE order_id = ? AND status = 'held' AND order_id LIKE 'ka:%'`,
      [String(dismissedBy || "admin").slice(0, 255), ref],
    );
    return Number((result as { affectedRows?: number })?.affectedRows || 0);
  } catch (err) {
    if (isMissingSchemaError(err)) return 0;
    throw err;
  }
}

export async function readOpenHoldAmount(orderId: string): Promise<string | null> {
  try {
    const rows = await queryRows(
      `SELECT amount FROM order_payment_holds WHERE order_id = ? AND status = 'held' ORDER BY created_at DESC LIMIT 1`,
      [orderId],
    );
    const amount = text(rows[0]?.amount);
    return amount || null;
  } catch (err) {
    if (isMissingSchemaError(err)) return null;
    throw err;
  }
}

export async function releasePaymentHold(orderId: string, releasedBy: string): Promise<void> {
  try {
    await pool.query(
      `UPDATE order_payment_holds
       SET status = 'released', released_at = CURRENT_TIMESTAMP, released_by = ?
       WHERE order_id = ? AND status = 'held'`,
      [releasedBy.slice(0, 255), orderId],
    );
  } catch (err) {
    if (isMissingSchemaError(err)) return;
    throw err;
  }
}

type PaidWriter = {
  update: typeof db.update;
};

/**
 * Confere de novo com as linhas travadas e, se for o caso, marca pago
 * na mesma transação. PIX já pago não é reaberto: o UPDATE exige status
 * ainda em aberto. Só segurar ou comprovante repetido impedem o PIX.
 * Deadlock tenta de novo; se a trava não fechar, confere sem trava antes de marcar.
 */
export async function settlePixAgainstDuplicate(input: {
  orderId: string;
  amount?: number | string | null;
  transactionId?: string | null;
  orderTotal?: number | string | null;
  existingPaidAmount?: number | string | null;
  markPaid: (tx: PaidWriter, paidAmount: string | null) => Promise<number>;
}): Promise<{ held: boolean; applied: boolean; message: string }> {
  const paidAmount = paidAmountForConfirmedPix({
    gatewayAmount: input.amount,
    orderTotal: input.orderTotal,
    existingPaidAmount: input.existingPaidAmount,
  });
  const holdPix = async (decision: DuplicateDecision) => {
    await savePaymentHold({
      orderId: input.orderId,
      amount: paidAmount,
      transactionId: input.transactionId || null,
      decision,
    });
    const detail = [
      decision.message,
      paidAmount ? `Valor recebido: R$ ${paidAmount}.` : "",
      input.transactionId ? `Transação: ${input.transactionId}.` : "",
    ].filter(Boolean).join(" ");
    await recordOrderActivity({
      orderId: input.orderId,
      type: "status",
      label: "PIX segurado",
      actorType: "webhook",
      actorName: "PIX",
      detail,
    });
    console.warn("[PIX] pagamento segurado por outro pedido do mesmo cliente", { orderId: input.orderId });
    return { held: true, applied: false, message: decision.message };
  };

  type LockedOutcome = { stop: DuplicateDecision } | { applied: boolean };
  let outcome: LockedOutcome | null = null;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= PIX_LOCK_ATTEMPTS && !outcome; attempt += 1) {
    try {
      outcome = await db.transaction(async (tx): Promise<LockedOutcome> => {
        const decision = await recheckDuplicateLocked(tx, { orderId: input.orderId, actor: "pix" });
        if (decision && isPixStopOutcome(decision)) return { stop: decision };
        // Pedido filho, cancelado ou sem conflito: o PIX confirmado segue como antes.
        // O UPDATE de markPaid já recusa pedido pago ou concluído.
        const affected = await input.markPaid(tx, paidAmount);
        return { applied: affected === 1 };
      });
    } catch (err) {
      lastError = err;
      if (!isLockContentionError(err) || attempt === PIX_LOCK_ATTEMPTS) break;
      await sleep(PIX_LOCK_RETRY_MS * attempt);
    }
  }
  if (outcome) {
    // A pendência e a atividade gravam depois do commit, fora das linhas travadas.
    if ("stop" in outcome) return await holdPix(outcome.stop);
    return { held: false, applied: outcome.applied, message: "" };
  }

  // A checagem travada falhou. Ainda assim, não marca pago sem olhar o outro pedido.
  console.error("[PIX] checagem travada de pedido duplicado falhou; conferindo sem trava", {
    orderId: input.orderId,
    code: (lastError as { code?: string } | null)?.code || null,
  });
  let fallback: DuplicateDecision | null = null;
  try {
    fallback = await loadDuplicateDecision({ orderId: input.orderId, actor: "pix" });
  } catch {
    console.error("[PIX] checagem de pedido duplicado falhou; a confirmação segue", { orderId: input.orderId });
  }
  if (fallback && isPixStopOutcome(fallback)) return await holdPix(fallback);
  const affected = await input.markPaid(db, paidAmount);
  return { held: false, applied: affected === 1, message: "" };
}

const PIX_LOCK_ATTEMPTS = 3;
const PIX_LOCK_RETRY_MS = 150;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function duplicateErrorCode(decision: DuplicateDecision): string | undefined {
  if (decision.outcome === "hold") return "DUPLICATE_PAYMENT_HOLD";
  if (decision.outcome === "block_same_proof") return "DUPLICATE_PROOF";
  return undefined;
}
