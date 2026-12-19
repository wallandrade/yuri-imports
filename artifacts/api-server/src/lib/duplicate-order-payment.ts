import { createHash } from "crypto";

/**
 * Dois pedidos do mesmo cliente, vendedoras diferentes.
 *
 * A vendedora de confiança marca pago na hora. A limitada só pré-confirma;
 * o pedido dela fica pago na aprovação do admin principal. PIX antigo, sem
 * outro pedido pago ou pré-confirmado, continua confirmando.
 *
 * O segundo não vira pago sozinho. Não cancela nenhum dos dois. Comissão só
 * no que realmente ficou pago, e o primeiro pago leva a dela. A pré-confirmação
 * não conta. Comprovante igual bloqueia a segunda confirmação.
 */

export type DuplicateActor =
  | "trusted_mark_paid"
  | "limited_preconfirm"
  | "primary_approve"
  | "pix"
  | "proof_upload";

/** Pedidos do mesmo cliente só se cruzam dentro desta janela, contada da criação de cada um. */
export const DUPLICATE_ORDER_WINDOW_MS = 48 * 60 * 60 * 1000;

export type DuplicateOrderView = {
  id: string;
  orderNumber: string | number | null;
  sellerCode: string;
  sellerName: string;
  status: string;
  phone: string;
  document: string;
  parentOrderId?: string | null;
  preconfirmed: boolean;
  proofHashes: string[];
  clientName?: string | null;
  total?: string | number | null;
  createdAt?: string | Date | null;
};

export type DuplicateConflict = {
  orderId: string;
  orderNumber: string | number | null;
  sellerCode: string;
  sellerName: string;
  state: "preconfirmed" | "paid";
  clientName: string | null;
  total: string | number | null;
  status: string;
};

export type DuplicateDecision = {
  outcome: "allow" | "warn" | "hold" | "block_same_proof";
  conflicts: DuplicateConflict[];
  /** Comissão da vendedora deste pedido nesta tentativa. Falso enquanto segurado. */
  grantsCommission: boolean;
  /** Esta tentativa muda o pedido para pago. */
  marksPaid: boolean;
  message: string;
};

const PAID = new Set(["paid", "completed"]);
const CANCELLED = new Set(["cancelled", "cancelado", "canceled"]);

export function normalizeCustomerPhone(raw: unknown): string {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.startsWith("55") && digits.length >= 12) digits = digits.slice(2);
  if (digits.startsWith("0") && digits.length >= 11) digits = digits.slice(1);
  if (digits.length < 10 || digits.length > 11) return "";
  return digits;
}

export function normalizeCustomerDocument(raw: unknown): string {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.length !== 11 && digits.length !== 14) return "";
  return digits;
}

export function normalizeSellerCode(raw: unknown): string {
  return String(raw ?? "").trim().toLowerCase();
}

export function paymentProofSha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function duplicateOrderCreatedAt(value: unknown): number | null {
  if (value == null || value === "") return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(time) ? time : null;
}

/**
 * Sem data nos dois lados, a comparação segue (os testes antigos e um pedido sem created_at).
 * Com as duas datas, só entra quem nasceu a até 48 horas do outro.
 */
export function isInsideDuplicateWindow(orderCreatedAt: unknown, otherCreatedAt: unknown): boolean {
  const left = duplicateOrderCreatedAt(orderCreatedAt);
  const right = duplicateOrderCreatedAt(otherCreatedAt);
  if (left == null || right == null) return true;
  return Math.abs(left - right) <= DUPLICATE_ORDER_WINDOW_MS;
}

function sameCustomer(left: DuplicateOrderView, right: DuplicateOrderView): boolean {
  const phoneLeft = normalizeCustomerPhone(left.phone);
  const phoneRight = normalizeCustomerPhone(right.phone);
  if (phoneLeft && phoneLeft === phoneRight) return true;
  const docLeft = normalizeCustomerDocument(left.document);
  const docRight = normalizeCustomerDocument(right.document);
  return Boolean(docLeft && docLeft === docRight);
}

