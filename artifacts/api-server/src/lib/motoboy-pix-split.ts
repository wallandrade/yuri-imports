/**
 * Motoboy: o Pix do checkout cobra só a entrega; o resto do pedido o cliente
 * paga quando o motoboy chega. Só a parte sem banco de dados.
 *
 * Desenho (mesma convenção do saldo da loja e do crédito de afiliado):
 * - `total` do pedido continua sendo o valor cobrado no Pix (aqui, a taxa do
 *   motoboy, menos o desconto de identificação do Pix pela chave quando ele
 *   está ligado). Assim o gateway, o Pix pela chave, o Banco MCP, a
 *   Conciliação PIX e o extrato do grupo conferem o valor certo sem mudança.
 * - `amount_due_on_delivery` guarda o saldo que o cliente paga na entrega.
 *   Vazio (null) = pedido comum. Comissão e faturamento somam os dois.
 * - Liga e desliga no admin (Fretes > Motoboy). Desligado: igual a hoje.
 * - Ligado, o "Frete grátis Motoboy" não vale (o motoboy nunca sai grátis).
 * - Taxa zero vinda da cobertura ou carrinho que não passa da taxa: o Pix
 *   cobra tudo, como hoje.
 */

export const MOTOBOY_PIX_DELIVERY_ONLY_KEY = "checkout_motoboy_pix_delivery_only";

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

export function parseMotoboyPixDeliveryOnly(value: string | null | undefined): boolean {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes";
}

export type MotoboyPixSplit = {
  /** Cobrado agora no Pix (a taxa do motoboy). */
  pixAmount: number;
  /** O cliente paga na entrega. */
  dueOnDelivery: number;
};

/**
 * Divide o que falta pagar (já sem saldo da loja e crédito de afiliado) entre
 * o Pix de agora (a taxa do motoboy) e o saldo na entrega. null = não divide
 * (o Pix cobra tudo, como hoje).
 */
export function splitMotoboyPixPayment(input: {
  enabled: boolean;
  isMotoboy: boolean;
  /** Taxa do motoboy gravada no pedido. */
  shippingCost: number;
  /** O que falta pagar do pedido depois do saldo da loja e do crédito de afiliado. */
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

/**
 * A taxa que o navegador mandou é a da cobertura do endereço? Na Yuri o
 * checkout ainda recebe a taxa do navegador; para cobrar só a entrega no Pix
 * a taxa tem que bater com a cobertura que a API calcula agora. Se não bater
 * (ou a cobertura não achar o endereço), não divide: o Pix cobra tudo.
 */
export function motoboyFeeMatchesCoverage(fee: number, coveragePrice: number | null | undefined): boolean {
  if (coveragePrice == null) return false;
  const a = money(Number(fee));
  const b = money(Number(coveragePrice));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (b < 0.01) return false;
  return Math.abs(a - b) <= 0.009;
}

/** Saldo na entrega gravado no pedido (0 quando não há ou é inválido). */
export function orderDueOnDelivery(row: { amountDueOnDelivery?: unknown } | null | undefined): number {
  if (!row || row.amountDueOnDelivery == null || row.amountDueOnDelivery === "") return 0;
  const n = Number(row.amountDueOnDelivery);
  return Number.isFinite(n) && n > 0 ? money(n) : 0;
}

/** O pedido foi dividido no checkout (Pix só da entrega). */
export function isDeliveryBalanceOrder(row: { amountDueOnDelivery?: unknown } | null | undefined): boolean {
  if (!row || row.amountDueOnDelivery == null || row.amountDueOnDelivery === "") return false;
  return Number.isFinite(Number(row.amountDueOnDelivery));
}

/** Valor do pedido inteiro: o que foi cobrado no Pix mais o saldo na entrega. */
export function orderSaleValue(row: { total?: unknown; amountDueOnDelivery?: unknown }): number {
  const total = Number(row.total ?? 0);
  return money((Number.isFinite(total) ? total : 0) + orderDueOnDelivery(row));
}

/**
 * Edição no admin de um pedido dividido: o Pix já cobrado (total) não muda;
 * o que muda é o saldo na entrega. `fullPayable` é o valor novo do pedido
 * inteiro já sem saldo da loja e crédito de afiliado. Devolve null quando o
 * pedido novo fica abaixo do Pix: aí o pedido deixa de ser dividido e segue
 * a regra de sobra de sempre da edição.
 */
export function deliveryBalanceAfterEdit(input: { fullPayable: number; pixPortion: number }): number | null {
  const full = money(Math.max(0, Number(input.fullPayable) || 0));
  const pix = money(Math.max(0, Number(input.pixPortion) || 0));
  if (full + 0.009 < pix) return null;
  return money(Math.max(0, full - pix));
}

export function brl(value: number): string {
  return `R$ ${money(value).toFixed(2).replace(".", ",")}`;
}
