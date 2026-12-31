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
  products: Array<{ name: string; quantity: number; price: number; variantLabel?: string }>;
  shippingType: string;
  /** Entrega por Motoboy: a mensagem sai no formato "ENTREGAS DE HOJE". */
  isMotoboy?: boolean;
  /** Dia (AAAA-MM-DD) e período que o cliente escolheu para receber o motoboy. */
  motoboySlotDate?: string | null;
  motoboySlotLabel?: string | null;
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
  if (isMotoboyPaidOrder(order)) return motoboyPaidMessage(order, formatCurrency, closing);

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

/** Pedido de Motoboy: pela marca do checkout ou, em pedido salvo antes dela, pelo nome do frete. */
export function isMotoboyPaidOrder(order: Pick<PixPaidOrder, "isMotoboy" | "shippingType">): boolean {
  if (order.isMotoboy === true) return true;
  if (order.isMotoboy === false) return false;
  return /motoboy/i.test(String(order.shippingType ?? ""));
}

/** Linha "Receber" do Motoboy: dia e período escolhidos, ou horário a confirmar. */
export function motoboyReceiveLine(date: string | null | undefined, label: string | null | undefined): string {
  const ymd = String(date ?? "").trim();
  const period = String(label ?? "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (m && period) return `🗓️ *Receber:* ${m[3]}/${m[2]}/${m[1]} — ${period} (alguém em casa nesse intervalo)\n`;
  if (m) return `🗓️ *Receber:* ${m[3]}/${m[2]}/${m[1]} — Horário a confirmar (alguém precisa estar em casa no período combinado)\n`;
  return `🗓️ *Receber:* Horário a confirmar (alguém precisa estar em casa no período combinado)\n`;
}

/**
 * Pix pago de pedido Motoboy, no formato "ENTREGAS DE HOJE" que o vendedor
 * repassa para a entrega. Mantém telefone, complemento, desconto de
 * identificação do Pix, o que fica para cobrar na entrega e o vendedor.
 */
export function motoboyPaidMessage(
  order: PixPaidOrder,
  formatCurrency: (value: number) => string,
  closing: string,
): string {
  const line = "━━━━━━━━━━━━━━━━━━";
  const street = [order.address.street, order.address.number].filter((v) => String(v ?? "").trim()).join(", ");
  const complement = String(order.address.complement ?? "").trim();
  const city = [order.address.city, order.address.state].filter((v) => String(v ?? "").trim()).join("/");
  const items = order.products
    .map((p) => `• ${p.quantity}x ${p.name}${p.variantLabel ? ` (${p.variantLabel})` : ""}`)
    .join("\n");
  const adj = Number(order.pixUniqueCents);
  const adjLine = Number.isInteger(adj) && adj !== 0 && Math.abs(adj) <= 99
    ? adj < 0
      ? `🔢 *Desconto de identificação do Pix:* -${formatCurrency(Math.abs(adj) / 100)}\n`
      : `🔢 *Centavos de identificação do Pix:* +${formatCurrency(adj / 100)}\n`
    : "";
  const due = Number(order.amountDueOnDelivery);
  const hasDue = Number.isFinite(due) && due >= 0.01;
  const seller = checkoutSellerNameText(order.sellerName);

  return (
    `🛵 *ENTREGAS DE HOJE*\n` +
    `${line}\n\n` +
    `✅ *Pix pago*\n\n` +
    `📦 *ENTREGA #${orderDisplayRef(order) ?? order.orderId}*\n` +
    `👤 *Cliente:* ${order.clientName}\n` +
    (String(order.clientPhone ?? "").trim() ? `📞 *Telefone:* ${order.clientPhone}\n` : "") +
    `📍 *Endereço:* ${street}${complement ? ` — ${complement}` : ""}\n` +
    (String(order.address.neighborhood ?? "").trim() ? `🏘️ *Bairro:* ${order.address.neighborhood}\n` : "") +
    (city ? `🏙️ *Cidade:* ${city}\n` : "") +
    (String(order.address.cep ?? "").trim() ? `📮 *CEP:* ${order.address.cep}\n` : "") +
    motoboyReceiveLine(order.motoboySlotDate, order.motoboySlotLabel) +
    `\n📦 *Itens:*\n${items}\n\n` +
    `💰 *Subtotal:* ${formatCurrency(order.subtotal)}\n` +
    (order.discountAmount > 0
      ? `🏷️ *Desconto${order.couponCode ? ` (${order.couponCode})` : ""}:* -${formatCurrency(order.discountAmount)}\n`
      : "") +
    (order.includeInsurance ? `🛡️ *Seguro de Envio:* +${formatCurrency(order.insuranceAmount)}\n` : "") +
    `🏍️ *Motoboy:* ${formatCurrency(order.shippingCost)}\n` +
    adjLine +
    (hasDue
      ? `✅ *Pago no Pix:* ${formatCurrency(order.total)}\n` +
        `💵 *COBRAR NA ENTREGA: ${formatCurrency(due)}*\n`
      : `💵 *TOTAL PAGO: ${formatCurrency(order.total)}*\n`) +
    (seller ? `🧑‍💼 *Vendedor:* ${seller}\n` : "") +
    `\n${line}\n\n` +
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
