import { pool } from "@workspace/db";
import { isMissingSchemaError } from "./admin-user-access";
import { kaLabelPeerBaseUrl, kaLabelSyncToken } from "./ka-label-stock";
import { KA_ORDER_REF_PREFIX, kaOrderRef } from "./whatsapp-proof-group";

/**
 * Pedido da Ka pro grupo de comprovantes.
 *
 * A API da Yuri consulta a da Ka pelo número do pedido, pelo mesmo canal
 * (e o mesmo token) que já liga as duas lojas na fila de baixa de estoque:
 * LABEL_STOCK_PEER_BASE_URL + LABEL_STOCK_SYNC_TOKEN. A Ka devolve só o
 * necessário pra conferência: id, número, status, total, nome do cliente e
 * data. Nada aqui escreve na Ka nem marca pedido como pago.
 *
 * O retrato do pedido fica na tabela whatsapp_proof_external_orders (banco
 * da Yuri), com a referência "ka:<id>", pra base de hashes, as pendências
 * e o casamento com extrato tratarem as duas lojas juntas.
 */

const TIMEOUT_MS = 10000;

export const EXTERNAL_PROOF_ORDERS_TABLE = "whatsapp_proof_external_orders";

export type KaProofOrder = {
  id: string;
  orderNumber: number;
  status: string;
  total: number;
  clientName: string | null;
  createdAt: string | null;
};

export type KaProofOrderLookup =
  | { status: "found"; order: KaProofOrder }
  | { status: "not_found" }
  | { status: "unavailable"; reason: string };

export function kaProofPeerConfigured(): boolean {
  return Boolean(kaLabelPeerBaseUrl() && kaLabelSyncToken());
}

export function kaProofOrderUrl(baseUrl: string, orderNumber: number): string {
  return `${baseUrl.replace(/\/+$/, "")}/api/integrations/proof-orders/${encodeURIComponent(String(orderNumber))}`;
}

function isoOrNull(value: unknown): string | null {
  if (value == null || value === "") return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Lê a resposta da Ka. Só aceita pedido com id e o mesmo número que foi pedido. */
export function parseKaProofOrder(body: unknown, expectedNumber: number): KaProofOrder | null {
  if (!body || typeof body !== "object") return null;
  const raw = (body as { order?: unknown }).order;
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = String(row.id ?? "").trim();
  const orderNumber = Number(row.orderNumber);
  const total = Number(row.total);
  if (!id || id.length > 200) return null;
  if (!Number.isSafeInteger(orderNumber) || orderNumber !== expectedNumber) return null;
  if (!Number.isFinite(total) || total < 0) return null;
  const clientName = row.clientName == null ? null : String(row.clientName).slice(0, 255);
  return {
    id,
    orderNumber,
    status: String(row.status ?? "").trim().slice(0, 50),
    total,
    clientName: clientName && clientName.trim() ? clientName : null,
    createdAt: isoOrNull(row.createdAt),
  };
}

/** Consulta o pedido na Ka. Nunca lança: falha vira "unavailable". */
export async function fetchKaProofOrder(
  orderNumber: number,
  fetchImpl: typeof fetch = fetch,
): Promise<KaProofOrderLookup> {
  const baseUrl = kaLabelPeerBaseUrl();
  const token = kaLabelSyncToken();
  if (!baseUrl || !token) return { status: "unavailable", reason: "ka_peer_not_configured" };
  if (!Number.isSafeInteger(orderNumber) || orderNumber <= 0) return { status: "not_found" };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl(kaProofOrderUrl(baseUrl, orderNumber), {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (response.status === 404) return { status: "not_found" };
    if (!response.ok) return { status: "unavailable", reason: `ka_http_${response.status}` };
    const order = parseKaProofOrder(await response.json(), orderNumber);
    if (!order) return { status: "unavailable", reason: "ka_bad_response" };
    return { status: "found", order };
  } catch (err) {
    return { status: "unavailable", reason: err instanceof Error ? err.message.slice(0, 80) : "ka_fetch_failed" };
  } finally {
    clearTimeout(timeout);
  }
}

/** Guarda (ou atualiza) o retrato do pedido da Ka. Sem a tabela, devolve false. */
export async function saveKaProofOrderSnapshot(order: KaProofOrder): Promise<boolean> {
  try {
    await pool.query(
      `INSERT INTO whatsapp_proof_external_orders
        (order_ref, store, external_order_id, order_number, status, total, client_name, order_created_at)
       VALUES (?, 'ka', ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         order_number = VALUES(order_number),
         status = VALUES(status),
         total = VALUES(total),
         client_name = VALUES(client_name),
         order_created_at = COALESCE(VALUES(order_created_at), order_created_at)`,
      [
        kaOrderRef(order.id),
        order.id,
        order.orderNumber,
        order.status,
        order.total.toFixed(2),
        order.clientName,
        order.createdAt ? new Date(order.createdAt) : null,
      ],
    );
    return true;
  } catch (err) {
    if (isMissingSchemaError(err)) return false;
    throw err;
  }
}

export type ExternalProofOrder = {
  orderRef: string;
  orderNumber: number | null;
  status: string;
  totalCents: number;
  clientName: string | null;
  createdAt: string | null;
};

/** Retrato salvo de um pedido externo ("ka:<id>"), ou null. */
export async function loadExternalProofOrder(orderRef: string): Promise<ExternalProofOrder | null> {
  if (!String(orderRef || "").startsWith(KA_ORDER_REF_PREFIX)) return null;
  try {
    const [rows] = await pool.query(
      `SELECT order_ref, order_number, status, total, client_name, order_created_at
       FROM whatsapp_proof_external_orders WHERE order_ref = ? LIMIT 1`,
      [orderRef],
    );
    const row = (Array.isArray(rows) ? rows as Array<Record<string, unknown>> : [])[0];
    if (!row) return null;
    const total = Number(row.total);
    return {
      orderRef: String(row.order_ref || ""),
      orderNumber: row.order_number == null ? null : Number(row.order_number),
      status: String(row.status || ""),
      totalCents: Number.isFinite(total) ? Math.round(total * 100) : 0,
      clientName: row.client_name == null ? null : String(row.client_name),
      createdAt: isoOrNull(row.order_created_at instanceof Date ? row.order_created_at.toISOString() : row.order_created_at),
    };
  } catch (err) {
    if (isMissingSchemaError(err)) return null;
    throw err;
  }
}
