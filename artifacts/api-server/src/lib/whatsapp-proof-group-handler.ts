import crypto from "crypto";
import { pool } from "@workspace/db";
import { isMissingSchemaError } from "./admin-user-access";
import { recordPaymentProofHash } from "./duplicate-order-payment-store";
import {
  fetchKaProofOrder,
  kaProofPeerConfigured,
  loadExternalProofOrder,
  saveKaProofOrderSnapshot,
  type KaProofOrderLookup,
} from "./ka-proof-orders";
import { recordOrderActivity } from "./order-activity";
import { phoneDigits } from "./whatsapp-group-moderation";
import { registerProofStatementCheck } from "./whatsapp-statement-store";
import { sendZapiMessage } from "./zapi-client";
import {
  PROOF_GROUP_SOURCE,
  isKaOrderRef,
  isProofSenderAllowed,
  kaOrderRef,
  proofGroupChatId,
  proofGroupConfig,
  proofNotAwaitingPaymentMessage,
  proofOrderLabel,
  proofReceivedMessage,
  readProofInbound,
  resolveProofStore,
  type ProofGroupConfig,
  type ProofStore,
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
  store?: ProofStore;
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

export type ProofOrderRow = { id: string; orderNumber: number; status: string };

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

type ProofHashOwner = { orderId: string; orderNumber: number | null; store: ProofStore };

/**
 * Outro pedido (de qualquer loja) que já tem a mesma imagem registrada.
 * Pedido da Ka aparece como "ka:<id>"; o número vem do retrato salvo.
 */
async function findProofHashOwner(sha256: string, currentOrderRef: string): Promise<ProofHashOwner | null> {
  let orderId: string;
  try {
    const [rows] = await pool.query(
      `SELECT order_id FROM order_payment_proof_hashes
       WHERE sha256 = ? AND order_id <> ?
       ORDER BY created_at ASC
       LIMIT 1`,
      [sha256, currentOrderRef],
    );
    const list = Array.isArray(rows) ? rows as Array<Record<string, unknown>> : [];
    const row = list[0];
    if (!row) return null;
    orderId = String(row.order_id || "");
  } catch (err) {
    if (isMissingSchemaError(err)) return null;
    throw err;
  }
  if (isKaOrderRef(orderId)) {
    const external = await loadExternalProofOrder(orderId).catch(() => null);
    return { orderId, orderNumber: external?.orderNumber ?? null, store: "ka" };
  }
  const [rows] = await pool.query(`SELECT order_number FROM orders WHERE id = ? LIMIT 1`, [orderId]);
  const row = (Array.isArray(rows) ? rows as Array<Record<string, unknown>> : [])[0];
  return {
    orderId,
    orderNumber: row?.order_number == null ? null : Number(row.order_number),
    store: "yuri",
  };
}

/** Pedido-alvo do comprovante, já na loja certa. orderRef = id na Yuri ou "ka:<id>". */
type ProofTarget = {
  store: ProofStore;
  orderRef: string;
  orderNumber: number;
  status: string;
  /** Aviso pro Wallace na pendência (ex.: a outra loja também tem esse número). */
  note: string | null;
};

type TargetResult =
  | { kind: "found"; target: ProofTarget }
  | { kind: "not_found"; store: ProofStore }
  | { kind: "ka_unavailable"; reason: string }
  | { kind: "tables_missing" };

export type ProofTargetDeps = {
  findYuriOrder: (orderNumber: number) => Promise<ProofOrderRow | null>;
  fetchKa: (orderNumber: number) => Promise<KaProofOrderLookup>;
  saveKaSnapshot: typeof saveKaProofOrderSnapshot;
  kaConfigured: () => boolean;
};

const defaultTargetDeps: ProofTargetDeps = {
  findYuriOrder: findOrderByNumber,
  fetchKa: (orderNumber) => fetchKaProofOrder(orderNumber),
  saveKaSnapshot: saveKaProofOrderSnapshot,
  kaConfigured: kaProofPeerConfigured,
};

async function kaTarget(lookup: KaProofOrderLookup, note: string | null, deps: ProofTargetDeps): Promise<TargetResult | null> {
  if (lookup.status !== "found") return null;
  if (!(await deps.saveKaSnapshot(lookup.order))) return { kind: "tables_missing" };
  return {
    kind: "found",
    target: {
      store: "ka",
      orderRef: kaOrderRef(lookup.order.id),
      orderNumber: lookup.order.orderNumber,
      status: lookup.order.status,
      note,
    },
  };
}

/**
 * Acha o pedido na loja do comprovante. Loja explícita (legenda ou
 * vendedora da Ka) nunca troca. Na regra de antes (Yuri por padrão), só
 * cai pra Ka quando o número não existe na Yuri; se existe nas duas, fica
 * na Yuri com um aviso na pendência.
 */
async function resolveProofTarget(
  inbound: { orderNumber: number; storeHint: ProofStore | null; senderPhone: string },
  config: Pick<ProofGroupConfig, "kaSenders">,
  deps: ProofTargetDeps = defaultTargetDeps,
): Promise<TargetResult> {
  const decision = resolveProofStore(inbound, config);
  const orderNumber = inbound.orderNumber;
  if (decision.store === "ka") {
    const lookup = await deps.fetchKa(orderNumber);
    if (lookup.status === "unavailable") return { kind: "ka_unavailable", reason: lookup.reason };
    if (lookup.status === "not_found") return { kind: "not_found", store: "ka" };
    return (await kaTarget(lookup, null, deps))!;
  }

  const order = await deps.findYuriOrder(orderNumber);
  const kaChecked = decision.source === "default" && deps.kaConfigured();
  if (!order) {
    if (!kaChecked) return { kind: "not_found", store: "yuri" };
    const lookup = await deps.fetchKa(orderNumber);
    const ka = await kaTarget(
      lookup,
      `Loja: não veio na legenda e o número não existe na Yuri; achado na Ka.`,
      deps,
    );
    return ka ?? { kind: "not_found", store: "yuri" };
  }
  let note: string | null = null;
  if (kaChecked) {
    const lookup = await deps.fetchKa(orderNumber);
    if (lookup.status === "found") {
      note = `Atenção: a Ka também tem um pedido #${orderNumber}. Se este comprovante for da Ka, mande de novo com "ka" na legenda.`;
    }
  }
  return {
    kind: "found",
    target: { store: "yuri", orderRef: order.id, orderNumber: order.orderNumber, status: order.status, note },
  };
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
  if (!isProofSenderAllowed(config, inbound.senderPhone)) {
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

  const resolved = await resolveProofTarget(
    { orderNumber, storeHint: inbound.storeHint, senderPhone: inbound.senderPhone },
    config,
  );
  if (resolved.kind !== "found") {
    // Sem pedido não há onde pendurar o hold (order_id é obrigatório nas
    // duas tabelas). Fica só no log estruturado pro Wallace investigar.
    const reason =
      resolved.kind === "not_found" ? "order_not_found"
      : resolved.kind === "ka_unavailable" ? "ka_lookup_unavailable"
      : "proof_tables_missing";
    proofLog({
      result: reason,
      store: resolved.kind === "not_found" ? resolved.store : "ka",
      ...(resolved.kind === "ka_unavailable" ? { error: resolved.reason } : {}),
      orderNumber,
      sha256,
      sender: phoneDigits(inbound.senderPhone),
      senderName: inbound.senderName,
      messageId: inbound.messageId,
      mediaKind: inbound.mediaKind,
      mimeType: inbound.mimeType,
      mediaBytes: media.length,
    });
    return { handled: true, ok: false, reason, orderNumber, sha256 };
  }

  const target = resolved.target;
  const store = target.store;
  const orderLabel = proofOrderLabel(orderNumber, store);
  const owner = await findProofHashOwner(sha256, target.orderRef);
  const duplicate = Boolean(owner);
  const awaitingPayment = (PROOF_AWAITING_PAYMENT_STATUSES as readonly string[]).includes(target.status);

  let reason: string;
  let message: string;
  if (duplicate) {
    reason = "duplicate_proof";
    const ownerLabel = `${owner?.store === "ka" ? "Ka" : "Yuri"} #${owner?.orderNumber ?? "?"}`;
    message = `Comprovante duplicado: a mesma imagem já foi registrada no pedido ${ownerLabel} (outra vendedora/loja). Segurado aguardando a decisão do Wallace. Hash ${sha256.slice(0, 12)}…`;
  } else if (!awaitingPayment) {
    reason = "order_not_awaiting_payment";
    message = `Comprovante recebido no grupo interno, mas o pedido ${orderLabel} não está aguardando pagamento (status atual: ${target.status}). Aguardando conferência do Wallace. Hash ${sha256.slice(0, 12)}…`;
  } else {
    reason = "pending_approval";
    message = `Comprovante recebido no grupo interno (WhatsApp) pro pedido ${orderLabel}. Aguardando conferência e aprovação do Wallace — valor e pagador conferidos na aprovação (sem OCR nesta versão). Hash ${sha256.slice(0, 12)}…`;
  }
  if (target.note) message = `${message} ${target.note}`;

  if (!duplicate) {
    await recordPaymentProofHash(target.orderRef, sha256, PROOF_GROUP_SOURCE);
  }

  const hold = await insertProofHold({
    orderId: target.orderRef,
    otherOrderId: duplicate ? owner?.orderId ?? null : null,
    otherOrderNumber: duplicate ? owner?.orderNumber ?? null : null,
    message: `${message} Remetente: ${inbound.senderName || "?"} (${phoneDigits(inbound.senderPhone)}). Mensagem: ${inbound.messageId || "?"}.`,
  });

  // Atividade só existe pra pedido da Yuri (o da Ka mora no banco da Ka).
  if (hold === "inserted" && store === "yuri") {
    await recordOrderActivity({
      orderId: target.orderRef,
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
  // Vale também pra pedido que já não aguarda pagamento (ex.: já pago):
  // o card só aparece no admin depois que o extrato for lido e não
  // confirmar o Pix. Comprovante repetido não entra aqui: aparece na hora.
  let statementStatus: "matched" | "needs_review" | "awaiting_statement" | "unavailable" | null = null;
  if (hold === "inserted" && (reason === "pending_approval" || reason === "order_not_awaiting_payment")) {
    const statement = await registerProofStatementCheck({
      orderId: target.orderRef,
      orderNumber,
      proofSha256: sha256,
    }).catch(() => ({ status: "unavailable" as const }));
    statementStatus = statement.status;
    proofLog({ result: "statement_check", store, orderNumber, statement: statement.status });
  }

  proofLog({
    result: reason,
    hold,
    store,
    orderNumber,
    orderId: target.orderRef,
    orderStatus: target.status,
    sha256,
    sender: phoneDigits(inbound.senderPhone),
    senderName: inbound.senderName,
    messageId: inbound.messageId,
    mediaKind: inbound.mediaKind,
    mimeType: inbound.mimeType,
    mediaBytes: media.length,
  });

  if (hold === "missing_table") {
    return { handled: true, ok: false, reason: "proof_tables_missing", orderNumber, sha256, store };
  }
  if (hold === "already_open") {
    return { handled: true, ok: false, reason: "hold_already_open", orderNumber, sha256, store };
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
      message: proofReceivedMessage(orderNumber, store),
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
      message: proofNotAwaitingPaymentMessage(orderNumber, target.status, store),
    }).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : "send_threw" }));
    proofLog({
      result: "group_reply",
      orderNumber,
      stage: "not_awaiting_payment",
      orderStatus: target.status,
      sent: sent.ok,
      destination,
      ...(sent.ok ? {} : { error: sent.error ?? "unknown" }),
    });
  }

  return { handled: true, ok: true, reason, orderNumber, sha256, store };
}

/** Só pra teste: a decisão de loja/pedido com a consulta à Ka trocável. */
export const __testing = { resolveProofTarget };