function differentSeller(left: DuplicateOrderView, right: DuplicateOrderView): boolean {
  const a = normalizeSellerCode(left.sellerCode);
  const b = normalizeSellerCode(right.sellerCode);
  return Boolean(a && b && a !== b);
}

function isPaidStatus(status: unknown): boolean {
  return PAID.has(String(status || "").trim().toLowerCase());
}

function isCancelledStatus(status: unknown): boolean {
  return CANCELLED.has(String(status || "").trim().toLowerCase());
}

function orderLabel(order: { orderNumber: string | number | null; id?: string; orderId?: string }): string {
  const number = String(order.orderNumber ?? "").trim();
  if (number) return `#${number}`;
  return String(order.id || order.orderId || "pedido");
}

function sellerLabel(order: { sellerName: string; sellerCode: string }): string {
  const name = String(order.sellerName || "").trim();
  return name || String(order.sellerCode || "").trim() || "vendedora";
}

export function conflictFromOrder(order: DuplicateOrderView, state: "preconfirmed" | "paid"): DuplicateConflict {
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    sellerCode: normalizeSellerCode(order.sellerCode),
    sellerName: sellerLabel(order),
    state,
    clientName: order.clientName ? String(order.clientName) : null,
    total: order.total ?? null,
    status: String(order.status || ""),
  };
}

function joinConflicts(conflicts: DuplicateConflict[]): string {
  return conflicts
    .map((item) => `o pedido ${orderLabel(item)} da vendedora ${item.sellerName} (${item.state === "paid" ? "pago" : "pré-confirmado"})`)
    .join(" e ");
}

function warningMessage(conflicts: DuplicateConflict[]): string {
  if (conflicts.length === 0) return "";
  return `Atenção: o cliente já tem ${joinConflicts(conflicts)}.`;
}

function holdMessage(conflicts: DuplicateConflict[]): string {
  return `${warningMessage(conflicts)} Este pedido fica aguardando o administrador principal e não gera comissão enquanto estiver segurado.`;
}

function proofMessage(owner: DuplicateConflict): string {
  return `Este comprovante já foi usado no pedido ${orderLabel(owner)} da vendedora ${owner.sellerName}. A segunda confirmação foi bloqueada.`;
}

function relevantConflicts(order: DuplicateOrderView, others: DuplicateOrderView[]): DuplicateConflict[] {
  const found: DuplicateConflict[] = [];
  for (const other of others) {
    if (!other || other.id === order.id) continue;
    if (String(other.parentOrderId || "").trim()) continue;
    if (isCancelledStatus(other.status)) continue;
    if (!isInsideDuplicateWindow(order.createdAt, other.createdAt)) continue;
    if (!differentSeller(order, other) || !sameCustomer(order, other)) continue;
    if (isPaidStatus(other.status)) {
      found.push(conflictFromOrder(other, "paid"));
      continue;
    }
    if (other.preconfirmed) found.push(conflictFromOrder(other, "preconfirmed"));
  }
  return found;
}

function marksPaidActor(actor: DuplicateActor): boolean {
  return actor !== "limited_preconfirm";
}

/**
 * Pedido já pago não entra de novo. PIX sem conflito segue.
 * Segurar não cancela e não tira a comissão de quem já foi pago.
 */
