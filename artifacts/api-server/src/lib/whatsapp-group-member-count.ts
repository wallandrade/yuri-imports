/**
 * Grupos do WhatsApp da página compras-yu.com/grupos, mantidos pelo servidor.
 * O job descobre os grupos da loja na Z-API (pelo nome "Yuri imports N" na
 * primeira vez e pelo ID do grupo daí em diante, que não muda) e grava nas
 * configurações públicas o link de convite atual e a contagem de membros.
 * Link redefinido no WhatsApp entra sozinho na página na rodada seguinte.
 * Falha na consulta mantém o que já estava gravado.
 */
import {
  WHATSAPP_GROUP_COUNT,
  normalizeWhatsappGroupInviteUrl,
} from "./whatsapp-group-invite";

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

/** Chave interna (não pública) com o ID do grupo, que não muda com link nem com nome. */
export function whatsappGroupIdKey(slot: number): string {
  return `whatsapp_group_id_${slot}`;
}

/**
 * Número do slot (1 a 8) a partir do nome do grupo no WhatsApp.
 * Aceita "Yuri imports 3", "YURI IMPORTS 3" e variações com texto depois do número.
 */
export function groupSlotFromSubject(subject: unknown): number | null {
  const name = String(subject ?? "").trim().toLowerCase();
  if (!name.includes("yuri")) return null;
  const numbers = name.match(/\d{1,2}/g);
  if (!numbers || numbers.length === 0) return null;
  const slot = Number(numbers[0]);
  if (!Number.isInteger(slot) || slot < 1 || slot > WHATSAPP_GROUP_COUNT) return null;
  return slot;
}

/** ID do grupo num item da lista de grupos da Z-API ou num metadata. */
export function groupIdFromZapiJson(json: unknown): string | null {
  if (!json || typeof json !== "object") return null;
  const record = json as Record<string, unknown>;
  for (const field of ["phone", "id", "groupId"] as const) {
    const value = String(record[field] ?? "").trim();
    if (value) return value;
  }
  return null;
}

/** Nome do grupo num item da lista da Z-API ou num metadata. */
export function groupSubjectFromZapiJson(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const record = json as Record<string, unknown>;
  return String(record.subject ?? record.name ?? "").trim();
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

/** Link de convite atual a partir do metadata completo ou da resposta do link de convite. */
export function inviteLinkFromZapiJson(json: unknown): string | null {
  if (!json || typeof json !== "object") return null;
  const record = json as Record<string, unknown>;
  for (const field of ["invitationLink", "inviteLink", "link"] as const) {
    const normalized = normalizeWhatsappGroupInviteUrl(record[field]);
    if (normalized) return normalized;
  }
  return null;
}
