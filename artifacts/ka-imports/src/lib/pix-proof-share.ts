/**
 * "Já fiz o pagamento" na tela do Pix pela chave da loja: o cliente anexa o
 * comprovante e avisa o vendedor no WhatsApp com a mensagem do pedido.
 *
 * O comprovante não vai para a loja (não é enviado ao servidor). Um link do
 * WhatsApp só leva texto, então:
 * - no celular que deixa compartilhar arquivo (navigator.share com files),
 *   o comprovante e a mensagem vão juntos pelo menu de compartilhar, e o
 *   cliente escolhe a conversa do vendedor;
 * - nos outros (computador, navegador antigo), abre a conversa do vendedor
 *   com a mensagem e o cliente anexa o comprovante lá.
 * O pagamento continua marcado como pago à mão pelo vendedor.
 */

import { checkoutDeliveryDaysLabel, checkoutSellerNameText } from "./checkout-whatsapp-extra";

export const PROOF_MAX_BYTES = 10 * 1024 * 1024;

export type ProofFileInfo = { type: string; size: number };

/** Comprovante aceito: foto ou PDF, até 10 MB. Devolve o aviso para o cliente, ou null. */
export function proofFileProblem(file: ProofFileInfo | null | undefined): string | null {
  if (!file) return "Escolha o comprovante do Pix.";
  const type = String(file.type || "").toLowerCase();
  if (!(type.startsWith("image/") || type === "application/pdf")) {
    return "Envie uma foto ou um PDF do comprovante.";
  }
  if (!Number.isFinite(file.size) || file.size <= 0) return "Esse arquivo está vazio. Escolha outro.";
  if (file.size > PROOF_MAX_BYTES) return "O comprovante passa de 10 MB. Envie uma foto menor.";
  return null;
}

export type ProofSendMode = "share" | "chat";

/** "share": manda arquivo e mensagem pelo menu de compartilhar. "chat": abre a conversa do vendedor. */
export function proofSendMode(input: { hasFile: boolean; canShareFiles: boolean }): ProofSendMode {
  return input.hasFile && input.canShareFiles ? "share" : "chat";
}

/** Linha final da mensagem, conforme o comprovante vai junto ou o cliente anexa na conversa. */
export function proofMessageTail(mode: ProofSendMode): string {
  return mode === "share"
    ? "Segue o comprovante do Pix em anexo."
    : "Vou enviar o comprovante do Pix aqui na conversa.";
}

export type PixPaidOrder = {
  orderId: string;
  /** Número do pedido que aparece no admin (sequencial). */
  orderNumber?: number | null;
  /** Número do pedido em texto, salvo no checkout (o número, ou o código se não houver número). */
  orderRef?: string | null;
  clientName: string;
  clientPhone: string;
  clientEmail: string;
  clientDocument: string;
  address: { street: string; number: string; complement: string; neighborhood: string; city: string; state: string; cep: string };
  products: Array<{ name: string; quantity: number; price: number }>;
  shippingType: string;
  shippingCost: number;
  includeInsurance: boolean;
  insuranceAmount: number;
  subtotal: number;
  discountAmount: number;
  couponCode: string;
  total: number;
  /** Ajuste de identificação do Pix em centavos, com sinal: negativo é desconto (−71), positivo foi somado (primeiros pedidos). */
  pixUniqueCents?: number;
  /** Motoboy com Pix só da entrega: o cliente paga isto quando o motoboy chegar. */
  amountDueOnDelivery?: number;
  /** Nome do vendedor do pedido (o que o checkout recebeu do servidor). */
  sellerName?: string | null;
  /** Prazo da transportadora que o checkout mostrou, em dias úteis. Motoboy fica sem. */
  deliveryDays?: number | null;
};

/**
 * WhatsApp do vendedor que o servidor deu para este pedido, só com números.
 * Vazio se não houver ou se não parecer um número de telefone.
 */
export function orderSellerWhatsApp(raw: unknown): string {
  const digits = String(raw ?? "").replace(/\D/g, "");
  return digits.length >= 10 && digits.length <= 15 ? digits : "";
}

/** Linhas "Prazo de entrega" e "Vendedor", como na mensagem do checkout. O que faltar não entra. */
export function pixPaidExtraLines(order: Pick<PixPaidOrder, "sellerName" | "deliveryDays">): string {
  const prazo = checkoutDeliveryDaysLabel(order.deliveryDays);
  const seller = checkoutSellerNameText(order.sellerName);
  return (prazo ? `*Prazo de entrega:* ${prazo}\n` : "") + (seller ? `*Vendedor:* ${seller}\n` : "");
}

