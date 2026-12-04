export type OrderEditPreview = {
  discountKept: number;
  itemToWallet: number;
  itemKept: number;
  pixDue: number;
  increase: number;
  showWalletLines: boolean;
  checkboxVisible: boolean;
  checkboxChecked: boolean;
  checkboxDisabled: false;
};

function roundMoney(value: number): number {
  const n = Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
  return Number.isFinite(n) ? n : 0;
}

export function clampEditDiscount(raw: number, ceiling: number): number {
  const amount = roundMoney(Math.max(0, raw));
  const max = roundMoney(Math.max(0, ceiling));
  if (!Number.isFinite(max)) return 0;
  return Math.min(amount, max);
}

/**
 * Espelha planOrderEditMoney no servidor.
 * O checkbox só marca a redução de itens. O desconto novo fica retido sem travar a caixa.
 * Pedido pendente sem pagamento não mostra sobra de carteira.
 */
export function previewOrderEditWallet(input: {
  status: string;
  paidAmount: number | null;
  previousTotal: number;
  previousDiscount: number;
  nextDiscount: number;
  chargeBase: number;
  storeCreditFromEdit: number;
  storeCreditWithheldFromEdit: number;
  editDiscountGranted?: number;
  skipItems: boolean;
}): OrderEditPreview {
  const status = String(input.status || "").trim().toLowerCase();
  const isPaid = status === "paid" || status === "completed";
  let paid = input.paidAmount == null ? 0 : roundMoney(input.paidAmount);
  if (paid <= 0 && isPaid) paid = roundMoney(input.previousTotal);
  const hasWalletBase = paid > 0.01;
  const nextDiscount = roundMoney(Math.max(0, input.nextDiscount));
  const chargeBase = roundMoney(Math.max(0, input.chargeBase));
  const newTotal = roundMoney(Math.max(0, chargeBase - nextDiscount));
  const previousDiscount = roundMoney(input.previousDiscount);
  const granted = roundMoney(Math.max(0, input.editDiscountGranted || 0));
  const standing = roundMoney(Math.min(nextDiscount, Math.max(0, granted + (nextDiscount - previousDiscount))));
  const decrease = roundMoney(Math.max(0, previousDiscount - nextDiscount));
  const held = roundMoney(Math.max(0, input.storeCreditWithheldFromEdit));
  const release = roundMoney(Math.min(decrease, held));
  const withheldAfter = roundMoney(Math.max(0, held - release));
  const fromEdit = roundMoney(Math.max(0, input.storeCreditFromEdit));
  const prepaid = hasWalletBase ? roundMoney(Math.max(0, paid - fromEdit - withheldAfter)) : 0;
  const gap = roundMoney(newTotal - prepaid);
  const surplus = hasWalletBase && roundMoney(prepaid - newTotal) > 0.01 ? roundMoney(prepaid - newTotal) : 0;
  const discountChanged = Math.abs(nextDiscount - previousDiscount) > 0.01;
  const blocking = !discountChanged && paid > chargeBase + 0.01 ? 0 : standing;
  const fair = roundMoney(Math.max(0, chargeBase - Math.max(0, nextDiscount - blocking)));
  const ceiling = hasWalletBase ? roundMoney(Math.max(0, paid - fair)) : 0;
  const room = roundMoney(Math.max(0, ceiling - fromEdit));
  const itemToWallet = input.skipItems ? 0 : roundMoney(Math.min(surplus, room));
  const kept = roundMoney(Math.max(0, surplus - itemToWallet));
  const discountKept = input.skipItems ? roundMoney(Math.min(kept, Math.max(0, surplus - room))) : kept;
  const itemKept = input.skipItems ? roundMoney(Math.max(0, kept - discountKept)) : 0;
  const increase = !hasWalletBase && newTotal > roundMoney(input.previousTotal) + 0.01
    ? roundMoney(newTotal - roundMoney(input.previousTotal))
    : 0;
  return {
    discountKept,
    itemToWallet,
    itemKept,
    pixDue: hasWalletBase && gap > 0.01 ? gap : 0,
    increase,
    showWalletLines: discountKept > 0.01 || itemToWallet > 0.01 || itemKept > 0.01,
    checkboxVisible: itemToWallet > 0.01 || itemKept > 0.01,
    checkboxChecked: (itemToWallet > 0.01 || itemKept > 0.01) && input.skipItems,
    checkboxDisabled: false,
  };
}
