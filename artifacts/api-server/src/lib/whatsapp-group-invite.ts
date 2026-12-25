/**
 * Links de convite dos grupos do WhatsApp mostrados em compras-yu.com/grupos (Grupo 1 a Grupo 8).
 * Só aceita https://chat.whatsapp.com/<código>. Sai sem query, sem usuário e sem porta.
 */
export const WHATSAPP_GROUP_COUNT = 8;

export const WHATSAPP_GROUP_INVITE_URL_KEYS: readonly string[] = Array.from(
  { length: WHATSAPP_GROUP_COUNT },
  (_, i) => `whatsapp_group_invite_url_${i + 1}`,
);

export function isWhatsappGroupInviteKey(key: string): boolean {
  return WHATSAPP_GROUP_INVITE_URL_KEYS.includes(key);
}

const INVITE_CODE = /^[A-Za-z0-9]{10,40}$/;

export function normalizeWhatsappGroupInviteUrl(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  if (!value || value.length > 200) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname.toLowerCase() !== "chat.whatsapp.com") return null;
  if (url.username || url.password || url.port) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const code = parts[0] === "invite" ? parts[1] : parts[0];
  const expectedParts = parts[0] === "invite" ? 2 : 1;
  if (parts.length !== expectedParts || !code || !INVITE_CODE.test(code)) return null;
  return `https://chat.whatsapp.com/${code}`;
}

export const WHATSAPP_GROUP_INVITE_URL_ERROR =
  "O link do grupo precisa ser um convite do WhatsApp, como https://chat.whatsapp.com/AbCdEf123456.";


export const WHATSAPP_GROUP_JOIN_OPEN_KEYS: readonly string[] = Array.from(
  { length: WHATSAPP_GROUP_COUNT },
  (_, i) => `whatsapp_group_join_open_${i + 1}`,
);

export function isWhatsappGroupJoinOpenKey(key: string): boolean {
  return WHATSAPP_GROUP_JOIN_OPEN_KEYS.includes(key);
}

/** Botão de entrar da página /grupos: liberado só com "1"; sem valor fica trancado. */
export function isWhatsappGroupJoinOpen(raw: unknown): boolean {
  return String(raw ?? "").trim() === "1";
}
