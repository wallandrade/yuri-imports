// Route A — proxy de leitura do WhatsApp para o Muse (só leitura, instância "main").
// Aprovado pelo Wallace em 06/12/2026. Não envia nada, não mexe no menu, não escreve no banco.
// Reutiliza o que já existe: zapiCall (zapi-client.ts) + zapiChatRows/zapiMessageRows
// (whatsapp-support-examples.ts, usados hoje pelo import de histórico).
// Não toca no menu, não envia nada, não escreve no banco. Só lê da Z-API (instância "main").

import { eq } from "drizzle-orm";
import { zapiCall } from "./zapi-client";
import {
  zapiChatRows,
  zapiFailureMessage,
  zapiMessageRows,
  type SupportHistoryMessage,
} from "./whatsapp-support-examples";

export const MUSE_READ_MAX_PAGE_SIZE = 50;
export const MUSE_READ_MAX_PAGES = 40;
export const MUSE_READ_MAX_AMOUNT = 50;

export type MuseChat = { phone: string; isGroup: boolean };
export type MuseMessage = SupportHistoryMessage & { phone: string };
export type MuseSessionStep = "menu" | "problem_menu" | "await_lookup" | "await_problem" | "await_cpf" | "human";

/** Telefone só com dígitos, 10 a 15. Qualquer outra coisa é inválida (400). */
export function museReadPhone(value: unknown): string | null {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return null;
  return digits;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function museReadPage(value: unknown): number {
  return clampInt(value, 1, 1, MUSE_READ_MAX_PAGES);
}

export function museReadPageSize(value: unknown): number {
  return clampInt(value, 20, 1, MUSE_READ_MAX_PAGE_SIZE);
}

export function museReadAmount(value: unknown): number {
  return clampInt(value, 20, 1, MUSE_READ_MAX_AMOUNT);
}

export type MuseZapiGet = (suffix: string) => Promise<unknown>;

/** GET na Z-API com as credenciais reais do servidor (env vars). Erro vira mensagem segura, sem segredo. */
export async function museZapiGet(suffix: string): Promise<unknown> {
  const result = await zapiCall({
    instance: "main",
    method: "GET",
    suffix,
    timeoutMs: 20000,
    accept: "http",
  });
  if (!result.ok) {
    if (!result.status) throw new Error(result.error === "timeout" ? "zapi_timeout" : "zapi_unreachable");
    throw new Error(zapiFailureMessage(result.status, result.raw));
  }
  if (result.raw && result.json == null) throw new Error("zapi_unexpected_format");
  return result.json ?? [];
}

/** Lista de conversas (só metadados: telefone + se é grupo). Página 1 tem fallback para /chats sem query, igual ao import de histórico. */
export async function listMuseChats(
  page: number,
  pageSize: number,
  zapiGet: MuseZapiGet = museZapiGet,
): Promise<MuseChat[]> {
  try {
    return zapiChatRows(await zapiGet(`/chats?page=${page}&pageSize=${pageSize}`));
  } catch (err) {
    if (page !== 1) throw err;
    return zapiChatRows(await zapiGet("/chats"));
  }
}

/** Mensagens recentes de um telefone, da mais antiga para a mais nova. /chat-messages é o endpoint não documentado que o import já usa, com fallback para /messages no 404. */
export async function listMuseMessages(
  phone: string,
  amount: number,
  zapiGet: MuseZapiGet = museZapiGet,
): Promise<MuseMessage[]> {
  let payload: unknown;
  try {
    payload = await zapiGet(`/chat-messages/${encodeURIComponent(phone)}?amount=${amount}`);
  } catch (err) {
    if (err instanceof Error && err.message.includes("zapi_404")) {
      payload = await zapiGet(`/messages/${encodeURIComponent(phone)}?amount=${amount}`);
    } else {
      throw err;
    }
  }
  return zapiMessageRows(payload)
    .map((message) => ({ ...message, phone }))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

/** Passo da sessão de atendimento desse telefone (tabela whatsapp_support_sessions, TTL 2h).
 *  "human" = um atendente assumiu a conversa — o Muse NÃO deve responder. Null = sem sessão
 *  ou erro de leitura (a leitura de mensagens continua mesmo assim). */
export async function museSessionStep(phone: string): Promise<MuseSessionStep | null> {
  try {
    const { db, whatsappSupportSessionsTable } = await import("@workspace/db");
    const rows = await db
      .select({ step: whatsappSupportSessionsTable.step, updatedAt: whatsappSupportSessionsTable.updatedAt })
      .from(whatsappSupportSessionsTable)
      .where(eq(whatsappSupportSessionsTable.phone, phone))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const step = String(row.step || "");
    const updated = row.updatedAt instanceof Date ? row.updatedAt.getTime() : 0;
    if (!updated || Date.now() - updated > 2 * 60 * 60 * 1000) return null;
    const valid: MuseSessionStep[] = ["menu", "problem_menu", "await_lookup", "await_problem", "await_cpf", "human"];
    return (valid as string[]).includes(step) ? (step as MuseSessionStep) : null;
  } catch {
    return null;
  }
}

/** /status da Z-API, devolvendo só o booleano "connected". Nada mais da resposta sai. */
export async function museZapiStatus(zapiGet: MuseZapiGet = museZapiGet): Promise<{ connected: boolean }> {
  const payload = (await zapiGet("/status")) as Record<string, unknown> | null;
  return { connected: payload?.connected === true };
}
