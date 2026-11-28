import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { planLegacyPasswordUpgrade } from "./site-password-secret";

const GATE_PASSWORD_KEYS = ["site_password", "payment_password"] as const;
const UPGRADE_EVERY_MS = 60_000;

/**
 * Regrava senha de site e de pagamento que ainda está em texto puro.
 * Idempotente. Não escreve o valor no log. Não passa a recusar texto puro:
 * no deploy gradual uma instância antiga pode gravar a senha de novo, e a
 * próxima passagem converte. Se o banco falhar, o texto puro continua aceito.
 */
export async function upgradeLegacyGatePasswords(): Promise<{ ok: boolean; upgraded: string[] }> {
  const upgraded: string[] = [];
  try {
    for (const key of GATE_PASSWORD_KEYS) {
      const rows = await db.select().from(siteSettingsTable).where(eq(siteSettingsTable.key, key));
      const stored = rows[0]?.value;
      if (!stored) continue;
      const plan = planLegacyPasswordUpgrade(stored);
      if (!plan.changed) continue;
      await db
        .update(siteSettingsTable)
        .set({ value: plan.next, updatedAt: new Date() })
        .where(eq(siteSettingsTable.key, key));
      upgraded.push(key);
    }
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
