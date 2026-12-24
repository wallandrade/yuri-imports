/**
 * Datas do card "PIX segurado" no admin: quando o pedido foi feito e em que
 * dia (e hora, se o banco manda) o Pix caiu no extrato que confirmou o
 * comprovante.
 *
 * A data e a hora da linha do extrato são as do banco (horário de Brasília,
 * do jeito que vêm no CSV). Por isso saem do banco como texto (DATE_FORMAT)
 * e não passam por Date: assim o fuso do servidor não mexe na hora.
 */

/** "2026-12-23" do DATE_FORMAT; qualquer outra coisa vira null. */
export function statementPostedDay(value: unknown): string | null {
  const text = String(value ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

/** "14:05" do DATE_FORMAT; qualquer outra coisa vira null. */
export function statementPostedTime(value: unknown): string | null {
  const text = String(value ?? "").trim();
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  return match ? text : null;
}

/** TIMESTAMP lido do MySQL (Date ou texto) em ISO; inválido ou vazio vira null. */
export function isoFromDb(value: unknown): string | null {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(String(value));
  const time = date.getTime();
  return Number.isFinite(time) ? date.toISOString() : null;
}