/** Linha do ajuste de identificação na mensagem: "Desconto de identificação do Pix: -R$ 0,71". */
export function pixAdjustmentLine(cents: number | null | undefined, formatCurrency: (value: number) => string): string {
  const n = Number(cents);
  if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 99) return "";
  return n < 0
    ? `*Desconto de identificação do Pix:* -${formatCurrency(Math.abs(n) / 100)}\n`
    : `*Centavos de identificação do Pix:* +${formatCurrency(n / 100)}\n`;
}

/** Número para mostrar ao vendedor: o número do pedido do admin; o código longo só se não houver número. */
export function orderDisplayRef(
  ref: { orderNumber?: number | null; orderRef?: string | null; orderId?: string | null } | null | undefined,
): string | null {
  if (!ref) return null;
  const n = Number(ref.orderNumber);
  if (ref.orderNumber != null && Number.isFinite(n) && n > 0) return String(Math.floor(n));
  const text = String(ref.orderRef ?? "").trim();
  if (text) return text;
  const id = String(ref.orderId ?? "").trim();
  return id || null;
}

/**
 * Mensagem do pedido pago por Pix (a mesma que a tela já mandava em
 * "Já paguei e não atualizou?"). Sem os dados do pedido no aparelho, manda
 * só o número.
 */
export function pixPaidMessage(
  order: PixPaidOrder | null,
  orderId: string | null | undefined,
  formatCurrency: (value: number) => string,
  closing = "Pagamento realizado via PIX. Aguardo confirmação!",
): string {
  if (!order) {
    return orderId
      ? `Olá! Realizei o pagamento via PIX e gostaria de confirmar.\n*Pedido:* ${orderId}\n\n${closing}`
      : `Olá! Realizei o pagamento via PIX e gostaria de confirmar.\n\n${closing}`;
  }
  const addressFull = [
    `${order.address.street}, ${order.address.number}`,
    order.address.complement,
    order.address.neighborhood,
    `${order.address.city}/${order.address.state}`,
    `CEP ${order.address.cep}`,
  ].filter(Boolean).join(", ");

  const itemsText = order.products
    .map((p) => `  • ${p.quantity}x ${p.name} — ${formatCurrency(p.price * p.quantity)}`)
    .join("\n");

  return (
    `✅ *Pagamento PIX Realizado — Yury*\n\n` +
    `*Nº do Pedido:* ${orderDisplayRef(order) ?? order.orderId}\n` +
    `*Cliente:* ${order.clientName}\n` +
    `*CPF:* ${order.clientDocument}\n` +
    `*Telefone:* ${order.clientPhone}\n` +
    `*E-mail:* ${order.clientEmail}\n\n` +
    `*Endereço de Entrega:*\n  ${addressFull}\n\n` +
    `*Produtos:*\n${itemsText}\n\n` +
    `*Subtotal:* ${formatCurrency(order.subtotal)}\n` +
    `*Frete (${order.shippingType}):* ${formatCurrency(order.shippingCost)}\n` +
    (order.includeInsurance ? `*Seguro de Envio:* Sim (+${formatCurrency(order.insuranceAmount)})\n` : "") +
    (order.discountAmount > 0
      ? `*Desconto${order.couponCode ? ` (${order.couponCode})` : ""}:* -${formatCurrency(order.discountAmount)}\n`
      : "") +
    pixAdjustmentLine(order.pixUniqueCents, formatCurrency) +
    `*Total Pago:* ${formatCurrency(order.total)}\n` +
    deliveryBalanceLine(order.amountDueOnDelivery, formatCurrency) +
    pixPaidExtraLines(order) +
    `\n` +
    closing
  );
}

/** Motoboy com Pix só da entrega: a linha do saldo que fica para a chegada. */
export function deliveryBalanceLine(value: unknown, formatCurrency: (value: number) => string): string {
  const due = Number(value);
  if (!Number.isFinite(due) || due < 0.01) return "";
  return `*A pagar na entrega (motoboy):* ${formatCurrency(due)}\n`;
}

/** Lê o pedido salvo no aparelho no checkout; null se não houver ou se for de outro pedido. */
export function storedPaidOrder(raw: string | null, orderId: string | null | undefined): PixPaidOrder | null {
  if (!raw) return null;
  try {
    const order = JSON.parse(raw) as PixPaidOrder;
    if (!order || typeof order !== "object" || !order.address || !Array.isArray(order.products)) return null;
    if (orderId && order.orderId && String(order.orderId) !== String(orderId)) return null;
    return order;
  } catch {
    return null;
  }
}
