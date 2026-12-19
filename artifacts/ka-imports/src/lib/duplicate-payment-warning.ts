export type PaymentConflict = {
  orderId: string;
  orderNumber?: string | number | null;
  sellerName?: string | null;
  sellerCode?: string | null;
  state?: "preconfirmed" | "paid" | string;
  clientName?: string | null;
  total?: string | number | null;
  status?: string | null;
};

export function conflictSellerName(conflict: PaymentConflict): string {
  return String(conflict.sellerName || conflict.sellerCode || "vendedora").trim() || "vendedora";
}

export function conflictOrderLabel(conflict: PaymentConflict): string {
  const number = String(conflict.orderNumber ?? "").trim();
  return number ? `#${number}` : String(conflict.orderId || "pedido");
}

export function duplicateWarningFromConflicts(conflicts: PaymentConflict[]): string {
  if (!conflicts.length) return "";
  const parts = conflicts.map((item) => {
    const state = item.state === "paid" ? "pago" : "pré-confirmado";
    return `o pedido ${conflictOrderLabel(item)} da vendedora ${conflictSellerName(item)} (${state})`;
  });
  return `Atenção: o cliente já tem ${parts.join(" e ")}.`;
}

export type ApproveChoice = "plain" | "approve_only" | "hold_or_release";

/** Conflito com pedido já pago espera o admin. Só pré-confirmado: ele aprova um. */
export function approveChoice(conflicts: PaymentConflict[] | null | undefined): ApproveChoice {
  const list = Array.isArray(conflicts) ? conflicts : [];
  if (list.length === 0) return "plain";
  if (list.some((item) => item.state === "paid")) return "hold_or_release";
  return "approve_only";
}
