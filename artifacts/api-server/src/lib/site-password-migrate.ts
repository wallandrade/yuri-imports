import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { markPlaintextPasswordsRejected, planLegacyPasswordUpgrade } from "./site-password-secret";

const GATE_PASSWORD_KEYS = ["site_password", "payment_password"] as const;

/**
 * Regrava senha de site e de pagamento que ainda está em texto puro.
 * Idempotente. Não escreve o valor no log. Se o banco falhar, o texto puro
 * continua aceito para não trancar o dono.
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
    markPlaintextPasswordsRejected();
    return { ok: true, upgraded };
  } catch {
    return { ok: false, upgraded };
  }
}
