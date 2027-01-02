import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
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
      if (isWhatsappGroupInviteManual(await storedSetting(manualKey))) {
        console.log(`[Grupos membros] Grupo ${slot}: ${count ?? "?"} membros (link manual, mantido).`);
        continue;
      }
      const inviteUrl = inviteLinkFromZapiJson(metadata) ?? (await fetchInviteLink(groupId));
      const inviteKey = WHATSAPP_GROUP_INVITE_URL_KEYS[slot - 1];
      if (
        inviteUrl &&
        normalizeWhatsappGroupInviteUrl(await storedSetting(inviteKey)) !== inviteUrl &&
        // Confere de novo logo antes de gravar: pode ter sido salvo à mão enquanto a Z-API respondia.
        !isWhatsappGroupInviteManual(await storedSetting(manualKey))
      ) {
        await upsertSetting(inviteKey, inviteUrl);
        console.log(`[Grupos membros] Grupo ${slot}: link de convite atualizado.`);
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
