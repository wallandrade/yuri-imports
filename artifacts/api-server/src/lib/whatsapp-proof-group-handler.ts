import crypto from "crypto";
import { pool } from "@workspace/db";
import { isMissingSchemaError } from "./admin-user-access";
import { recordPaymentProofHash } from "./duplicate-order-payment-store";
import { recordOrderActivity } from "./order-activity";
import { phoneDigits, phonesMatch } from "./whatsapp-group-moderation";
import { registerProofStatementCheck } from "./whatsapp-statement-store";
import { sendZapiMessage } from "./zapi-client";
import {
  PROOF_GROUP_SOURCE,
  proofGroupChatId,
  proofGroupConfig,
  proofNotAwaitingPaymentMessage,
  proofReceivedMessage,
  readProofInbound,
  type ProofGroupConfig,
} from "./whatsapp-proof-group";

/**
 * Lado com banco do ramo de comprovantes do grupo interno.
 * Separado de whatsapp-proof-group.ts (só parsing/config, sem banco) no
 * mesmo padrão de duplicate-order-payment.ts x duplicate-order-payment-store.ts.
 * Registra a pendência e devolve o resultado. NUNCA marca pedido como pago.
 */

export const PROOF_GROUP_MEDIA_MAX_BYTES = 15 * 1024 * 1024;
const PROOF_GROUP_DOWNLOAD_TIMEOUT_MS = 20000;

/** Status de pedido que ainda espera o primeiro pagamento. */
export const PROOF_AWAITING_PAYMENT_STATUSES = ["pending", "awaiting_payment"] as const;

export type ProofGroupResult = {
  handled: boolean;
  ok?: boolean;
  skipped?: boolean;
  reason?: string;
  orderNumber?: number | null;
  sha256?: string;
};

async function downloadMedia(url: string): Promise<Buffer> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROOF_GROUP_DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`media_http_${response.status}`);
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > PROOF_GROUP_MEDIA_MAX_BYTES) throw new Error("media_too_large");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > PROOF_GROUP_MEDIA_MAX_BYTES) throw new Error("media_too_large");
    if (buffer.length === 0) throw new Error("media_empty");
    return buffer;
  } finally {
    clearTimeout(timeout);
  }
}

type ProofOrderRow = { id: string; orderNumber: number; status: string };

async function findOrderByNumber(orderNumber: number): Promise<ProofOrderRow | null> {
  const [rows] = await pool.query(
    `SELECT id, order_number, status FROM orders WHERE order_number = ? LIMIT 1`,
    [orderNumber],
  );
  const list = Array.isArray(rows) ? rows as Array<Record<string, unknown>> : [];
  const row = list[0];
  if (!row) return null;
  return {
    id: String(row.id || ""),
    orderNumber: Number(row.order_number),
    status: String(row.status || ""),
  };
}

async function findProofHashOwner(sha256: string): Promise<{ orderId: string; orderNumber: number | null } | null> {
  try {
    const [rows] = await pool.query(
      `SELECT h.order_id AS order_id, o.order_number AS order_number
       FROM order_payment_proof_hashes h
       LEFT JOIN orders o ON o.id = h.order_id
       WHERE h.sha256 = ?
       LIMIT 1`,
      [sha256],
    );
    const list = Array.isArray(rows) ? rows as Array<Record<string, unknown>> : [];
    const row = list[0];
    if (!row) return null;
    return {
      orderId: String(row.order_id || ""),
      orderNumber: row.order_number == null ? null : Number(row.order_number),
    };
  } catch (err) {
    if (isMissingSchemaError(err)) return null;
    throw err;
  }
}

type HoldInsertResult = "inserted" | "already_open" | "missing_table";

async function insertProofHold(input: {
  orderId: string;
  otherOrderId: string | null;
  otherOrderNumber: number | null;
  message: string;
}): Promise<HoldInsertResult> {
  try {
    await pool.query(
      `INSERT INTO order_payment_holds
        (id, order_id, status, source, amount, transaction_id, other_order_id, other_order_number, other_seller_name, message)
       VALUES (?, ?, 'held', ?, NULL, NULL, ?, ?, NULL, ?)`,
      [
        crypto.randomBytes(16).toString("hex"),
        input.orderId,
        PROOF_GROUP_SOURCE,
        input.otherOrderId,
        input.otherOrderNumber == null ? null : String(input.otherOrderNumber),
        input.message.slice(0, 2000),
      ],
    );
    return "inserted";
  } catch (err) {
    if (isMissingSchemaError(err)) return "missing_table";
    const record = err as { code?: string; message?: string };
    // open_order_id é único: já existe uma pendência aberta pra este pedido.
    if (record.code === "ER_DUP_ENTRY" || /duplicate/i.test(String(record.message || ""))) return "already_open";
    throw err;
  }
}

