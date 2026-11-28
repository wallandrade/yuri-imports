import type { Request } from "express";
import { db, siteSettingsTable } from "@workspace/db";
import { getSessionInfo } from "../routes/admin-auth";
import { passwordFingerprint, readRequestSiteAccess } from "./site-access-cookie";
import { adminSessionStillOpen, visitorMaySeeFullCatalog } from "./site-catalog-access";
import { decideSiteProtection } from "./site-release";

export async function visitorCatalogAccess(req: Request): Promise<{ full: boolean; policyLocked: boolean }> {
  let policyLocked = true;
  let siteFingerprint = "";
  try {
    const rows = await db.select().from(siteSettingsTable);
    const settings: Record<string, string> = {};
    for (const row of rows) settings[row.key] = row.value;
    policyLocked = decideSiteProtection(settings, new Date()).site;
    siteFingerprint = settings.site_password ? passwordFingerprint(settings.site_password) : "";
  } catch {
    policyLocked = true;
  }
  if (!policyLocked) return { full: true, policyLocked: false };
  if (readRequestSiteAccess(req, "site", siteFingerprint)) return { full: true, policyLocked: true };
  try {
    const session = await getSessionInfo(req);
    if (session && adminSessionStillOpen(session.expiresAt)) return { full: true, policyLocked: true };
  } catch {
    // sessão admin ilegível não abre a vitrine
  }
  return {
    full: visitorMaySeeFullCatalog({ policyLocked: true, siteCookieValid: false, adminSession: false }),
    policyLocked: true,
  };
}
