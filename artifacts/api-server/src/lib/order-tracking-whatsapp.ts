import { eq } from "drizzle-orm";
import { isCustomerTrackingCode } from "./reportana-payload";
import { toWhatsappMarkup, toWhatsappPhone } from "./order-paid-whatsapp";
import { dispatchWhatsappNotice, whatsappNoticeConfigured } from "./whatsapp-dispatch";
import { whatsappInstanceForSeller } from "./whatsapp-outbound-policy";

export const N8N_TRACKING_WEBHOOK_SETTING = "n8n_tracking_webhook_url";
const ENVIOECOM_TRACKING_ORIGIN = "https://envioecomrastreio.com.br";

/** Página pública da EnvioEcom. Código EC não vira link. */
export function envioecomTrackingUrl(code: string | null | undefined): string {
  const value = String(code || "").trim();
  if (!isCustomerTrackingCode(value)) return "";
  return `${ENVIOECOM_TRACKING_ORIGIN}/${encodeURIComponent(value)}`;
}

async function database() {
  const { db, ordersTable } = await import("@workspace/db");
  return { db, ordersTable };
}

export function parseSentTrackingCodes(raw: string | null | undefined): string[] {
  const text = String(raw || "").trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => String(item || "").trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export function trackingCodeKey(raw: string | null | undefined): string {
  return String(raw || "").trim().toUpperCase();
}

/** Códigos novos de verdade. EC e o código que já era o mesmo ficam de fora. */
export function trackingCodesToAnnounce(previous: string | null | undefined, next: string | null | undefined, alreadySent: string[]): string[] {
  const code = String(next || "").trim();
  if (!isCustomerTrackingCode(code)) return [];
  if (trackingCodeKey(previous) === trackingCodeKey(code)) return [];
  const sent = new Set(alreadySent.map(trackingCodeKey));
  if (sent.has(trackingCodeKey(code))) return [];
  return [code];
}

/** "1 dia útil", "5 dias úteis". Sem número válido, nada. */
export function deliveryDaysLabel(raw: unknown): string {
  const days = Math.floor(Number(raw));
  if (!Number.isFinite(days) || days < 1 || days > 90) return "";
  return days === 1 ? "1 dia útil" : `${days} dias úteis`;
}

/** Nome do vendedor numa linha só, sem asterisco nem quebra que mexa no texto do WhatsApp. */
export function cleanSellerName(raw: string | null | undefined): string {
  return String(raw || "").replace(/[*_~`]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
}

export function buildTrackingWhatsappMessage(input: {
  clientName?: string | null;
  orderNumber?: number | null;
  orderId?: string | null;
  trackingCode: string;
  deliveryDays?: number | null;
  sellerName?: string | null;
}): string {
  const firstName = String(input.clientName || "Cliente").trim().split(/\s+/)[0] || "Cliente";
  const reference = input.orderNumber != null && Number(input.orderNumber) > 0
    ? String(input.orderNumber)
    : String(input.orderId || "").trim() || "-";
  const code = String(input.trackingCode || "").trim();
  const link = envioecomTrackingUrl(code);
  const lines = [
    `📦 **${firstName}, seu código de rastreio chegou!**`,
    "",
    `Pedido #${reference}`,
    `Código: **${code}**`,
  ];
  if (link) lines.push(link);
  const prazo = deliveryDaysLabel(input.deliveryDays);
  const seller = cleanSellerName(input.sellerName);
  if (prazo || seller) lines.push("");
  if (prazo) lines.push(`🗓️ Prazo de entrega da transportadora: até **${prazo}** após a postagem`);
  if (seller) lines.push(`👤 Seu vendedor: **${seller}**`);
  lines.push("", "Você já pode acompanhar a movimentação do seu pedido. 📲");
  return toWhatsappMarkup(lines.join("\n"));
}

async function webhookUrl(sellerCode?: string | null): Promise<string> {
  const { resolveWhatsappWebhookUrl } = await import("./whatsapp-line");
  return resolveWhatsappWebhookUrl({
    sellerCode,
    env: "N8N_TRACKING_WEBHOOK_URL",
    setting: N8N_TRACKING_WEBHOOK_SETTING,
    envPoly: "N8N_TRACKING_WEBHOOK_URL_POLY",
    settingPoly: "n8n_tracking_webhook_url_poly",
  });
}

/** Nome que o vendedor tem no Admin (Vendedores). Pedido sem vendedor ou falha: vazio. */
async function sellerDisplayName(sellerCode: string | null | undefined): Promise<string> {
  const slug = String(sellerCode || "").trim().toLowerCase();
  if (!slug) return "";
  try {
    const { db, sellersTable } = await import("@workspace/db");
    const rows = await db
      .select({ displayName: sellersTable.displayName })
      .from(sellersTable)
      .where(eq(sellersTable.slug, slug))
      .limit(1);
    return cleanSellerName(rows[0]?.displayName);
  } catch {
    return "";
  }
}

async function rememberSentCodes(orderId: string, codes: string[]): Promise<void> {
  const { db, ordersTable } = await database();
  const rows = await db
    .select({ trackingWhatsappCodes: ordersTable.trackingWhatsappCodes })
    .from(ordersTable)
    .where(eq(ordersTable.id, orderId))
    .limit(1);
  const current = parseSentTrackingCodes(rows[0]?.trackingWhatsappCodes);
  const seen = new Set(current.map(trackingCodeKey));
  const next = [...current];
  for (const code of codes) {
    if (seen.has(trackingCodeKey(code))) continue;
    seen.add(trackingCodeKey(code));
    next.push(code);
  }
  await db
    .update(ordersTable)
    .set({ trackingWhatsappCodes: JSON.stringify(next) })
    .where(eq(ordersTable.id, orderId));
}

/** Avisa cada código novo. O mesmo código não sai de novo. Falha não segura etiqueta nem sync. */
export async function sendTrackingWhatsapp(orderId: string, codes: string[]): Promise<{ sent: number; error?: string }> {
  const id = String(orderId || "").trim();
  const wanted = [...new Set(codes.map((code) => String(code || "").trim()).filter(isCustomerTrackingCode))];
  if (!id || wanted.length === 0) return { sent: 0, error: "nothing" };
  try {
    const { db, ordersTable } = await database();
    const rows = await db.select().from(ordersTable).where(eq(ordersTable.id, id)).limit(1);
    const order = rows[0];
    if (!order) return { sent: 0, error: "not_found" };

    const url = await webhookUrl(order.sellerCode);
    if (!(await whatsappNoticeConfigured("rastreio", url))) return { sent: 0, error: "not_configured" };

    const phone = toWhatsappPhone(order.clientPhone);
    if (!phone) return { sent: 0, error: "missing_phone" };

    const already = parseSentTrackingCodes(order.trackingWhatsappCodes);
    const pending = wanted.filter((code) => trackingCodesToAnnounce("", code, already).length > 0);
    if (pending.length === 0) return { sent: 0, error: "already_sent" };

    await rememberSentCodes(id, pending);
    const sellerName = await sellerDisplayName(order.sellerCode);

    let sent = 0;
    const failed: string[] = [];
    for (const code of pending) {
      const message = buildTrackingWhatsappMessage({
        clientName: order.clientName,
        orderNumber: order.orderNumber,
        orderId: order.id,
        trackingCode: code,
        deliveryDays: order.envioecomDeliveryDays,
        sellerName,
      });
      const result = await dispatchWhatsappNotice({
        origin: "rastreio",
        instance: whatsappInstanceForSeller(order.sellerCode),
        phone,
        kind: "text",
        message,
        n8nUrl: url,
        n8nBody: { phone, message },
      });
      if (result.ok) sent += 1;
      else {
        failed.push(code);
        console.warn("[WhatsApp rastreio] falha", id, result.error || "request_failed");
      }
    }

    if (failed.length > 0) {
      const kept = pending.filter((code) => !failed.some((item) => trackingCodeKey(item) === trackingCodeKey(code)));
      const restored = [
        ...already,
        ...kept.filter((code) => !already.some((item) => trackingCodeKey(item) === trackingCodeKey(code))),
      ];
      const { db: dbAgain, ordersTable: ordersAgain } = await database();
      await dbAgain
        .update(ordersAgain)
        .set({ trackingWhatsappCodes: JSON.stringify(restored) })
        .where(eq(ordersAgain.id, id));
      return { sent, error: "partial" };
    }
    return { sent };
  } catch (err) {
    console.error("[WhatsApp rastreio] sync", id, err instanceof Error ? err.message : err);
    return { sent: 0, error: "exception" };
  }
}

export function queueTrackingWhatsapp(orderId: string | null | undefined, codes: string[]): void {
  const id = String(orderId || "").trim();
  if (!id || codes.length === 0) return;
  void sendTrackingWhatsapp(id, codes);
}

/** Compara o código anterior com o que acabou de ser gravado. */
export function announceTrackingCode(
  orderId: string | null | undefined,
  previous: string | null | undefined,
  next: string | null | undefined,
): void {
  const pending = trackingCodesToAnnounce(previous, next, []);
  if (pending.length === 0) return;
  queueTrackingWhatsapp(orderId, pending);
}