export function decideDuplicatePayment(input: {
  actor: DuplicateActor;
  order: DuplicateOrderView;
  others: DuplicateOrderView[];
  incomingProofHash?: string | null;
  proofOwners?: DuplicateConflict[];
  releaseLegitimate?: boolean;
  actorIsPrimary?: boolean;
  proofRegistryReady?: boolean;
}): DuplicateDecision {
  const order = input.order;
  const incoming = String(input.incomingProofHash || "").trim().toLowerCase();
  const registryReady = input.proofRegistryReady !== false;
  const ownHashes = new Set(
    [...order.proofHashes, incoming].map((hash) => String(hash || "").trim().toLowerCase()).filter(Boolean),
  );
  const proofOwner = registryReady
    ? (input.proofOwners || []).find((owner) => owner.orderId !== order.id)
    : undefined;
  if (ownHashes.size > 0 && proofOwner) {
    return {
      outcome: "block_same_proof",
      conflicts: [proofOwner],
      grantsCommission: false,
      marksPaid: false,
      message: proofMessage(proofOwner),
    };
  }

  if (String(order.parentOrderId || "").trim() || isPaidStatus(order.status) || isCancelledStatus(order.status)) {
    return { outcome: "allow", conflicts: [], grantsCommission: false, marksPaid: false, message: "" };
  }

  const conflicts = relevantConflicts(order, input.others);
  const paidConflicts = conflicts.filter((item) => item.state === "paid");
  const release = Boolean(input.releaseLegitimate && input.actorIsPrimary && input.actor !== "pix");
  const canMarkPaid = marksPaidActor(input.actor);

  if (paidConflicts.length > 0 && canMarkPaid && !release) {
    return {
      outcome: "hold",
      conflicts,
      grantsCommission: false,
      marksPaid: false,
      message: holdMessage(conflicts),
    };
  }

  if (conflicts.length > 0) {
    const marksPaid = canMarkPaid;
    return {
      outcome: "warn",
      conflicts,
      grantsCommission: marksPaid,
      marksPaid,
      message: release
        ? `Segundo pedido liberado pelo administrador principal. ${warningMessage(conflicts)}`
        : warningMessage(conflicts),
    };
  }

  return {
    outcome: "allow",
    conflicts: [],
    grantsCommission: canMarkPaid,
    marksPaid: canMarkPaid,
    message: release ? "Segundo pedido liberado pelo administrador principal." : "",
  };
}

/** A comissão da vendedora só existe no pedido que ficou pago. Segurado fica de fora. */
export function sellerCommissionEligible(status: unknown, grantsCommission: boolean): boolean {
  return isPaidStatus(status) && grantsCommission;
}

/**
 * A trava do banco faz a segunda confirmação esperar a primeira commit.
 * Esta função é essa ordem: cada tentativa lê o status que a anterior gravou.
 */
export function applySerializedPaymentClaims(input: {
  orders: DuplicateOrderView[];
  claims: Array<{
    orderId: string;
    actor: DuplicateActor;
    actorIsPrimary?: boolean;
    releaseLegitimate?: boolean;
  }>;
}): Array<{ orderId: string; decision: DuplicateDecision; statusAfter: string }> {
  const rows = input.orders.map((row) => ({ ...row }));
  const out: Array<{ orderId: string; decision: DuplicateDecision; statusAfter: string }> = [];
  for (const claim of input.claims) {
    const current = rows.find((row) => row.id === claim.orderId);
    if (!current) continue;
    const decision = decideDuplicatePayment({
      actor: claim.actor,
      order: current,
      others: rows.filter((row) => row.id !== current.id),
      actorIsPrimary: claim.actorIsPrimary,
      releaseLegitimate: claim.releaseLegitimate,
    });
    if (decision.marksPaid) current.status = "paid";
    out.push({ orderId: current.id, decision, statusAfter: current.status });
  }
  return out;
}

/** Só segurar ou comprovante repetido impedem o PIX confirmado de marcar pago. */
export function isPixStopOutcome(decision: Pick<DuplicateDecision, "outcome">): boolean {
  return decision.outcome === "hold" || decision.outcome === "block_same_proof";
}

/** Deadlock ou espera de trava estourada: o MySQL desfez a transação e dá para tentar de novo. */
export function isLockContentionError(err: unknown): boolean {
  const record = err as { code?: string; errno?: number; cause?: { code?: string; errno?: number } } | null;
  const codes = [record?.code, record?.cause?.code];
  const numbers = [record?.errno, record?.cause?.errno];
  return codes.includes("ER_LOCK_DEADLOCK")
    || codes.includes("ER_LOCK_WAIT_TIMEOUT")
    || numbers.includes(1213)
    || numbers.includes(1205);
}
