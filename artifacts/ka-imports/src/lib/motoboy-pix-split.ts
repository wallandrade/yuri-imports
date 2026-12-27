/**
 * Motoboy: o Pix do checkout cobra só a entrega; o resto do pedido o cliente
 * paga quando o motoboy chega. Mesma conta da API (motoboy-pix-split.ts do
 * api-server): ligado no admin, motoboy com taxa e carrinho acima da taxa.
 * Quem decide o valor do Pix é a API; aqui é só para mostrar ao cliente.
 */

export const MOTOBOY_PIX_DELIVERY_ONLY_KEY = "checkout_motoboy_pix_delivery_only";

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

export function parseMotoboyPixDeliveryOnly(value: string | null | undefined): boolean {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes";
}

export type MotoboyPixSplit = { pixAmount: number; dueOnDelivery: number };

export function splitMotoboyPixPayment(input: {
  enabled: boolean;
  isMotoboy: boolean;
  shippingCost: number;
  payable: number;
}): MotoboyPixSplit | null {
  if (!input.enabled || !input.isMotoboy) return null;
  const fee = money(Number(input.shippingCost));
  const payable = money(Number(input.payable));
  if (!Number.isFinite(fee) || !Number.isFinite(payable)) return null;
  if (fee < 0.01) return null;
  if (payable <= fee + 0.009) return null;
  return { pixAmount: fee, dueOnDelivery: money(payable - fee) };
}

/** Saldo na entrega vindo da API (0 quando não há). */
export function dueOnDeliveryAmount(value: unknown): number {
  if (value == null || value === "") return 0;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0.01 ? money(n) : 0;
}

/** Mesma regra da API (isMotoboyShippingType): o nome do frete começa com "motoboy". */
export function isMotoboyShippingName(value: unknown): boolean {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .startsWith("motoboy");
}
