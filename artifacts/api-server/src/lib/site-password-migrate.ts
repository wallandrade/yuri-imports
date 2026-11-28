import { db, siteSettingsTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { mysqlAffectedRows } from "./mysql-affected-rows";
import { markPlaintextPasswordsRejected, planLegacyPasswordUpgrade } from "./site-password-secret";

const GATE_PASSWORD_KEYS = ["site_password", "payment_password"] as const;
const UPGRADE_EVERY_MS = 60_000;

/**
 * Regrava senha de site e de pagamento que ainda está em texto puro.
 * Idempotente. Não escreve o valor no log. Depois de uma passagem que
 * alcança o banco, texto puro deixa de ser aceito. A varredura de 60s
 * continua e converte o que uma instância antiga gravar de novo. Se o
 * banco falhar, o texto puro ainda entra, para não trancar o dono.
 * O UPDATE só grava se o valor ainda for o que foi lido. Senha nova salva
 * no meio do deploy não é substituída por um hash da senha antiga.
 */
export async function replacePlaintextGatePassword(key: string, seen: string, next: string): Promise<boolean> {
  const result = await db
    .update(siteSettingsTable)
    .set({ value: next, updatedAt: new Date() })
    .where(and(eq(siteSettingsTable.key, key), eq(siteSettingsTable.value, seen)));
  return mysqlAffectedRows(result) > 0;
}

export async function upgradeLegacyGatePasswords(): Promise<{ ok: boolean; upgraded: string[] }> {
  const upgraded: string[] = [];
  try {
    for (const key of GATE_PASSWORD_KEYS) {
      const rows = await db.select().from(siteSettingsTable).where(eq(siteSettingsTable.key, key));
      const stored = rows[0]?.value;
      if (!stored) continue;
      const plan = planLegacyPasswordUpgrade(stored);
      if (!plan.changed) continue;
      const wrote = await replacePlaintextGatePassword(key, stored, plan.next);
      if (wrote) upgraded.push(key);
    }
    markPlaintextPasswordsRejected();
    return { ok: true, upgraded };
  } catch {
    return { ok: false, upgraded };
  }
}

/** Varredura leve. A leitura da senha também chama a migração. */
export function startLegacyPasswordUpgradeJob(): void {
  const timer = setInterval(() => {
    void upgradeLegacyGatePasswords();
  }, UPGRADE_EVERY_MS);
  timer.unref?.();
}
