import { and, eq, isNull } from "drizzle-orm";
import { postPaymentInsuranceNotice } from "./checkout-insurance";
import { mysqlAffectedRows } from "./mysql-affected-rows";
import { dispatchWhatsappNotice, whatsappNoticeConfigured } from "./whatsapp-dispatch";
import { whatsappInstanceForSeller } from "./whatsapp-outbound-policy";

async function database() {
  const { db, ordersTable } = await import("@workspace/db");
  return { db, ordersTable };
}

export const N8N_ORDER_PAID_WEBHOOK_SETTING = "n8n_order_paid_webhook_url";

export type PaidWhatsappOrder = {
  id?: string | null;
  orderNumber?: number | null;
  clientName?: string | null;
  clientPhone?: string | null;
  products?: unknown;
  addressStreet?: string | null;
  addressNumber?: string | null;
  addressNeighborhood?: string | null;
  addressComplement?: string | null;
  addressCity?: string | null;
  addressState?: string | null;
  addressCep?: string | null;
  includeInsurance?: boolean | null;
  insurancePlan?: unknown;
  insuranceAmount?: number | string | null;
  /** Motoboy com Pix só da entrega: o cliente paga isto quando o motoboy chegar. */
  amountDueOnDelivery?: number | string | null;
};

/** Motoboy com Pix só da entrega: lembra o saldo que o cliente paga na chegada. */
export function deliveryBalanceLines(order: { amountDueOnDelivery?: unknown }): string[] {
  const due = Number(order?.amountDueOnDelivery);
  if (!Number.isFinite(due) || due < 0.01) return [];
  return [
    `💵 **Pagamento na entrega:** você já pagou a entrega no Pix. Quando o motoboy chegar, falta pagar **R$ ${due.toFixed(2).replace(".", ",")}**.`,
    "",
  ];
}

/** Celular da Z-API: só dígitos, com 55. */
export function toWhatsappPhone(raw: string | null | undefined): string {
  let digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("55") && digits.length >= 12) return digits;
  digits = digits.replace(/^0+/, "");
  if (!digits) return "";
  return `55${digits}`;
}

/** WhatsApp usa um asterisco para negrito. O texto do Copiar pós-pagamento usa dois. */
export function toWhatsappMarkup(text: string): string {
  return text.replace(/\*\*/g, "*");
}

export function normalizeN8nWebhookUrl(raw: string | null | undefined): string {
  const value = String(raw || "").trim();
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return "";
    return url.toString();
  } catch {
    return "";
  }
}

function readProducts(raw: unknown): Array<Record<string, unknown>> {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
}

function itemLabel(item: Record<string, unknown>): string {
  const fallback = String(item.name || item.title || "Produto").trim() || "Produto";
  const selected = item.selectedVariants;
  if (!Array.isArray(selected) || selected.length === 0) return fallback;
  const groups: string[] = [];
  const byName = new Map<string, string[]>();
  for (const entry of selected) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const groupName = String(row.groupName ?? "").trim();
    const option = String(row.option ?? "").trim();
    if (!groupName || !option) continue;
    const current = byName.get(groupName);
    if (!current) {
      byName.set(groupName, [option]);
      groups.push(groupName);
      continue;
    }
    current.push(option);
  }
  const label = groups.map((groupName) => (byName.get(groupName) ?? []).join(", ")).filter(Boolean).join(" / ");
  return label || fallback;
}

/** Mesmo texto do Copiar pós-pagamento, com negrito no formato do WhatsApp. */
export function buildOrderPaidWhatsappMessage(order: PaidWhatsappOrder, deadlineHours = 48): string {
  const firstName = String(order.clientName || "Cliente").trim().split(/\s+/)[0] || "Cliente";
  const products = readProducts(order.products);
  const productsText = products.length > 0
    ? products
      .map((item) => {
        const qty = Number(item.quantity) || 0;
        return `💊 ${qty}x ${itemLabel(item)}`;
      })
      .join("\n")
    : "💊 1x Produto";
  const reference = order.orderNumber != null && Number(order.orderNumber) > 0
    ? String(order.orderNumber)
    : String(order.id || "").trim() || "-";
  const addressLines = [
    [order.addressStreet, order.addressNumber].filter(Boolean).join(", "),
    order.addressNeighborhood ? `Bairro: ${order.addressNeighborhood}` : "",
    order.addressComplement ? `Complemento: ${order.addressComplement}` : "",
    [order.addressCity, order.addressState].filter(Boolean).join("/"),
    order.addressCep ? `CEP: ${order.addressCep}` : "",
  ].filter(Boolean);
  const hours = Math.max(1, Math.round(Number(deadlineHours) || 48));
  const notice = postPaymentInsuranceNotice({
    includeInsurance: order.includeInsurance,
    insurancePlan: order.insurancePlan,
    insuranceAmount: order.insuranceAmount,
  });

  return toWhatsappMarkup([
    `🎉 **Parabéns, ${firstName}! Sua compra foi confirmada com sucesso!** ✅📦`,
    "",
    `📦 **Pedido #${reference}**`,
    "",
    "Seu pagamento já foi aprovado e o seu pedido foi registrado em nosso sistema. Agora ele segue para a etapa de preparação e envio. 🚀",
    "",
    "📋 **Resumo do pedido:**",
    productsText,
    "",
    "📍 **Entrega:**",
    ...addressLines,
    "",
    ...deliveryBalanceLines(order),
    `⏳ Pedimos que aguarde até **${hours} horas úteis** para a liberação do código de rastreio. Esse prazo é necessário para organização do envio e para conseguirmos manter um atendimento mais rápido e eficiente para todos os clientes. 🙏`,
    "",
    "Assim que o rastreio estiver disponível, você poderá acompanhar a movimentação do seu pedido. 📲",
    "",
    "⚠️ **Importante:** sábados, domingos e feriados não são considerados dias úteis para processamento de envio.",
    "",
    notice,
    "",
    "🎥 **Filmagem obrigatória**",
    "Filme a abertura da caixa do início ao fim, sem pausa e sem corte, com a caixa ainda lacrada. Sem esse vídeo completo, dano, falta ou pedido de seguro não é aceito. Você está ciente disso.",
    "",
    "Obrigado pela confiança! 💙📦",
  ].join("\n"));
}

