/** "1 dia útil", "5 dias úteis". Sem número válido, nada. */
export function checkoutDeliveryDaysLabel(raw: unknown): string {
  const days = Math.floor(Number(raw));
  if (!Number.isFinite(days) || days < 1 || days > 90) return "";
  return days === 1 ? "1 dia útil" : `${days} dias úteis`;
}

/** Nome em uma linha, sem marcação do WhatsApp. */
export function checkoutSellerNameText(raw: unknown): string {
  return String(raw ?? "").replace(/[*_~`]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
}

/**
 * Linhas extras da mensagem "Quero finalizar meu pedido": o prazo que a
 * cotação EnvioEcom mostrou no checkout e o vendedor do pedido.
 * O que faltar não entra.
 */
export function checkoutWhatsappExtraLines(input: {
  deliveryDays?: number | null;
  sellerName?: string | null;
}): string {
  const lines: string[] = [];
  const prazo = checkoutDeliveryDaysLabel(input.deliveryDays);
  const seller = checkoutSellerNameText(input.sellerName);
  if (prazo) lines.push(`Prazo de entrega: ${prazo}`);
  if (seller) lines.push(`Vendedor: ${seller}`);
  return lines.map((line) => `${line}\n`).join("");
}
