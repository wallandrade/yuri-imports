import crypto from "crypto";

/**
 * Pix pela chave da própria loja (Inter), sem gateway. Só a parte sem banco.
 *
 * - O checkout gera um "copia e cola" e um QR com o valor exato do pedido.
 * - Cada pedido ganha de 1 a 99 centavos a mais, escolhidos para que nenhum
 *   outro pedido em aberto (candidato a conferência com o extrato) tenha o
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
 * Centavos para somar a `baseCents`: o valor final (base + c) não pode ser
 * igual a nenhum de `takenTotalsCents`. Sorteia entre os livres. Sem nenhum
 * livre, null (o pedido sai sem centavos e não vale o casamento só pelo valor).
 */
export function pickUniqueCents(
  baseCents: number,
  takenTotalsCents: Iterable<number>,
  random: (n: number) => number = (n) => crypto.randomInt(n),
): number | null {
  if (!Number.isSafeInteger(baseCents) || baseCents <= 0) return null;
  const taken = new Set<number>();
  for (const value of takenTotalsCents) {
    if (Number.isFinite(value)) taken.add(Math.round(value));
  }
  const free: number[] = [];
  for (let c = PIX_UNIQUE_CENTS_MIN; c <= PIX_UNIQUE_CENTS_MAX; c++) {
    if (!taken.has(baseCents + c)) free.push(c);
  }
  if (free.length === 0) return null;
  const index = random(free.length);
  return free[Math.min(free.length - 1, Math.max(0, Math.floor(index)))]!;
}

export function centsToMoneyString(cents: number): string {
  const value = Math.round(cents);
  return `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
}

/** Centavos gravados no pedido, só quando é pedido de Pix pela chave (1–99). */
export function orderPixUniqueCents(row: { pixUniqueCents?: number | string | null }): number {
  const n = Number(row.pixUniqueCents);
  if (!Number.isInteger(n) || n < PIX_UNIQUE_CENTS_MIN || n > PIX_UNIQUE_CENTS_MAX) return 0;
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