function proofLog(event: Record<string, unknown>): void {
  console.log("[WhatsApp comprovantes]", JSON.stringify(event));
}

/**
 * Trata um comprovante do grupo interno. Registra pendência e devolve o
 * resultado da conferência. Nunca marca pedido como pago.
 */
export async function handleProofGroupInbound(
  body: unknown,
  config: ProofGroupConfig | null = proofGroupConfig(),
): Promise<ProofGroupResult> {
  if (!config) return { handled: false, skipped: true, reason: "not_configured" };
  const inbound = readProofInbound(body);
  if (!inbound || inbound.groupId !== config.groupId) {
    return { handled: false, skipped: true, reason: "not_proof_group" };
  }
  if (!config.allowedSenders.some((phone) => phonesMatch(phone, inbound.senderPhone))) {
    proofLog({ result: "sender_not_allowed", sender: phoneDigits(inbound.senderPhone), groupTail: inbound.groupId.slice(-6) });
    return { handled: false, skipped: true, reason: "sender_not_allowed" };
  }
  if (inbound.orderNumber == null) {
    proofLog({ result: "missing_order_number", sender: phoneDigits(inbound.senderPhone), messageId: inbound.messageId });
    return { handled: false, skipped: true, reason: "missing_order_number" };
  }

  const orderNumber = inbound.orderNumber;
  let media: Buffer;
  try {
    media = await downloadMedia(inbound.mediaUrl);
  } catch (err) {
    proofLog({
      result: "media_download_failed",
      orderNumber,
      sender: phoneDigits(inbound.senderPhone),
      messageId: inbound.messageId,
      error: err instanceof Error ? err.message : "unknown",
    });
    return { handled: true, ok: false, reason: "media_download_failed", orderNumber };
  }
  const sha256 = crypto.createHash("sha256").update(media).digest("hex");

  const order = await findOrderByNumber(orderNumber);
  if (!order) {
    // Sem pedido não há onde pendurar o hold (order_id é obrigatório nas
    // duas tabelas). Fica só no log estruturado pro Wallace investigar.
    proofLog({
      result: "order_not_found",
      orderNumber,
      sha256,
      sender: phoneDigits(inbound.senderPhone),
      senderName: inbound.senderName,
      messageId: inbound.messageId,
      mediaKind: inbound.mediaKind,
      mimeType: inbound.mimeType,
      mediaBytes: media.length,
    });
    return { handled: true, ok: false, reason: "order_not_found", orderNumber, sha256 };
  }

  const owner = await findProofHashOwner(sha256);
  const duplicate = Boolean(owner && owner.orderId !== order.id);
  const awaitingPayment = (PROOF_AWAITING_PAYMENT_STATUSES as readonly string[]).includes(order.status);

  let reason: string;
  let message: string;
  if (duplicate) {
    reason = "duplicate_proof";
    message = `Comprovante duplicado: a mesma imagem já foi registrada no pedido #${owner?.orderNumber ?? "?"} (outra vendedora/loja). Segurado aguardando a decisão do Wallace. Hash ${sha256.slice(0, 12)}…`;
  } else if (!awaitingPayment) {
    reason = "order_not_awaiting_payment";
    message = `Comprovante recebido no grupo interno, mas o pedido #${orderNumber} não está aguardando pagamento (status atual: ${order.status}). Aguardando conferência do Wallace. Hash ${sha256.slice(0, 12)}…`;
  } else {
    reason = "pending_approval";
    message = `Comprovante recebido no grupo interno (WhatsApp) pro pedido #${orderNumber}. Aguardando conferência e aprovação do Wallace — valor e pagador conferidos na aprovação (sem OCR nesta versão). Hash ${sha256.slice(0, 12)}…`;
  }

  if (!duplicate) {
    await recordPaymentProofHash(order.id, sha256, PROOF_GROUP_SOURCE);
  }

  const hold = await insertProofHold({
    orderId: order.id,
    otherOrderId: duplicate ? owner?.orderId ?? null : null,
    otherOrderNumber: duplicate ? owner?.orderNumber ?? null : null,
    message: `${message} Remetente: ${inbound.senderName || "?"} (${phoneDigits(inbound.senderPhone)}). Mensagem: ${inbound.messageId || "?"}.`,
  });

  if (hold === "inserted") {
    await recordOrderActivity({
      orderId: order.id,
      type: "status",
      label: duplicate ? "Comprovante duplicado segurado" : "Comprovante no grupo (pendente)",
      actorType: "webhook",
      actorName: inbound.senderName || phoneDigits(inbound.senderPhone),
      detail: message,
    }).catch(() => undefined);
  }

  // v2: registra a conferência com os extratos que o Wallace manda no
  // grupo e já tenta casar o Pix com a base acumulada. Sem as tabelas da
  // migration de extratos, é no-op. Nunca confirma pagamento.
  let statementStatus: "matched" | "needs_review" | "awaiting_statement" | "unavailable" | null = null;
  if (hold === "inserted" && reason === "pending_approval") {
    const statement = await registerProofStatementCheck({
      orderId: order.id,
      orderNumber,
      proofSha256: sha256,
    }).catch(() => ({ status: "unavailable" as const }));
    statementStatus = statement.status;
    proofLog({ result: "statement_check", orderNumber, statement: statement.status });
  }

  proofLog({
    result: reason,
    hold,
    orderNumber,
    orderId: order.id,
    orderStatus: order.status,
    sha256,
    sender: phoneDigits(inbound.senderPhone),
    senderName: inbound.senderName,
    messageId: inbound.messageId,
    mediaKind: inbound.mediaKind,
    mimeType: inbound.mimeType,
    mediaBytes: media.length,
  });

  if (hold === "missing_table") {
    return { handled: true, ok: false, reason: "proof_tables_missing", orderNumber, sha256 };
  }
  if (hold === "already_open") {
    return { handled: true, ok: false, reason: "hold_already_open", orderNumber, sha256 };
  }

  // Etapa 1 no grupo (só com a flag ligada): o comprovante casou com o
  // pedido na Yuri. Se o extrato já decidiu na chegada (casou, ou ficou
  // pra conferência manual), a loja de extratos avisou na transição e
  // aqui não repete. Nenhuma das mensagens confirma pagamento.
  if (
    config.replyEnabled &&
    reason === "pending_approval" &&
    statementStatus !== "matched" &&
    statementStatus !== "needs_review"
  ) {
    const destination = proofGroupChatId(config);
    const sent = await sendZapiMessage({
      instance: "main",
      phone: destination,
      kind: "text",
      message: proofReceivedMessage(orderNumber),
    }).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : "send_threw" }));
    proofLog({
      result: "group_reply",
      orderNumber,
      stage: "received",
      sent: sent.ok,
      destination,
      ...(sent.ok ? {} : { error: sent.error ?? "unknown" }),
    });
  }

  // Pedido fora de "aguardando pagamento" (só com a flag ligada): o
  // comprovante fica registrado pra conferência do Wallace e o grupo
  // recebe um aviso conforme o status — "já estava pago ✅" só pra pedido
  // pago de fato (paid/completed); cancelado e outros status ganham aviso
  // próprio. Nenhum diz que este comprovante pagou o pedido.
  if (config.replyEnabled && reason === "order_not_awaiting_payment") {
    const destination = proofGroupChatId(config);
    const sent = await sendZapiMessage({
      instance: "main",
      phone: destination,
      kind: "text",
      message: proofNotAwaitingPaymentMessage(orderNumber, order.status),
    }).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : "send_threw" }));
    proofLog({
      result: "group_reply",
      orderNumber,
      stage: "not_awaiting_payment",
      orderStatus: order.status,
      sent: sent.ok,
      destination,
      ...(sent.ok ? {} : { error: sent.error ?? "unknown" }),
    });
  }

  return { handled: true, ok: true, reason, orderNumber, sha256 };
}
