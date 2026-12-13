import { toWhatsappPhone } from "./order-paid-whatsapp";
import {
  decideShopeeInbound,
  extractShopeeOrderId,
  phonesMatch,
  supportMessageHasShopeeId,
  reviewSummary,
  shopeeRouteCustomerReply,
  type ShopeeInboundMotivo,
} from "./shopee-route-core";

export type ShopeeRouteInboundOrder = {
  id: string;
  orderNumber: number | null;
  clientPhone: string;
  shopeeRouteRequestedAt: Date | null;
  shopeeOrderId: string | null;
  shopeeRouteReviewReason: string | null;
  shopeeWalletCreditedAt: Date | null;
  enviado: boolean | null;
  inventoryReserved: boolean | null;
};

export type ShopeeRouteInboundStore = {
  listAwaiting(): Promise<ShopeeRouteInboundOrder[]>;
  listByShopeeOrderId(id: string): Promise<ShopeeRouteInboundOrder[]>;
  reload(id: string): Promise<ShopeeRouteInboundOrder | null>;
  assignShopeeOrderId(id: string, shopeeOrderId: string): Promise<void>;
  markReview(id: string, motivo: string): Promise<{ changed: boolean }>;
  markEnviado(id: string): Promise<{ already: boolean; blocked?: boolean }>;
  addEvent(event: {
    orderId: string;
    action: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
};

export type ShopeeRouteInboundResult =
  | {
    ok: true;
    ja_processado: boolean;
    mensagem_para_cliente: string;
    order: ShopeeRouteInboundOrder;
  }
  | { ok: false; motivo: ShopeeInboundMotivo };

type SupportDeps = {
  hasAwaiting: (phone: string) => Promise<boolean>;
  receive: (input: { telefone: string; texto: string }) => Promise<
    | { ok: true; ja_processado: boolean; mensagem_para_cliente: string }
    | { ok: false; motivo: string }
  >;
  send: (message: string) => Promise<boolean>;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

function readText(body: Record<string, unknown>): string {
  const text = asRecord(body.text);
  const nested = text.message;
  if (typeof nested === "string") return nested.trim();
  if (typeof body.message === "string") return body.message.trim();
  return "";
}

function readChoice(body: Record<string, unknown>): string {
  const list = asRecord(body.listResponseMessage);
  const buttons = asRecord(body.buttonsResponseMessage);
  return String(list.selectedRowId || buttons.buttonId || "").trim();
}

function orderLabel(order: { orderNumber: number | null; id: string }): string {
  return order.orderNumber != null ? String(order.orderNumber) : order.id;
}

function customerText(body: Record<string, unknown>): { phone: string; text: string } | null {
  if (truthy(body.fromMe) || truthy(body.isGroup) || truthy(body.isNewsletter)) return null;
  if (truthy(body.isStatusReply)) return null;
  const type = String(body.type ?? "").toLowerCase();
  if (type.includes("status")) return null;
  if (readChoice(body)) return null;
  const text = readText(body);
  if (!text) return null;
  const phone = toWhatsappPhone(String(body.phone ?? ""));
  if (!phone) return null;
  return { phone, text };
}

export async function executeShopeeRouteInbound(
  input: { telefone: string; texto: string },
  store: ShopeeRouteInboundStore,
): Promise<ShopeeRouteInboundResult> {
  const telefone = String(input.telefone || "").trim();
  if (!telefone || !phonesMatch(telefone, telefone)) {
    return { ok: false, motivo: "payload_invalido" };
  }
  const extracted = extractShopeeOrderId(input.texto);
  if (!supportMessageHasShopeeId(input.texto)) {
    return { ok: false, motivo: extracted.motivo || "id_invalido" };
  }
  const awaitingRows = await store.listAwaiting();
  const awaiting = awaitingRows
    .filter((row) => phonesMatch(row.clientPhone, telefone))
    .map((row) => ({ id: row.id, shopeeOrderId: row.shopeeOrderId }));
  const sameIdRows = extracted.id ? await store.listByShopeeOrderId(extracted.id) : [];
  const sameId = sameIdRows
    .filter((row) => phonesMatch(row.clientPhone, telefone))
    .map((row) => ({ id: row.id, shopeeOrderId: row.shopeeOrderId }));
  const decision = decideShopeeInbound({
    motivoId: extracted.motivo,
    shopeeOrderId: extracted.id,
    awaiting,
    sameId,
  });
  if (!decision.ok) {
    for (const id of decision.revisarIds) {
      const review = await store.markReview(id, decision.motivo);
      if (!review.changed) continue;
      await store.addEvent({
        orderId: id,
        action: "shopee_route_review",
        payload: { motivo: decision.motivo, summary: reviewSummary(decision.motivo) },
      });
    }
    return { ok: false, motivo: decision.motivo };
  }

  const current = await store.reload(decision.orderId);
  if (!current || !phonesMatch(current.clientPhone, telefone)) {
    return { ok: false, motivo: "nenhum_pedido" };
  }
  const alreadySame = String(current.shopeeOrderId || "") === decision.shopeeOrderId;
  if (!alreadySame || current.shopeeRouteReviewReason) {
    await store.assignShopeeOrderId(current.id, decision.shopeeOrderId);
  }
  if (!alreadySame) {
    await store.addEvent({
      orderId: current.id,
      action: "shopee_route_id",
      payload: { shopeeOrderId: decision.shopeeOrderId, summary: `ID ${decision.shopeeOrderId}` },
    });
  }
  const marked = await store.markEnviado(current.id);
  if (marked.blocked) {
    const saved = (await store.reload(current.id)) || current;
    return {
      ok: true,
      ja_processado: decision.jaProcessado || alreadySame,
      order: saved,
      mensagem_para_cliente: shopeeRouteCustomerReply({
        pedido: orderLabel(saved),
        shopeeOrderId: decision.shopeeOrderId,
      }),
    };
  }
  if (!marked.already) {
    await store.addEvent({
      orderId: current.id,
      action: "enviado",
      payload: { from: false, to: true, via: "shopee_route", summary: "Rota Shopee, sem baixa de estoque" },
    });
  }
  const saved = (await store.reload(current.id)) || {
    ...current,
    shopeeOrderId: decision.shopeeOrderId,
    shopeeRouteReviewReason: null,
    enviado: true,
  };
  return {
    ok: true,
    ja_processado: decision.jaProcessado || alreadySame,
    order: saved,
    mensagem_para_cliente: shopeeRouteCustomerReply({
      pedido: orderLabel(saved),
      shopeeOrderId: decision.shopeeOrderId,
    }),
  };
}

async function handleShopeeOnSupportMessageInner(
  body: Record<string, unknown>,
  deps: SupportDeps,
): Promise<"stop" | "continue"> {
  const customer = customerText(body);
  if (!customer) return "continue";
  if (!supportMessageHasShopeeId(customer.text)) return "continue";
  if (!await deps.hasAwaiting(customer.phone)) return "continue";
  const result = await deps.receive({ telefone: customer.phone, texto: customer.text.slice(0, 2000) });
  if (!result.ok) return "continue";
  if (result.ja_processado) return "stop";
  const delivered = await deps.send(result.mensagem_para_cliente);
  if (!delivered) {
    console.warn("[WHATSAPP_SUPPORT] Rota Shopee seguiu o atendimento");
    return "continue";
  }
  return "stop";
}

export async function handleShopeeOnSupportMessage(
  body: unknown,
  deps: SupportDeps,
): Promise<"stop" | "continue"> {
  try {
    return await handleShopeeOnSupportMessageInner(asRecord(body), deps);
  } catch {
    console.warn("[WHATSAPP_SUPPORT] Rota Shopee seguiu o atendimento");
    return "continue";
  }
}
