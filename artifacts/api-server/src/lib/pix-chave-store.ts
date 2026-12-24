import { db, pool, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { pixStaticConfigFromEnv, type PixStaticConfig } from "./pix-brcode";
import { PIX_CHAVE_SETTING_KEY, parseChaveEnabledSetting } from "./pix-chave";
import { issueChavePixWithConn, type IssuedChavePix } from "./pix-chave-issue";

/**
 * Lado com banco do Pix pela chave da loja (ver pix-chave.ts). A escolha dos
 * centavos corre sob um lock nomeado do MySQL (pix-chave-issue.ts), pra dois
 * checkouts ao mesmo tempo nunca saírem com o mesmo valor final.
 */

export type { IssuedChavePix } from "./pix-chave-issue";

function chaveLog(event: Record<string, unknown>): void {
  console.log("[PIX chave]", JSON.stringify(event));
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

/** Pega uma conexão do pool, gera o Pix do pedido e devolve a conexão. */
export async function issueChavePixForOrder(params: {
  config: PixStaticConfig;
  orderId: string;
  orderNumber: number | null;
  baseCents: number;
}): Promise<IssuedChavePix> {
  const conn = await pool.getConnection();
  try {
    return await issueChavePixWithConn({ query: (sql, values) => conn.query(sql, values) }, {
      config: params.config,
      orderId: params.orderId,
      baseCents: params.baseCents,
    });
  } finally {
    conn.release();
  }
}
