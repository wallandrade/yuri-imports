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
  /** Comprovante já anexado. Não devolve o pedido para um estado que exige enviar de novo. */
  hasPaymentProofs?: boolean;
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
    const proofsKeepConfirmed = input.hasPaymentProofs === true && isConfirmedPaidOrderStatus(status);
    if (roundOrderMoney(input.newTotal) > prepaid + 0.01) {
      if (proofsKeepConfirmed) return input.currentStatus;
      return "awaiting_payment";
    }
    // Pago ou concluído que ainda cabe no que já entrou não volta para trás.
    // Concluído (comprovante) não vira "pago" só porque o item mudou.
    if (isConfirmedPaidOrderStatus(status)) return input.currentStatus;
    return "paid";
  }

  if (input.isPaidStatus && roundOrderMoney(input.newTotal) > roundOrderMoney(input.previousTotal) + 0.01) {
    if (input.hasPaymentProofs === true && isConfirmedPaidOrderStatus(status)) return input.currentStatus;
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

export function isConfirmedPaidOrderStatus(status: unknown): boolean {
  const value = String(status || "").trim().toLowerCase();
  return value === "paid" || value === "completed";
}

function pushProof(urls: string[], value: unknown) {
  const text = String(value || "").trim();
  if (!text || urls.includes(text)) return;
  urls.push(text);
}

/** Lista estável: o comprovante único entra na frente se ainda não estiver na galeria. */
export function listPaymentProofs(
  proofUrl: string | null | undefined,
  proofUrls: string[] | string | null | undefined,
): string[] {
  const urls: string[] = [];
  if (Array.isArray(proofUrls)) {
    for (const item of proofUrls) pushProof(urls, item);
  } else if (typeof proofUrls === "string" && proofUrls.trim()) {
    try {
      const parsed = JSON.parse(proofUrls) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) pushProof(urls, item);
      }
    } catch {
      pushProof(urls, proofUrls);
    }
  }
  const single = String(proofUrl || "").trim();
  if (single && !urls.includes(single)) urls.unshift(single);
  return urls;
}

export function paymentProofsDropped(
  before: { proofUrl?: string | null; proofUrls?: string | null },
  after: { proofUrl?: string | null; proofUrls?: string | null },
): boolean {
  const previous = listPaymentProofs(before.proofUrl, before.proofUrls);
  if (previous.length === 0) return false;
  const next = listPaymentProofs(after.proofUrl, after.proofUrls);
  return previous.some((url) => !next.includes(url));
}

export type SellerItemEditActor = {
  role: "admin" | "vendedora";
  isPrimary: boolean;
};

export type SellerItemEditPlan = {
  allowed: boolean;
  status: string;
  proofUrl: string | null;
  proofUrls: string[];
  mustResubmitProofs: boolean;
};

/**
 * Vendedor limitado (admin sem acesso global) edita item com comprovantes já anexados.
 * A vendedora continua sem esta rota. Comprovante antigo não sai e não precisa ser enviado de novo.
 * O status só vai para aguardando pagamento quando o novo total passa do que já foi pago.
 */
export function planSellerOrderItemEdit(input: {
  actor: SellerItemEditActor;
  currentStatus: string;
  previousTotal: number;
  newTotal: number;
  paidAmount: number | null | undefined;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
  proofUrl?: string | null;
  proofUrls?: string[] | string | null;
}): SellerItemEditPlan {
  const proofUrls = listPaymentProofs(input.proofUrl, input.proofUrls);
  const proofUrl = String(input.proofUrl || "").trim() || proofUrls[0] || null;
  const status = String(input.currentStatus || "");
  if (input.actor.role === "vendedora") {
    return {
      allowed: false,
      status,
      proofUrl,
      proofUrls,
      mustResubmitProofs: false,
    };
  }

  const isPaidStatus = isConfirmedPaidOrderStatus(status);
  const paidAmount = shouldFillMissingPaidAmount({ paidAmount: input.paidAmount, isPaidStatus })
    ? input.previousTotal
    : input.paidAmount;
  const nextStatus = nextStatusAfterOrderEdit({
    currentStatus: status,
    newTotal: input.newTotal,
    paidAmount,
    storeCreditFromEdit: input.storeCreditFromEdit,
    storeCreditWithheldFromEdit: input.storeCreditWithheldFromEdit,
    isPaidStatus,
    previousTotal: input.previousTotal,
    hasPaymentProofs: proofUrls.length > 0,
  });

  return {
    allowed: true,
    status: nextStatus,
    proofUrl,
    proofUrls,
    mustResubmitProofs: false,
  };
}
