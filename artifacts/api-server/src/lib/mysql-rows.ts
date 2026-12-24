/**
 * Linhas de um SELECT feito com mysql2, aceitando os dois formatos que
 * circulam no código:
 * - o resultado inteiro de `conn.query()` / `pool.query()`: [linhas, campos];
 * - só as linhas, quando quem chamou já fez `const [rows] = await ...query()`.
 * Linha de SELECT é objeto, nunca array: se o primeiro item é array, é o
 * resultado inteiro e as linhas são esse primeiro item.
 */
export function mysqlRows(result: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(result)) return [];
  if (Array.isArray(result[0])) return result[0] as Array<Record<string, unknown>>;
  return result.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && !Array.isArray(row));
}
