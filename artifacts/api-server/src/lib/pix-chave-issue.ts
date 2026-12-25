import { buildStaticPixBrCode, type PixStaticConfig } from "./pix-brcode";
import {
  PIX_UNIQUE_DISCOUNT_MAX,
  PIX_UNIQUE_CENTS_WINDOW_DAYS,
  centsToMoneyString,
  newPixChaveTransactionId,
  pickUniqueCents,
} from "./pix-chave";
import { mysqlAffectedRows } from "./mysql-affected-rows";
import { mysqlRows } from "./mysql-rows";
import { qrSvgDataUrl } from "./qr-code";

/**
 * Núcleo do Pix pela chave da loja, sem depender do pool do banco: recebe
 * uma conexão (a mesma do lock nomeado) e faz lock → centavos → gravação →
 * soltar o lock. Separado do pix-chave-store.ts pra poder ser testado com
 * uma conexão de mentira no formato do mysql2 ([linhas, campos]).
 */

export const UNIQUE_CENTS_LOCK = "yuri_pix_unique_cents";
const UNIQUE_CENTS_LOCK_WAIT_SECONDS = 10;

/** O que precisamos de uma conexão mysql2: query devolve [linhas, campos] (ou ResultSetHeader). */
export type ChaveConn = { query: (sql: string, params?: unknown[]) => Promise<unknown> };

export type IssuedChavePix = {
  transactionId: string;
  pixCode: string;
  qrDataUrl: string;
  amountCents: number;
  uniqueCents: number | null;
  /** O lock foi pego (sem ele, o pedido sai sem centavos). */
  locked: boolean;
};

function chaveLog(event: Record<string, unknown>): void {
  console.log("[PIX chave]", JSON.stringify(event));
}

/** GET_LOCK devolveu 1. Aceita o resultado inteiro do mysql2 ou só as linhas. */
export function namedLockAcquired(result: unknown): boolean {
  return Number(mysqlRows(result)[0]?.got) === 1;
}

async function takenTotalsNear(conn: ChaveConn, orderId: string, baseCents: number, now: Date): Promise<number[]> {
  const since = new Date(now.getTime() - PIX_UNIQUE_CENTS_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  // Os pedidos que a conferência com o extrato considera (sem cobrança de
  // gateway, ou Pix pela chave, ou Pix pelo WhatsApp) e que ainda não têm
  // depósito gravado: o valor final não pode bater com nenhum deles.
  const result = await conn.query(
    `SELECT ROUND(total * 100) AS cents
     FROM orders
     WHERE id <> ?
       AND status <> 'cancelled'
       AND created_at >= ?
       AND ROUND(total * 100) BETWEEN ? AND ?
       AND (transaction_id IS NULL OR transaction_id = '' OR transaction_id LIKE 'chave\\_%' OR payment_method = 'whatsapp_pix')
       AND (bank_deposit_match_status IS NULL OR bank_deposit_match_status NOT IN ('ok', 'confirmed_100'))`,
    [orderId, since, Math.max(1, baseCents - PIX_UNIQUE_DISCOUNT_MAX), Math.max(1, baseCents - 1)],
  );
  return mysqlRows(result).map((row) => Number(row.cents)).filter((n) => Number.isFinite(n));
}

/**
 * Escolhe os centavos, grava o valor final, o "copia e cola" e o
 * transactionId "chave_" no pedido (que precisa estar "pending") e devolve
 * o QR. Lança se o pedido mudou no meio. O lock é SEMPRE soltado no fim,
 * mesmo quando a leitura da resposta do GET_LOCK falha ou algo lança.
 */
export async function issueChavePixWithConn(
  conn: ChaveConn,
  params: {
    config: PixStaticConfig;
    orderId: string;
    baseCents: number;
    now?: Date;
    random?: (n: number) => number;
  },
): Promise<IssuedChavePix> {
  const baseCents = Math.round(params.baseCents);
  if (!Number.isSafeInteger(baseCents) || baseCents <= 0) throw new Error("Valor do pedido inválido para o Pix.");

  let lockRequested = false;
  try {
    lockRequested = true;
    const locked = namedLockAcquired(
      await conn.query(`SELECT GET_LOCK(?, ?) AS got`, [UNIQUE_CENTS_LOCK, UNIQUE_CENTS_LOCK_WAIT_SECONDS]),
    );

    // Ajuste com sinal gravado no pedido: −d (desconto de identificação pago pela loja).
    let uniqueCents: number | null = null;
    if (locked) {
      const taken = await takenTotalsNear(conn, params.orderId, baseCents, params.now ?? new Date());
      const discount = pickUniqueCents(baseCents, taken, params.random);
      uniqueCents = discount == null ? null : -discount;
    }
    if (uniqueCents == null) {
      chaveLog({ result: locked ? "no_free_cents" : "lock_busy", orderId: params.orderId, baseCents });
    }

    const amountCents = baseCents + (uniqueCents ?? 0);
    const transactionId = newPixChaveTransactionId();
    // txid "***" (padrão do Banco Central para QR estático): o banco de
    // destino pode recusar um txid próprio num QR que ele não criou. O
    // pedido é achado pelos centavos, não pelo txid.
    const pixCode = buildStaticPixBrCode({ config: params.config, amountCents, txid: "***" });

    const result = await conn.query(
      `UPDATE orders
       SET total = ?, pix_unique_cents = ?, transaction_id = ?, pix_code = ?, status = 'awaiting_payment', updated_at = NOW()
       WHERE id = ? AND status = 'pending' AND ROUND(total * 100) = ?`,
      [centsToMoneyString(amountCents), uniqueCents, transactionId, pixCode, params.orderId, baseCents],
    );
    if (mysqlAffectedRows(result) !== 1) throw new Error("O pedido mudou antes de gerar o Pix.");

    chaveLog({ result: "issued", orderId: params.orderId, amountCents, uniqueCents });
    return { transactionId, pixCode, qrDataUrl: qrSvgDataUrl(pixCode), amountCents, uniqueCents, locked };
  } finally {
    // RELEASE_LOCK de um lock que esta conexão não segura não faz nada, então
    // soltar sempre é seguro e nunca deixa o lock preso numa conexão do pool.
    if (lockRequested) await conn.query(`SELECT RELEASE_LOCK(?)`, [UNIQUE_CENTS_LOCK]).catch(() => undefined);
  }
}
