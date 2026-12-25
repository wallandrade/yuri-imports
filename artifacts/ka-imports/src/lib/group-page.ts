/** Chave do link do grupo nas configurações públicas da loja. */
export const GROUP_INVITE_SETTING_KEY = "whatsapp_group_invite_url";

/** grupo.compras-yu.com (ou grupo.<qualquer domínio da loja>) abre só a página do grupo. */
export function isGroupPageHost(hostname: string): boolean {
  const labels = String(hostname || "").trim().toLowerCase().replace(/\.$/, "").split(".");
  return labels.length >= 2 && labels[0] === "grupo" && labels.slice(1).every(Boolean);
}

const INVITE_CODE = /^[A-Za-z0-9]{10,40}$/;

/** Só devolve link que abre convite do WhatsApp. O resto vira null (botão some). */
export function safeGroupInviteHref(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  if (!value || value.length > 200) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "chat.whatsapp.com") return null;
  if (url.username || url.password || url.port) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const code = parts[0] === "invite" ? parts[1] : parts[0];
  const expectedParts = parts[0] === "invite" ? 2 : 1;
  if (parts.length !== expectedParts || !code || !INVITE_CODE.test(code)) return null;
  return `https://chat.whatsapp.com/${code}`;
}
