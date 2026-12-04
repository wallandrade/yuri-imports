export function roundOrderMoney(value: unknown): number {
  const n = Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
  return Number.isFinite(n) ? n : 0;
}

export function effectivePrepaidAmount(
  paidAmount: number | null | undefined,
  storeCreditFromEdit: number | null | undefined,
  storeCreditWithheldFromEdit?: number | null,
): number {
  const paid = roundOrderMoney(paidAmount);
  const alreadySettled = Math.max(0, roundOrderMoney(storeCreditFromEdit))
    + Math.max(0, roundOrderMoney(storeCreditWithheldFromEdit));
  return roundOrderMoney(Math.max(0, paid - alreadySettled));
}

/**
 * Quanto ainda dá para mandar à carteira: já pago efetivo − novo total.
 * Já creditado e já retido na loja (admin marcou para não enviar) saem dessa conta.
 * Só quando há paidAmount (ou equivalente persistido) e o novo total ficou menor.
 */
export function computeOrderEditSurplus(input: {
  newTotal: number;
  paidAmount: number | null | undefined;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
}): number {
  const paid = roundOrderMoney(input.paidAmount);
  if (paid <= 0) return 0;
  const prepaid = effectivePrepaidAmount(
    input.paidAmount,
    input.storeCreditFromEdit,
    input.storeCreditWithheldFromEdit,
  );
  const surplus = roundOrderMoney(prepaid - roundOrderMoney(input.newTotal));
  return surplus > 0.01 ? surplus : 0;
}

export function nextStatusAfterOrderEdit(input: {
  currentStatus: string;
  newTotal: number;
  paidAmount: number | null | undefined;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
  isPaidStatus: boolean;
  previousTotal: number;
}): string {
  const status = String(input.currentStatus || "").trim().toLowerCase();
  if (status === "cancelled" || status === "canceled" || status === "cancelado") {
    return input.currentStatus;
  }

  const paid = roundOrderMoney(input.paidAmount);
  if (paid > 0) {
    const prepaid = effectivePrepaidAmount(
      input.paidAmount,
      input.storeCreditFromEdit,
      input.storeCreditWithheldFromEdit,
    );
    if (roundOrderMoney(input.newTotal) > prepaid + 0.01) return "awaiting_payment";
    return "paid";
  }

  if (input.isPaidStatus && roundOrderMoney(input.newTotal) > roundOrderMoney(input.previousTotal) + 0.01) {
    return "awaiting_payment";
  }

  return input.currentStatus;
}

export function shouldFillMissingPaidAmount(input: {
  paidAmount: number | null | undefined;
  isPaidStatus: boolean;
}): boolean {
  return roundOrderMoney(input.paidAmount) <= 0 && input.isPaidStatus;
}

/**
 * Quanto o desconto desta edição derruba o total, na base já editada
 * (subtotal + frete + seguro). O desconto que o pedido já tinha não entra de novo.
 * Desconto maior que a base para no zero: o efeito é só o que ainda dava para abater.
 */
export function orderEditDiscountEffect(input: {
  chargeBase: number;
  previousDiscountAmount?: number | null;
  nextDiscountAmount?: number | null;
}): number {
  const base = roundOrderMoney(Math.max(0, Number(input.chargeBase) || 0));
  const previous = roundOrderMoney(Math.max(0, Number(input.previousDiscountAmount) || 0));
  const next = roundOrderMoney(Math.max(0, Number(input.nextDiscountAmount) || 0));
  const before = roundOrderMoney(Math.max(0, base - previous));
  const after = roundOrderMoney(Math.max(0, base - next));
  return roundOrderMoney(Math.max(0, before - after));
}

export type OrderEditSurplusSplit = {
  surplus: number;
  discountEffect: number;
  /** Parte da sobra que veio do aumento do desconto. Nunca credita. */
  discountPortion: number;
  /** Parte da sobra que não é desconto (itens, frete, seguro). */
  itemPortion: number;
  /** Soma a gravar agora em store_credit_withheld_from_edit. */
  withholdNow: number;
  /** Soma a creditar na carteira agora. Zero sem conta, com o checkbox, ou se só houver desconto. */
  creditNow: number;
  /** Redução de itens que fica para o cadastro/login quando ainda não há conta. */
  pendingWallet: number;
};

