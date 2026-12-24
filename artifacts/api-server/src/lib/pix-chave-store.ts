import { db, pool, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { buildStaticPixBrCode, pixStaticConfigFromEnv, type PixStaticConfig } from "./pix-brcode";
import {
  PIX_CHAVE_SETTING_KEY,
  PIX_UNIQUE_CENTS_MAX,
  PIX_UNIQUE_CENTS_WINDOW_DAYS,
  centsToMoneyString,
  newPixChaveTransactionId,
  parseChaveEnabledSetting,
  pickUniqueCents,
  pixChaveTxidForOrder,
} from "./pix-chave";
import { qrSvgDataUrl } from "./qr-code";
import { mysqlAffectedRows } from "./mysql-affected-rows";

/**
 * Lado com banco do Pix pela chave da loja (ver pix-chave.ts).
 * A escolha dos centavos corre sob um lock nomeado do MySQL, pra dois
 * checkouts ao mesmo tempo nunca saírem com o mesmo valor final.
 */

const UNIQUE_CENTS_LOCK = "yuri_pix_unique_cents";
const UNIQUE_CENTS_LOCK_WAIT_SECONDS = 10;

type PoolConnection = Awaited<ReturnType<typeof pool.getConnection>>;

function chaveLog(event: Record<string, unknown>): void {
  console.log("[PIX chave]", JSON.stringify(event));
}

function asRows(value: unknown): Array<Record<string, unknown>> {
  const first = Array.isArray(value) ? value[0] : value;
  return Array.isArray(first) ? first as Array<Record<string, unknown>> : [];
}

/**
 * Ligado no painel (Pagamentos por Canal → Loja) E com chave, nome e cidade
 * no ambiente. Sem um dos dois, o checkout segue pelo gateway de sempre.
 */
export async function storePixChaveConfig(): Promise<PixStaticConfig | null> {
  const rows = await db
    .select({ value: siteSettingsTable.value })
    .from(siteSettingsTable)
    .where(eq(siteSettingsTable.key, PIX_CHAVE_SETTING_KEY))
    .limit(1);
  if (!parseChaveEnabledSetting(rows[0]?.value)) return null;
  const config = pixStaticConfigFromEnv();
  if (!config) {
    chaveLog({ result: "enabled_without_env", note: "PIX_CHAVE, PIX_CHAVE_NOME e PIX_CHAVE_CIDADE precisam estar no ambiente; usando o gateway" });
    return null;
  }
  return config;
}

export type IssuedChavePix = {
  transactionId: string;
  pixCode: string;
  qrDataUrl: string;
  amountCents: number;
  uniqueCents: number | null;
};

async function takenTotalsNear(conn: PoolConnection, orderId: string, baseCents: number): Promise<number[]> {
  const since = new Date(Date.now() - PIX_UNIQUE_CENTS_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  // Os pedidos que a conferência com o extrato considera (sem cobrança de
  // gateway, ou Pix pela chave, ou Pix pelo WhatsApp) e que ainda não têm
  // depósito gravado: o valor final não pode bater com nenhum deles.
  const [rows] = await conn.query(
    `SELECT ROUND(total * 100) AS cents
     FROM orders
     WHERE id <> ?
       AND status <> 'cancelled'
       AND created_at >= ?
       AND ROUND(total * 100) BETWEEN ? AND ?
       AND (transaction_id IS NULL OR transaction_id = '' OR transaction_id LIKE 'chave\\_%' OR payment_method = 'whatsapp_pix')
       AND (bank_deposit_match_status IS NULL OR bank_deposit_match_status NOT IN ('ok', 'confirmed_100'))`,
    [orderId, since, baseCents, baseCents + PIX_UNIQUE_CENTS_MAX],
  );
  return asRows(rows).map((row) => Number(row.cents)).filter((n) => Number.isFinite(n));
}

/**
 * Escolhe os centavos, grava o valor final, o "copia e cola" e o
 * transactionId "chave_" no pedido (que precisa estar "pending") e devolve
 * o QR. Lança se o pedido mudou no meio (o checkout trata como erro).
 */
export async function issueChavePixForOrder(params: {
  config: PixStaticConfig;
  orderId: string;
  orderNumber: number | null;
  baseCents: number;
}): Promise<IssuedChavePix> {
  const baseCents = Math.round(params.baseCents);
  if (!Number.isSafeInteger(baseCents) || baseCents <= 0) throw new Error("Valor do pedido inválido para o Pix.");

  let conn: PoolConnection | null = null;
  let locked = false;
  try {
    conn = await pool.getConnection();
    const [lockRows] = await conn.query(`SELECT GET_LOCK(?, ?) AS got`, [UNIQUE_CENTS_LOCK, UNIQUE_CENTS_LOCK_WAIT_SECONDS]);
    locked = Number(asRows(lockRows)[0]?.got) === 1;

    let uniqueCents: number | null = null;
    if (locked) {
      uniqueCents = pickUniqueCents(baseCents, await takenTotalsNear(conn, params.orderId, baseCents));
    }
    if (uniqueCents == null) {
      chaveLog({ result: locked ? "no_free_cents" : "lock_busy", orderId: params.orderId, baseCents });
    }

    const amountCents = baseCents + (uniqueCents ?? 0);
    const transactionId = newPixChaveTransactionId();
    const pixCode = buildStaticPixBrCode({
      config: params.config,
      amountCents,
      txid: pixChaveTxidForOrder(params.orderNumber, params.orderId),
    });

    const result = await conn.query(
      `UPDATE orders
       SET total = ?, pix_unique_cents = ?, transaction_id = ?, pix_code = ?, status = 'awaiting_payment', updated_at = NOW()
       WHERE id = ? AND status = 'pending' AND ROUND(total * 100) = ?`,
      [centsToMoneyString(amountCents), uniqueCents, transactionId, pixCode, params.orderId, baseCents],
    );
    if (mysqlAffectedRows(result) !== 1) throw new Error("O pedido mudou antes de gerar o Pix.");

    chaveLog({ result: "issued", orderId: params.orderId, amountCents, uniqueCents });
    return { transactionId, pixCode, qrDataUrl: qrSvgDataUrl(pixCode), amountCents, uniqueCents };
  } finally {
    if (conn) {
      if (locked) await conn.query(`SELECT RELEASE_LOCK(?)`, [UNIQUE_CENTS_LOCK]).catch(() => undefined);
      conn.release();
    }
  }
}
