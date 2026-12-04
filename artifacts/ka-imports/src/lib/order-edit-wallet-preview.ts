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
  const decrease = roundMoney(Math.max(0, previousDiscount - nextDiscount));
  const granted = roundMoney(Math.max(0, input.editDiscountGranted || 0));
  const latentCut = roundMoney(Math.min(decrease, granted));
  const latentAfterCut = roundMoney(Math.max(0, granted - latentCut));
  const decreaseLeft = roundMoney(Math.max(0, decrease - latentCut));
  const held = roundMoney(Math.max(0, input.storeCreditWithheldFromEdit));
  const release = roundMoney(Math.min(decreaseLeft, held));
  const withheldAfter = roundMoney(Math.max(0, held - release));
  const fromEdit = roundMoney(Math.max(0, input.storeCreditFromEdit));
  const prepaid = hasWalletBase ? roundMoney(Math.max(0, paid - fromEdit - withheldAfter)) : 0;
  const gap = roundMoney(newTotal - prepaid);
  const surplus = hasWalletBase && roundMoney(prepaid - newTotal) > 0.01 ? roundMoney(prepaid - newTotal) : 0;
  const before = roundMoney(Math.max(0, chargeBase - previousDiscount));
  const after = roundMoney(Math.max(0, chargeBase - nextDiscount));
  const effect = roundMoney(Math.max(0, before - after));
  const immediateDiscount = roundMoney(Math.min(surplus, effect));
  const itemBeforeLatent = roundMoney(Math.max(0, surplus - immediateDiscount));
  const consumedLatent = input.skipItems
    ? roundMoney(Math.min(latentAfterCut, surplus))
    : roundMoney(Math.min(latentAfterCut, itemBeforeLatent));
  const discountKept = roundMoney(Math.min(surplus, immediateDiscount + (input.skipItems ? 0 : consumedLatent)));
  const itemPortion = roundMoney(Math.max(0, surplus - discountKept));
  const itemKept = input.skipItems ? itemPortion : 0;
  const itemToWallet = input.skipItems ? 0 : itemPortion;
  const increase = !hasWalletBase && newTotal > roundMoney(input.previousTotal) + 0.01
    ? roundMoney(newTotal - roundMoney(input.previousTotal))
    : 0;
  return {
    discountKept,
    itemToWallet,
    itemKept,
    pixDue: hasWalletBase && gap > 0.01 ? gap : 0,
    increase,
    showWalletLines: discountKept > 0.01 || itemPortion > 0.01,
    checkboxVisible: itemPortion > 0.01,
    checkboxChecked: itemPortion > 0.01 && input.skipItems,
    checkboxDisabled: false,
  };
}
