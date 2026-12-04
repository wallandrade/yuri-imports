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
