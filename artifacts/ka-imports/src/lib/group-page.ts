/** Grupos da página /grupos: Grupo 1 a Grupo 8, cada um com sua chave nas configurações públicas. */
export const GROUP_COUNT = 8;

export type GroupSlot = { number: number; name: string; settingKey: string };

export const GROUP_SLOTS: readonly GroupSlot[] = Array.from({ length: GROUP_COUNT }, (_, i) => ({
  number: i + 1,
  name: `Grupo ${i + 1}`,
  settingKey: `whatsapp_group_invite_url_${i + 1}`,
}));

/** Limite de participantes de um grupo de WhatsApp. */
export const GROUP_MEMBER_LIMIT = 1024;

/** Chave pública da contagem de membros do Grupo `number` (gravada pelo servidor). */
export function groupMemberCountSettingKey(number: number): string {
  return `whatsapp_group_member_count_${number}`;
}

/** Chave pública do cadeado do Grupo `number` na página /grupos: "1" libera o botão de entrar. */
export function groupJoinOpenSettingKey(number: number): string {
  return `whatsapp_group_join_open_${number}`;
}

/** Chave pública do horário da última contagem de membros. */
export const GROUP_MEMBER_COUNTS_UPDATED_AT_KEY = "whatsapp_group_member_counts_updated_at";

/** Endereço da página do grupo: compras-yu.com/grupos. */
export const GROUP_PAGE_PATH = "/grupos";

/** "/geupos" (erro de digitação comum) também abre e troca o endereço para /grupos. */
const GROUP_PAGE_TYPO_PATHS = new Set(["/geupos"]);

export type GroupPageMatch = "page" | "typo" | null;

export function matchGroupPagePath(pathname: string): GroupPageMatch {
  const path = (String(pathname || "").split(/[?#]/)[0].replace(/\/+$/, "") || "/").toLowerCase();
  if (path === GROUP_PAGE_PATH) return "page";
  if (GROUP_PAGE_TYPO_PATHS.has(path)) return "typo";
  return null;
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
