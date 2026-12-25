/**
 * Contagem de membros dos grupos do WhatsApp mostrados em compras-yu.com/grupos.
 * O job consulta a Z-API pelo link de convite salvo de cada grupo e grava a
 * contagem nestas chaves públicas das configurações. A página só lê.
 * Falha na consulta mantém a última contagem gravada.
 */
import { WHATSAPP_GROUP_COUNT } from "./whatsapp-group-invite";

export const WHATSAPP_GROUP_MEMBER_COUNT_KEYS: readonly string[] = Array.from(
  { length: WHATSAPP_GROUP_COUNT },
  (_, i) => `whatsapp_group_member_count_${i + 1}`,
);

export const WHATSAPP_GROUP_MEMBER_COUNTS_UPDATED_AT_KEY =
  "whatsapp_group_member_counts_updated_at";

/** Limite de participantes de um grupo de WhatsApp. */
export const WHATSAPP_GROUP_MEMBER_LIMIT = 1024;

export function whatsappGroupMemberCountKey(slot: number): string {
  return `whatsapp_group_member_count_${slot}`;
}

/** Contagem a partir do metadata da Z-API: lista de participantes ou campo de tamanho. */
export function memberCountFromGroupMetadata(json: unknown): number | null {
  if (!json || typeof json !== "object") return null;
  const record = json as Record<string, unknown>;
  if (Array.isArray(record.participants)) {
    return record.participants.length > 0 ? record.participants.length : null;
  }
  for (const field of ["size", "participantsCount", "participantCount"] as const) {
    const value = Number(record[field]);
    if (Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return null;
}

/** ID do grupo a partir do metadata, para a consulta completa quando a prévia vem sem participantes. */
export function groupIdFromGroupMetadata(json: unknown): string | null {
  if (!json || typeof json !== "object") return null;
  const record = json as Record<string, unknown>;
  for (const field of ["phone", "id", "groupId"] as const) {
    const value = String(record[field] ?? "").trim();
    if (value) return value;
  }
  return null;
}

/** Valor gravado nas configurações: inteiro de 1 até o limite do grupo. */
export function parseStoredMemberCount(raw: unknown): number | null {
  const value = Number(String(raw ?? "").trim());
  if (!Number.isFinite(value) || value < 1) return null;
  return Math.min(WHATSAPP_GROUP_MEMBER_LIMIT, Math.round(value));
}
