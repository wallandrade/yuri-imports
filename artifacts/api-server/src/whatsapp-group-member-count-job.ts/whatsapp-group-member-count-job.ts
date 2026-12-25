import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  WHATSAPP_GROUP_INVITE_URL_KEYS,
  normalizeWhatsappGroupInviteUrl,
} from "./lib/whatsapp-group-invite";
import {
  WHATSAPP_GROUP_MEMBER_COUNTS_UPDATED_AT_KEY,
  groupIdFromGroupMetadata,
  memberCountFromGroupMetadata,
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

async function inviteUrlForSlot(settingKey: string): Promise<string | null> {
  const rows = await db
    .select({ value: siteSettingsTable.value })
    .from(siteSettingsTable)
    .where(eq(siteSettingsTable.key, settingKey))
    .limit(1);
  return normalizeWhatsappGroupInviteUrl(rows[0]?.value);
}

/** Contagem de um grupo: metadata pelo convite e, se vier sem participantes, metadata completo pelo ID. */
async function fetchMemberCount(inviteUrl: string): Promise<number | null> {
  const preview = await zapiCall({
    instance: "main",
    method: "GET",
    suffix: `/group-invitation-metadata?url=${encodeURIComponent(inviteUrl)}`,
    timeoutMs: 20000,
  });
  if (!preview.ok) return null;
  const fromPreview = memberCountFromGroupMetadata(preview.json);
  if (fromPreview != null) return fromPreview;
  const groupId = groupIdFromGroupMetadata(preview.json);
  if (!groupId) return null;
  const full = await zapiCall({
    instance: "main",
    method: "GET",
    suffix: `/group-metadata/${encodeURIComponent(groupId)}`,
    timeoutMs: 20000,
  });
  if (!full.ok) return null;
  return memberCountFromGroupMetadata(full.json);
}

async function refreshGroupMemberCounts(): Promise<void> {
  if (running) return;
  running = true;
  try {
    if (!zapiCredentials("main")) {
      console.log("[Grupos membros] Z-API principal não configurada; contagem pulada.");
      return;
    }
    let updated = 0;
    for (let i = 0; i < WHATSAPP_GROUP_INVITE_URL_KEYS.length; i += 1) {
      const slot = i + 1;
      const inviteUrl = await inviteUrlForSlot(WHATSAPP_GROUP_INVITE_URL_KEYS[i]);
      if (!inviteUrl) continue;
      const count = await fetchMemberCount(inviteUrl);
      if (count == null) {
        console.warn(`[Grupos membros] Grupo ${slot}: consulta sem contagem; mantida a anterior.`);
        continue;
      }
      await upsertSetting(whatsappGroupMemberCountKey(slot), String(count));
      updated += 1;
      console.log(`[Grupos membros] Grupo ${slot}: ${count} membros.`);
    }
    if (updated > 0) {
      await upsertSetting(WHATSAPP_GROUP_MEMBER_COUNTS_UPDATED_AT_KEY, new Date().toISOString());
    }
  } catch (err) {
    console.error("[Grupos membros] falha ao atualizar contagens:", err);
  } finally {
    running = false;
  }
}

export function startWhatsappGroupMemberCountJob(): void {
  setTimeout(() => void refreshGroupMemberCounts(), FIRST_RUN_DELAY_MS);
  setInterval(() => void refreshGroupMemberCounts(), REFRESH_INTERVAL_MS);
  console.log("[Grupos membros] job de contagem iniciado (1 min, depois a cada 30 min).");
}
