/**
 * Tabela de reserva das linhas de extrato (comprovantes × extrato), criada
 * pela própria API ao subir — mesma SQL de
 * scripts/migrations/2026-12-20-extrato-linha-unica.sql.
 *
 * - Só CREATE TABLE IF NOT EXISTS e INSERT IGNORE: idempotente, roda a cada
 *   subida sem efeito repetido. Não toca em orders, status, PIX, estoque
 *   nem carteira.
 * - Sem whatsapp_proof_statement_checks (migration 2026-12-19 não rodada),
 *   não faz nada: sem conferência com extrato, não há o que reservar.
 * - Nunca lança: falha vira log e o casamento com extrato segue desligado
 *   (sem a tabela de reserva, whatsapp-statement-store não casa nada).
 */

export type SchemaQuery = (sql: string, params?: unknown[]) => Promise<unknown>;

export const STATEMENT_LINE_CLAIMS_TABLE = "whatsapp_statement_line_claims";

export const CREATE_STATEMENT_LINE_CLAIMS_SQL = `
  CREATE TABLE IF NOT EXISTS whatsapp_statement_line_claims (
    statement_line_id VARCHAR(64) NOT NULL,
    check_id VARCHAR(64) NOT NULL,
    order_id VARCHAR(255) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (statement_line_id),
    UNIQUE KEY uniq_line_claim_check (check_id),
    KEY idx_line_claim_order (order_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`;

/** Casamentos feitos antes da reserva: a linha fica com o primeiro comprovante que casou com ela. */
export const BACKFILL_STATEMENT_LINE_CLAIMS_SQL = `
  INSERT IGNORE INTO whatsapp_statement_line_claims (statement_line_id, check_id, order_id)
  SELECT statement_line_id, id, order_id
  FROM whatsapp_proof_statement_checks
  WHERE status = 'matched' AND statement_line_id IS NOT NULL
  ORDER BY updated_at ASC, created_at ASC
`;

export type StatementClaimsSchemaResult =
  | { status: "ready"; created: boolean; backfilled: number }
  | { status: "skipped"; reason: "checks_table_missing" }
  | { status: "failed"; error: string };

function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  const n = Number((header as { affectedRows?: unknown } | null)?.affectedRows ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export async function ensureStatementLineClaimsTable(deps: {
  query: SchemaQuery;
  tableExists: (tableName: string) => Promise<boolean>;
  log?: (message: string) => void;
}): Promise<StatementClaimsSchemaResult> {
  const log = deps.log ?? ((message: string) => console.log(message));
  try {
    if (!(await deps.tableExists("whatsapp_proof_statement_checks"))) {
      log("[RuntimeSchema] whatsapp_statement_line_claims: pulado (sem whatsapp_proof_statement_checks)");
      return { status: "skipped", reason: "checks_table_missing" };
    }
    const existed = await deps.tableExists(STATEMENT_LINE_CLAIMS_TABLE);
    if (!existed) {
      await deps.query(CREATE_STATEMENT_LINE_CLAIMS_SQL);
      log("[RuntimeSchema] Created table whatsapp_statement_line_claims");
    }
    const backfilled = affectedRows(await deps.query(BACKFILL_STATEMENT_LINE_CLAIMS_SQL));
    if (backfilled > 0) {
      log(`[RuntimeSchema] whatsapp_statement_line_claims: ${backfilled} reserva(s) de casamentos anteriores`);
    }
    return { status: "ready", created: !existed, backfilled };
  } catch (err) {
    const message = err instanceof Error ? err.message.slice(0, 200) : "unknown";
    log(`[RuntimeSchema] whatsapp_statement_line_claims falhou (casamento com extrato segue desligado): ${message}`);
    return { status: "failed", error: message };
  }
}
