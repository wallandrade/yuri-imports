import crypto from "crypto";

/**
 * Pix pela chave da própria loja (Inter), sem gateway. Só a parte sem banco.
 *
 * - O checkout gera um "copia e cola" e um QR com o valor exato do pedido.
 * - Cada pedido ganha um desconto de identificação de 1 a 9 centavos (pago
 *   pela loja; os primeiros pedidos, de 24/12, tiveram os centavos somados),
 *   escolhido para que nenhum outro pedido em aberto (candidato a conferência com o extrato) tenha o
 *   mesmo valor final. Assim o Pix que chega no Inter, lido pelo Banco MCP,
 *   acha o pedido só pelo valor, mesmo quando outra pessoa paga.
 * - O pedido fica com transactionId "chave_<hex>": a tela do Pix funciona
 *   igual (consulta o status no banco da loja) e nenhum webhook de gateway
 *   consegue marcar esse pedido como pago.
 * - NUNCA marca pago. O Banco MCP só grava "Depósito confirmado 100%".
 */

export const PIX_CHAVE_TX_PREFIX = "chave_";
export const PIX_CHAVE_SETTING_KEY = "checkout_store_pix_chave_enabled";

/** Pedidos de até 7 dias atrás contam (janela da conferência: 5 dias + folga). */
export const PIX_UNIQUE_CENTS_WINDOW_DAYS = 7;
export const PIX_UNIQUE_CENTS_MIN = 1;
export const PIX_UNIQUE_CENTS_MAX = 99;
/**
 * Desconto de identificação dos pedidos novos: só de 1 a 9 centavos, para a
 * loja perder pouco (em média R$ 0,05 por pedido). Com 9 pedidos em aberto do
 * mesmo valor, o próximo sai sem desconto e fica para conferência manual.
 * PIX_UNIQUE_CENTS_MAX (99) segue valendo para ler os pedidos já gravados.
 */
export const PIX_UNIQUE_DISCOUNT_MAX = 9;

/**
 * A Ka usa o Pix pela chave na MESMA conta Inter e gera sempre valor final
 * com centavos ÍMPARES. A Yuri fica com os PARES, para um Pix de uma loja
 * nunca casar só pelo valor com um pedido da outra.
 */
export function isYuriPixAmountCents(cents: number): boolean {
  return Number.isSafeInteger(cents) && cents > 0 && cents % 2 === 0;
}

export function isPixChaveTransactionId(transactionId: string | null | undefined): boolean {
  return String(transactionId || "").startsWith(PIX_CHAVE_TX_PREFIX);
}

export function newPixChaveTransactionId(): string {
  return `${PIX_CHAVE_TX_PREFIX}${crypto.randomBytes(12).toString("hex")}`;
}

export function parseChaveEnabledSetting(value: string | null | undefined): boolean {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes";
}

/**
 * Desconto de identificação (1 a 9 centavos, pago pela loja) para tirar de
 * `baseCents`: o valor final (base − d) tem centavos PARES (os ímpares são
 * da Ka, na mesma conta Inter), não pode ser igual a nenhum de
 * `takenTotalsCents` e fica sempre em pelo menos R$ 0,01 (pedido abaixo de
 * R$ 0,10 ganha no máximo base − 1 centavos). Sorteia entre os livres. Sem
 * nenhum livre, null (o pedido sai sem desconto e não vale o casamento só
 * pelo valor). Devolve o desconto positivo; o pedido grava −d.
 */
export function pickUniqueCents(
  baseCents: number,
  takenTotalsCents: Iterable<number>,
  random: (n: number) => number = (n) => crypto.randomInt(n),
): number | null {
  if (!Number.isSafeInteger(baseCents) || baseCents <= PIX_UNIQUE_CENTS_MIN) return null;
  const taken = new Set<number>();
  for (const value of takenTotalsCents) {
    if (Number.isFinite(value)) taken.add(Math.round(value));
  }
  const maxDiscount = Math.min(PIX_UNIQUE_DISCOUNT_MAX, baseCents - 1);
  const free: number[] = [];
  for (let c = PIX_UNIQUE_CENTS_MIN; c <= maxDiscount; c++) {
    const finalCents = baseCents - c;
    if (!isYuriPixAmountCents(finalCents)) continue;
    if (!taken.has(finalCents)) free.push(c);
  }
  if (free.length === 0) return null;
  const index = random(free.length);
  return free[Math.min(free.length - 1, Math.max(0, Math.floor(index)))]!;
}

export function centsToMoneyString(cents: number): string {
  const value = Math.round(cents);
  return `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
}

/**
 * Ajuste de identificação gravado no pedido de Pix pela chave, em centavos e
 * com sinal: negativo é desconto (pedidos a partir de agora, ex.: −71), e
 * positivo são os centavos somados dos primeiros pedidos (24/12). Fora de
 * 1 a 99 (em módulo), 0.
 */
export function orderPixUniqueCents(row: { pixUniqueCents?: number | string | null }): number {
  const n = Number(row.pixUniqueCents);
  if (!Number.isInteger(n)) return 0;
  const abs = Math.abs(n);
  if (abs < PIX_UNIQUE_CENTS_MIN || abs > PIX_UNIQUE_CENTS_MAX) return 0;
  return n;
}

/**
 * A tela do Pix pode mostrar "Pix recebido, estamos confirmando" quando o
 * pedido é de Pix pela chave, ainda não está pago/cancelado e o Pix já foi
 * achado no extrato ("Depósito confirmado 100%", valor exato). Só o dono do
 * transactionId "chave_…" (24 hex aleatórios, guardado no navegador de quem
 * comprou) consulta isso. Não muda o status do pedido.
 */
export function pixChaveDepositFound(row: {
  transactionId?: string | null;
  status?: string | null;
  bankDepositMatchStatus?: string | null;
  bankDepositFitid?: string | null;
} | null | undefined): boolean {
  if (!row || !isPixChaveTransactionId(row.transactionId)) return false;
  const status = String(row.status || "").toLowerCase();
  if (status !== "pending" && status !== "awaiting_payment") return false;
  const match = String(row.bankDepositMatchStatus || "");
  return (match === "confirmed_100" || match === "ok") && Boolean(String(row.bankDepositFitid || "").trim());
}