/**
 * Divide a sobra da edição. Sem chargeBase (cadastro que só libera o que restou)
 * não há desconto novo para reter. O checkbox retém a sobra inteira, como antes.
 */
export function splitOrderEditSurplus(input: {
  surplus: number;
  chargeBase?: number | null;
  previousDiscountAmount?: number | null;
  nextDiscountAmount?: number | null;
  skipWallet?: boolean;
  hasCustomerAccount?: boolean;
}): OrderEditSurplusSplit {
  const surplus = roundOrderMoney(Math.max(0, Number(input.surplus) || 0));
  const discountEffect = input.chargeBase == null
    ? 0
    : orderEditDiscountEffect({
      chargeBase: input.chargeBase,
      previousDiscountAmount: input.previousDiscountAmount,
      nextDiscountAmount: input.nextDiscountAmount,
    });
  const discountPortion = roundOrderMoney(Math.min(surplus, discountEffect));
  const itemPortion = roundOrderMoney(Math.max(0, surplus - discountPortion));
  const hasAccount = input.hasCustomerAccount !== false;
  const skipWallet = input.skipWallet === true;
  const withholdNow = skipWallet ? surplus : discountPortion;
  const creditNow = skipWallet || !hasAccount ? 0 : itemPortion;
  const pendingWallet = !skipWallet && !hasAccount ? itemPortion : 0;
  return {
    surplus,
    discountEffect,
    discountPortion,
    itemPortion,
    withholdNow,
    creditNow,
    pendingWallet,
  };
}

export const EDIT_DISCOUNT_INVALID_MESSAGE = "Informe um desconto válido: número finito, zero ou maior.";
export const EDIT_DISCOUNT_OVER_BASE_MESSAGE = "O desconto não pode passar de subtotal, frete e seguro.";

export type EditDiscountDecision =
  | { ok: true; amount: number; keptExisting: boolean }
  | { ok: false; message: string };

const SIMPLE_DECIMAL = /^\d+(?:[.,]\d+)?$/;

function parseFiniteDiscount(raw: unknown): { ok: true; amount: number } | { ok: false; message: string } {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return { ok: false, message: EDIT_DISCOUNT_INVALID_MESSAGE };
    return { ok: true, amount: raw };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!SIMPLE_DECIMAL.test(trimmed)) return { ok: false, message: EDIT_DISCOUNT_INVALID_MESSAGE };
    const amount = Number(trimmed.replace(",", "."));
    if (!Number.isFinite(amount) || amount < 0) return { ok: false, message: EDIT_DISCOUNT_INVALID_MESSAGE };
    return { ok: true, amount };
  }
  return { ok: false, message: EDIT_DISCOUNT_INVALID_MESSAGE };
}

/** Ausente mantém o desconto do pedido. Presente e inválido, negativo ou acima da base não grava. */
export function resolveEditDiscountAmount(input: {
  raw: unknown;
  provided: boolean;
  existingAmount?: number | string | null;
  chargeBase: number;
}): EditDiscountDecision {
  if (!input.provided) {
    const existing = roundOrderMoney(Math.max(0, Number(input.existingAmount) || 0));
    return { ok: true, amount: existing, keptExisting: true };
  }
  const parsed = parseFiniteDiscount(input.raw);
  if (!parsed.ok) return parsed;
  const ceiling = roundOrderMoney(Math.max(0, Number(input.chargeBase) || 0));
  if (!Number.isFinite(ceiling)) return { ok: false, message: EDIT_DISCOUNT_INVALID_MESSAGE };
  const amount = roundOrderMoney(parsed.amount);
  if (amount - ceiling > 0.001) return { ok: false, message: EDIT_DISCOUNT_OVER_BASE_MESSAGE };
  return { ok: true, amount, keptExisting: false };
}

