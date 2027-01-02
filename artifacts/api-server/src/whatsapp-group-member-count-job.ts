import { db, siteSettingsTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { mysqlAffectedRows } from "./lib/mysql-affected-rows";
import {
  WHATSAPP_GROUP_COUNT,
  WHATSAPP_GROUP_INVITE_MANUAL_KEYS,
  WHATSAPP_GROUP_INVITE_URL_KEYS,
  isWhatsappGroupInviteManual,
  normalizeWhatsappGroupInviteUrl,
} from "./lib/whatsapp-group-invite";
import {
  WHATSAPP_GROUP_MEMBER_COUNTS_UPDATED_AT_KEY,
  groupIdFromZapiJson,
  groupSlotFromSubject,
  groupSubjectFromZapiJson,
  inviteLinkFromZapiJson,
  memberCountFromGroupMetadata,
  whatsappGroupIdKey,
  whatsappGroupMemberCountKey,
} from "./lib/whatsapp-group-member-count";
import { zapiCall, zapiCredentials } from "./lib/zapi-client";

const REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 60 * 1000;

let running = false;

async function upsertSetting(key: string, value: string): Promise<void> {
  await db
    .insert(siteSettingsTable)
    .values({ key, value, updatedAt: new Date() })
    .onDuplicateKeyUpdate({ set: { value, updatedAt: new Date() } });
}

/** Valor gravado exatamente como está no banco (null = sem linha). */
async function rawSetting(key: string): Promise<string | null> {
  const rows = await db
    .select({ value: siteSettingsTable.value })
    .from(siteSettingsTable)
    .where(eq(siteSettingsTable.key, key))
    .limit(1);
  return rows[0] ? rows[0].value : null;
}

/**
 * Grava o link automático só se o link salvo ainda é o que o job leu (previous).
 * Se alguém salvou um link à mão no meio, nada é gravado. Devolve true se gravou.
 */
async function replaceInviteIfUnchanged(key: string, previous: string | null, next: string): Promise<boolean> {
  if (previous === null) {
    const result = await db.insert(siteSettingsTable).ignore().values({ key, value: next, updatedAt: new Date() });
    return mysqlAffectedRows(result) > 0;
  }
  const result = await db
    .update(siteSettingsTable)
    .set({ value: next, updatedAt: new Date() })
    .where(and(eq(siteSettingsTable.key, key), eq(siteSettingsTable.value, previous)));
  return mysqlAffectedRows(result) > 0;
}

async function storedSetting(key: string): Promise<string> {
  const rows = await db
    .select({ value: siteSettingsTable.value })
    .from(siteSettingsTable)
    .where(eq(siteSettingsTable.key, key))
    .limit(1);
  return String(rows[0]?.value || "").trim();
}

/** Metadata completo do grupo (participantes e link de convite atual). */
async function fetchGroupMetadata(groupId: string): Promise<unknown> {
  const result = await zapiCall({
    instance: "main",
    method: "GET",
    suffix: `/group-metadata/${encodeURIComponent(groupId)}`,
    timeoutMs: 20000,
  });
  return result.ok ? result.json : null;
}

/** Link de convite pelo endpoint próprio, quando o metadata não traz o link. */
async function fetchInviteLink(groupId: string): Promise<string | null> {
  const result = await zapiCall({
    instance: "main",
    method: "GET",
    suffix: `/group-invite-link/${encodeURIComponent(groupId)}`,
    timeoutMs: 20000,
  });
  return result.ok ? inviteLinkFromZapiJson(result.json) : null;
}

/**
 * Descobre os IDs dos grupos da loja na lista da Z-API, casando pelo nome
 * "Yuri imports N". Roda uma vez por atualização e só para os slots sem ID.
 */
async function discoverGroupIds(): Promise<Map<number, string>> {
  const found = new Map<number, string>();
  const result = await zapiCall({ instance: "main", method: "GET", suffix: "/groups", timeoutMs: 20000 });
  if (!result.ok) return found;
  const list = Array.isArray(result.json)
    ? result.json
    : (result.json as { groups?: unknown })?.groups;
  if (!Array.isArray(list)) return found;
  for (const item of list) {
    const slot = groupSlotFromSubject(groupSubjectFromZapiJson(item));
    const groupId = groupIdFromZapiJson(item);
    if (slot != null && groupId && !found.has(slot)) found.set(slot, groupId);
  }
  return found;
}

async function refreshGroupMemberCounts(): Promise<void> {
  if (running) return;
  running = true;
  try {
    if (!zapiCredentials("main")) {
      console.log("[Grupos membros] Z-API principal não configurada; atualização pulada.");
      return;
    }
    let discovered: Map<number, string> | null = null;
    let updated = 0;
    for (let slot = 1; slot <= WHATSAPP_GROUP_COUNT; slot += 1) {
      let groupId = await storedSetting(whatsappGroupIdKey(slot));
      if (!groupId) {
        if (!discovered) discovered = await discoverGroupIds();
        groupId = discovered.get(slot) || "";
        if (groupId) await upsertSetting(whatsappGroupIdKey(slot), groupId);
      }
      if (!groupId) {
        console.warn(`[Grupos membros] Grupo ${slot}: grupo não encontrado na Z-API; mantido o que estava.`);
        continue;
      }
      const metadata = await fetchGroupMetadata(groupId);
      if (!metadata) {
        console.warn(`[Grupos membros] Grupo ${slot}: metadata falhou; mantido o que estava.`);
        continue;
      }
      const count = memberCountFromGroupMetadata(metadata);
      if (count != null) {
        await upsertSetting(whatsappGroupMemberCountKey(slot), String(count));
        updated += 1;
      }
      const manualKey = WHATSAPP_GROUP_INVITE_MANUAL_KEYS[slot - 1];
      const inviteKey = WHATSAPP_GROUP_INVITE_URL_KEYS[slot - 1];
      // Lê o link salvo antes de olhar a marca manual: o admin grava a marca antes do link,
      // então se a marca estiver desligada aqui, qualquer link manual gravado depois muda este valor
      // e a gravação condicional abaixo não acontece.
      const previousInvite = await rawSetting(inviteKey);
      if (isWhatsappGroupInviteManual(await storedSetting(manualKey))) {
        console.log(`[Grupos membros] Grupo ${slot}: ${count ?? "?"} membros (link manual, mantido).`);
        continue;
      }
      const inviteUrl = inviteLinkFromZapiJson(metadata) ?? (await fetchInviteLink(groupId));
      if (
        inviteUrl &&
        normalizeWhatsappGroupInviteUrl(previousInvite) !== inviteUrl &&
        !isWhatsappGroupInviteManual(await storedSetting(manualKey))
      ) {
        if (await replaceInviteIfUnchanged(inviteKey, previousInvite, inviteUrl)) {
          console.log(`[Grupos membros] Grupo ${slot}: link de convite atualizado.`);
        } else {
          console.log(`[Grupos membros] Grupo ${slot}: link mudou durante a atualização; mantido.`);
        }
      }
      console.log(`[Grupos membros] Grupo ${slot}: ${count ?? "?"} membros.`);
    }
    if (updated > 0) {
      await upsertSetting(WHATSAPP_GROUP_MEMBER_COUNTS_UPDATED_AT_KEY, new Date().toISOString());
    }
  } catch (err) {
    console.error("[Grupos membros] falha ao atualizar grupos:", err);
  } finally {
    running = false;
  }
}

export function startWhatsappGroupMemberCountJob(): void {
  setTimeout(() => void refreshGroupMemberCounts(), FIRST_RUN_DELAY_MS);
  setInterval(() => void refreshGroupMemberCounts(), REFRESH_INTERVAL_MS);
  console.log("[Grupos membros] job de grupos iniciado (1 min, depois a cada 30 min).");
}
