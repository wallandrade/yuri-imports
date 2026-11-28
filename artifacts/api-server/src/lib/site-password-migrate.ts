import { db, siteSettingsTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { mysqlAffectedRows } from "./mysql-affected-rows";
import {
  clearPlaintextPasswordsRejected,
  markPlaintextPasswordsRejected,
  planLegacyPasswordUpgrade,
  plaintextRejectionDecision,
} from "./site-password-secret";

const GATE_PASSWORD_KEYS = ["site_password", "payment_password"] as const;
const UPGRADE_EVERY_MS = 60_000;

/**
 * Regrava senha de site e de pagamento que ainda está em texto puro.
 * Idempotente. Não escreve o valor no log. Texto puro só deixa de ser
 * aceito se esta passagem converteu e gravou. Se a gravação falhar, a
 * senha certa continua valendo e a varredura de 60s tenta de novo.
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
  let sawPlaintext = false;
  let writeSucceeded = true;
  try {
    for (const key of GATE_PASSWORD_KEYS) {
      const rows = await db.select().from(siteSettingsTable).where(eq(siteSettingsTable.key, key));
      const stored = rows[0]?.value;
      if (!stored) continue;
      const plan = planLegacyPasswordUpgrade(stored);
      if (!plan.changed) continue;
      sawPlaintext = true;
      const wrote = await replacePlaintextGatePassword(key, stored, plan.next);
      if (wrote) {
        upgraded.push(key);
      } else {
        writeSucceeded = false;
        console.warn("[site-password] texto puro permanece; conversão não gravou", { key });
      }
    }
    const decision = plaintextRejectionDecision(sawPlaintext, writeSucceeded);
    if (decision === "reject") markPlaintextPasswordsRejected();
    if (decision === "allow") clearPlaintextPasswordsRejected();
    return { ok: true, upgraded };
  } catch {
    clearPlaintextPasswordsRejected();
    console.warn("[site-password] conversão não gravou");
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