const CREDIT_INCREMENT_COLUMNS = new Set([
  "store_credit_withheld_from_edit",
  "store_credit_from_edit",
  "edit_discount_granted",
]);

/** Incremento no SQL (coluna = coluna + delta), nunca o valor lido antes somado no processo. */
export function orderEditCreditIncrementSql(column: string, delta: number): string {
  if (!CREDIT_INCREMENT_COLUMNS.has(column)) throw new Error("Coluna de crédito inválida.");
  const rounded = roundOrderMoney(delta);
  if (!Number.isFinite(rounded)) throw new Error("Incremento de crédito inválido.");
  return `ROUND(COALESCE(\`${column}\`, 0) + (${rounded.toFixed(2)}), 2)`;
}

export function isCancelledOrderStatus(status: string | null | undefined): boolean {
  const value = String(status || "").trim().toLowerCase();
  return value === "cancelled" || value === "canceled" || value === "cancelado";
}

export type OrderEditMoneyState = {
  discountAmount: number;
  total: number;
  paidAmount: number | null;
  storeCreditFromEdit: number;
  storeCreditWithheldFromEdit: number;
  /** Desconto de edição ainda vigente, sempre <= discountAmount. Null no banco vale 0. */
  editDiscountGranted: number;
  status: string;
};

export type OrderEditMoneyPlan = {
  nextDiscount: number;
  newTotal: number;
  newStatus: string;
  recordedPaid: number | null;
  releaseWithheld: number;
  withholdAdded: number;
  netWithheldDelta: number;
  grantDelta: number;
  creditNow: number;
  discountPortion: number;
  itemPortion: number;
  pixDue: number;
  surplus: number;
  cancelled: boolean;
};

/** Quanto do retido volta para o pedido quando o desconto diminui, limitado ao que está retido. */
export function discountWithheldRelease(input: {
  previousDiscount: number;
  nextDiscount: number;
  withheld: number;
}): number {
  const decrease = roundOrderMoney(Math.max(0,
    roundOrderMoney(input.previousDiscount) - roundOrderMoney(input.nextDiscount),
  ));
  const held = roundOrderMoney(Math.max(0, input.withheld));
  return roundOrderMoney(Math.min(decrease, held));
}

/** Desconto de edição ainda vigente. Não passa do desconto atual do pedido. */
export function standingEditDiscount(input: {
  previousGranted: number;
  previousDiscount: number;
  nextDiscount: number;
}): number {
  const granted = roundOrderMoney(Math.max(0, input.previousGranted));
  const previous = roundOrderMoney(Math.max(0, input.previousDiscount));
  const next = roundOrderMoney(Math.max(0, input.nextDiscount));
  const delta = roundOrderMoney(next - previous);
  return roundOrderMoney(Math.min(next, Math.max(0, granted + delta)));
}

/**
 * E sai do teto só quando o desconto não mudou e o pago já cobre o preço dos itens.
 * O claim não muda o desconto, então entra aqui com discountChanged falso.
 */
export function editDiscountBlockingGrant(input: {
  discountChanged: boolean;
  paid: number;
  chargeBase: number;
  standing: number;
}): number {
  const paid = roundOrderMoney(Math.max(0, input.paid));
  const base = roundOrderMoney(Math.max(0, input.chargeBase));
  if (!input.discountChanged && paid > base + 0.01) return 0;
  return roundOrderMoney(Math.max(0, input.standing));
}

/** Teto do crédito acumulado: pago − preço sem o desconto de edição. */
export function editDiscountCreditCeiling(input: {
  paid: number;
  chargeBase: number;
  discount: number;
  editDiscountGranted: number;
}): number {
  const paid = roundOrderMoney(Math.max(0, input.paid));
  const base = roundOrderMoney(Math.max(0, input.chargeBase));
  const discount = roundOrderMoney(Math.max(0, input.discount));
  const granted = roundOrderMoney(Math.min(discount, Math.max(0, input.editDiscountGranted)));
  const fair = roundOrderMoney(Math.max(0, base - Math.max(0, discount - granted)));
  return roundOrderMoney(Math.max(0, paid - fair));
}

