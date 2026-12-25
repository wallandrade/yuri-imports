/**
 * Link de convite do grupo do WhatsApp mostrado em grupo.compras-yu.com.
 * Só aceita https://chat.whatsapp.com/<código>. Sai sem query, sem usuário e sem porta.
 */
export const WHATSAPP_GROUP_INVITE_URL_KEY = "whatsapp_group_invite_url";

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
