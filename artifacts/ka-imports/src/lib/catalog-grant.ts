import { getCheckoutSecurityHeaders } from "@/lib/checkout-security";
import { catalogGrantCacheHit, normalizeGrantIds, type CatalogGrantCache } from "@/lib/catalog-grant-cache";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

let grantCache: CatalogGrantCache | null = null;
const inflight = new Map<string, Promise<string | null>>();

async function requestGrant(ids: string[]): Promise<string | null> {
  const headers = await getCheckoutSecurityHeaders();
  const grantRes = await fetch(`${BASE}/api/checkout/catalog-grant`, {
    method: "POST",
    headers,
    credentials: "include",
    cache: "no-store",
    body: JSON.stringify({ ids }),
  });
  if (!grantRes.ok) return null;
  const data = await grantRes.json() as { grant?: string; expiresInMs?: number };
  const grant = String(data.grant || "");
  if (!grant) return null;
  const ttl = Number(data.expiresInMs) > 0 ? Number(data.expiresInMs) : 10 * 60 * 1000;
  if (!catalogGrantCacheHit(grantCache, ids, Date.now())) {
    grantCache = { ids, grant, exp: Date.now() + ttl };
  }
  return grant;
}

/** Um POST por conjunto de ids, mesmo com várias leituras ao mesmo tempo. */
async function obtainGrant(ids: string[]): Promise<string | null> {
  const hit = catalogGrantCacheHit(grantCache, ids, Date.now());
  if (hit) return hit;
  const key = ids.join(",");
  const existing = inflight.get(key);
  if (existing) {
    await existing;
    return catalogGrantCacheHit(grantCache, ids, Date.now());
  }
  for (const [otherKey, other] of inflight) {
    const otherIds = otherKey.split(",");
    if (!ids.every((id) => otherIds.includes(id))) continue;
    await other;
    return catalogGrantCacheHit(grantCache, ids, Date.now());
  }
  const pending = requestGrant(ids).finally(() => {
    if (inflight.get(key) === pending) inflight.delete(key);
  });
  inflight.set(key, pending);
  return pending;
}

/** Pede um token só destes ids e lê o catálogo com ele. O checkout não usa a senha do site. */
export async function fetchCheckoutCatalog(pathAndQuery: string, ids: string[]): Promise<Response> {
  const unique = normalizeGrantIds(ids);
  const plain = () => fetch(`${BASE}${pathAndQuery}`, { cache: "no-store", credentials: "include" });
  try {
    const grant = unique.length > 0 ? await obtainGrant(unique) : null;
    if (!grant) return plain();
    return fetch(`${BASE}${pathAndQuery}`, {
      headers: { "x-catalog-grant": grant },
      credentials: "include",
      cache: "no-store",
    });
  } catch {
    return plain();
  }
}