function emptyCancelledPlan(state: OrderEditMoneyState): OrderEditMoneyPlan {
  return {
    nextDiscount: roundOrderMoney(state.discountAmount),
    newTotal: roundOrderMoney(state.total),
    newStatus: state.status,
    recordedPaid: state.paidAmount == null ? null : roundOrderMoney(state.paidAmount),
    releaseWithheld: 0,
    withholdAdded: 0,
    netWithheldDelta: 0,
    grantDelta: 0,
    creditNow: 0,
    discountPortion: 0,
    itemPortion: 0,
    pixDue: 0,
    surplus: 0,
    cancelled: true,
  };
}

export function planOrderEditMoney(state: OrderEditMoneyState, input: {
  chargeBase: number;
  nextDiscountAmount: number;
  skipWallet?: boolean;
}): OrderEditMoneyPlan {
  if (isCancelledOrderStatus(state.status)) return emptyCancelledPlan(state);

  const isPaid = state.status === "paid" || state.status === "completed";
  let recordedPaid = state.paidAmount == null ? null : roundOrderMoney(state.paidAmount);
  if (shouldFillMissingPaidAmount({ paidAmount: recordedPaid, isPaidStatus: isPaid })) {
    recordedPaid = roundOrderMoney(state.total);
  }
  const previousDiscount = roundOrderMoney(state.discountAmount);
  const nextDiscount = roundOrderMoney(Math.max(0, input.nextDiscountAmount));
  const chargeBase = roundOrderMoney(Math.max(0, input.chargeBase));
  const newTotal = roundOrderMoney(Math.max(0, chargeBase - nextDiscount));
  const granted = roundOrderMoney(Math.max(0, state.editDiscountGranted));
  const standing = standingEditDiscount({
    previousGranted: granted,
    previousDiscount,
    nextDiscount,
  });
  const decrease = roundOrderMoney(Math.max(0, previousDiscount - nextDiscount));
  const withheldNow = roundOrderMoney(Math.max(0, state.storeCreditWithheldFromEdit));
  const releaseWithheld = roundOrderMoney(Math.min(decrease, withheldNow));
  const withheldAfterRelease = roundOrderMoney(Math.max(0, withheldNow - releaseWithheld));
  const newStatus = nextStatusAfterOrderEdit({
    currentStatus: state.status,
    newTotal,
    paidAmount: recordedPaid,
    storeCreditFromEdit: state.storeCreditFromEdit,
    storeCreditWithheldFromEdit: withheldAfterRelease,
    isPaidStatus: isPaid,
    previousTotal: state.total,
  });
  if (isCancelledOrderStatus(newStatus)) return emptyCancelledPlan(state);

  const surplus = computeOrderEditSurplus({
    newTotal,
    paidAmount: recordedPaid,
    storeCreditFromEdit: state.storeCreditFromEdit,
    storeCreditWithheldFromEdit: withheldAfterRelease,
  });
  const skipWallet = input.skipWallet === true;
  const paidNow = roundOrderMoney(recordedPaid);
  const discountChanged = Math.abs(nextDiscount - previousDiscount) > 0.01;
  const blockingGrant = editDiscountBlockingGrant({
    discountChanged,
    paid: paidNow,
    chargeBase,
    standing,
  });
  const ceiling = editDiscountCreditCeiling({
    paid: paidNow,
    chargeBase,
    discount: nextDiscount,
    editDiscountGranted: blockingGrant,
  });
  const room = roundOrderMoney(Math.max(0, ceiling - roundOrderMoney(state.storeCreditFromEdit)));
  const discountEffect = orderEditDiscountEffect({
    chargeBase,
    previousDiscountAmount: previousDiscount,
    nextDiscountAmount: nextDiscount,
  });
  const discountPortion = roundOrderMoney(Math.min(surplus, discountEffect));
  const itemSurplus = roundOrderMoney(Math.max(0, surplus - discountPortion));
  const creditNow = skipWallet ? 0 : roundOrderMoney(Math.min(itemSurplus, room));
  const withholdAdded = roundOrderMoney(Math.max(0, surplus - creditNow));
  const itemPortion = skipWallet ? itemSurplus : creditNow;
  const prepaidAfterRelease = effectivePrepaidAmount(
    recordedPaid,
    state.storeCreditFromEdit,
    withheldAfterRelease,
  );
  const gap = roundOrderMoney(newTotal - prepaidAfterRelease);
  return {
    nextDiscount,
    newTotal,
    newStatus,
    recordedPaid,
    releaseWithheld,
    withholdAdded,
    netWithheldDelta: roundOrderMoney(withholdAdded - releaseWithheld),
    grantDelta: roundOrderMoney(standing - granted),
    creditNow,
    discountPortion,
    itemPortion,
    pixDue: gap > 0.01 ? gap : 0,
    surplus,
    cancelled: false,
  };
}