export function orderPaidWhatsappPayload(order: PaidWhatsappOrder): { phone: string; message: string } | null {
  const phone = toWhatsappPhone(order.clientPhone);
  if (!phone) return null;
  return { phone, message: buildOrderPaidWhatsappMessage(order) };
}

async function webhookUrl(sellerCode?: string | null): Promise<string> {
  const { resolveWhatsappWebhookUrl } = await import("./whatsapp-line");
  return resolveWhatsappWebhookUrl({
    sellerCode,
    env: "N8N_ORDER_PAID_WEBHOOK_URL",
    setting: N8N_ORDER_PAID_WEBHOOK_SETTING,
    envPoly: "N8N_ORDER_PAID_WEBHOOK_URL_POLY",
    settingPoly: "n8n_order_paid_webhook_url_poly",
  });
}

async function claimSend(orderId: string): Promise<boolean> {
  const { db, ordersTable } = await database();
  const result = await db
    .update(ordersTable)
    .set({ paidWhatsappSentAt: new Date() })
    .where(and(eq(ordersTable.id, orderId), isNull(ordersTable.paidWhatsappSentAt)));
  return mysqlAffectedRows(result) > 0;
}

async function releaseClaim(orderId: string): Promise<void> {
  const { db, ordersTable } = await database();
  await db
    .update(ordersTable)
    .set({ paidWhatsappSentAt: null })
    .where(eq(ordersTable.id, orderId));
}

/** Manda o WhatsApp do pedido pago uma vez. A filmagem vai no próprio texto. Falha não segura checkout, PIX nem o admin. */
export async function sendOrderPaidWhatsapp(orderId: string): Promise<{ sent: boolean; error?: string }> {
  const id = String(orderId || "").trim();
  if (!id) return { sent: false, error: "missing_id" };
  try {
    const { db, ordersTable } = await database();
    const rows = await db.select().from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
    const order = rows[0];
    if (!order) return { sent: false, error: "not_found" };

    const url = await webhookUrl(order.sellerCode);
    if (!(await whatsappNoticeConfigured("pedido_pago", url))) return { sent: false, error: "not_configured" };

    const payload = orderPaidWhatsappPayload(order);
    if (!payload) return { sent: false, error: "missing_phone" };

    const claimed = await claimSend(id);
    if (!claimed) return { sent: false, error: "already_sent" };

    const result = await dispatchWhatsappNotice({
      origin: "pedido_pago",
      instance: whatsappInstanceForSeller(order.sellerCode),
      phone: payload.phone,
      kind: "text",
      message: payload.message,
      n8nUrl: url,
      n8nBody: payload,
    });
    if (result.ok) return { sent: true };

    await releaseClaim(id).catch(() => {});
    console.warn("[WhatsApp pago] falha", id, result.error || "request_failed");
    return { sent: false, error: result.error || "request_failed" };
  } catch (err) {
    console.error("[WhatsApp pago] sync", id, err instanceof Error ? err.message : err);
    return { sent: false, error: "exception" };
  }
}

export type PaidWhatsappQueueHooks = {
  sendPaid?: (orderId: string) => void;
  scheduleFilmagem?: (orderId: string) => Promise<{ queued: boolean; error?: string }>;
};

/**
 * `firstPaid` só no instante em que o pedido vira pago. Repetição e pedido antigo ficam de fora.
 * O aviso de pago continua em segundo plano. A filmagem espera o retorno, para o status pago já estar gravado.
 */
export async function queueOrderPaidWhatsapp(
  orderId: string | null | undefined,
  firstPaid = false,
  hooks?: PaidWhatsappQueueHooks,
): Promise<void> {
  const id = String(orderId || "").trim();
  if (!id) return;
  if (hooks?.sendPaid) hooks.sendPaid(id);
  else void sendOrderPaidWhatsapp(id);
  if (!firstPaid) return;
  try {
    const schedule = hooks?.scheduleFilmagem ?? (async (orderIdToSchedule: string) => {
      const { scheduleFilmagemPaidNotice } = await import("./order-filmagem-whatsapp");
      return scheduleFilmagemPaidNotice(orderIdToSchedule);
    });
    await schedule(id);
  } catch (err) {
    const message = err instanceof Error ? err.message : "falha";
    console.warn(
      "[WhatsApp filmagem] não agendou",
      id,
      message.replace(/\d{8,}/g, (digits) => `****${digits.slice(-4)}`).slice(0, 160),
    );
  }
}