export function orderEditWalletSkipReason(input: {
  discountPortion: number;
  itemPortion: number;
  surplus: number;
  withholdAdded: number;
  skipWallet: boolean;
  credited: number;
  creditFailed: boolean;
  noAccount: boolean;
  cancelled?: boolean;
}): string | null {
  if (input.cancelled) return "cancelled";
  if (input.creditFailed) return "credit_error";
  if (input.noAccount && input.itemPortion > 0.01 && !input.skipWallet) return "no_account";
  if (input.credited > 0.01) return null;
  if (input.itemPortion <= 0.01 && input.discountPortion > 0.01) return "discount_withheld";
  if (input.skipWallet && (input.surplus > 0.01 || input.withholdAdded > 0.01)) return "admin_skipped";
  if (input.withholdAdded > 0.01) return "discount_withheld";
  return "no_surplus";
}

export function planClaimGuestOrderSurplus(state: Pick<
  OrderEditMoneyState,
  "total" | "paidAmount" | "storeCreditFromEdit" | "storeCreditWithheldFromEdit" | "editDiscountGranted" | "discountAmount" | "status"
> & { chargeBase?: number | null }): OrderEditSurplusSplit {
  if (isCancelledOrderStatus(state.status)) {
    return splitOrderEditSurplus({ surplus: 0, chargeBase: null, hasCustomerAccount: true });
  }
  const surplus = computeOrderEditSurplus({
    newTotal: state.total,
    paidAmount: state.paidAmount,
    storeCreditFromEdit: state.storeCreditFromEdit,
    storeCreditWithheldFromEdit: state.storeCreditWithheldFromEdit,
  });
  const paid = roundOrderMoney(Math.max(0, state.paidAmount || 0));
  const discount = roundOrderMoney(Math.max(0, state.discountAmount));
  const granted = roundOrderMoney(Math.min(discount, Math.max(0, state.editDiscountGranted)));
  const chargeBase = state.chargeBase == null
    ? roundOrderMoney(roundOrderMoney(state.total) + discount)
    : roundOrderMoney(state.chargeBase);
  const blocking = editDiscountBlockingGrant({
    discountChanged: false,
    paid,
    chargeBase,
    standing: granted,
  });
  const ceiling = editDiscountCreditCeiling({
    paid,
    chargeBase,
    discount,
    editDiscountGranted: blocking,
  });
  const room = roundOrderMoney(Math.max(0, ceiling - roundOrderMoney(state.storeCreditFromEdit)));
  const creditNow = roundOrderMoney(Math.min(surplus, room));
  const withholdNow = roundOrderMoney(Math.max(0, surplus - creditNow));
  return {
    surplus,
    discountEffect: 0,
    discountPortion: withholdNow,
    itemPortion: creditNow,
    withholdNow,
    creditNow,
    pendingWallet: 0,
  };
}
