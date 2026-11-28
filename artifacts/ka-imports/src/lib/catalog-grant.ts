import { getCheckoutSecurityHeaders } from "@/lib/checkout-security";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

/** Pede um token só destes ids e lê o catálogo com ele. O checkout não usa a senha do site. */
export async function fetchCheckoutCatalog(pathAndQuery: string, ids: string[]): Promise<Response> {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))].slice(0, 40);
  const plain = () => fetch(`${BASE}${pathAndQuery}`, { cache: "no-store", credentials: "include" });
  try {
    const headers = await getCheckoutSecurityHeaders();
    const grantRes = await fetch(`${BASE}/api/checkout/catalog-grant`, {
      method: "POST",
      headers,
      credentials: "include",
      cache: "no-store",
      body: JSON.stringify({ ids: unique }),
    });
    if (!grantRes.ok) return plain();
    const data = await grantRes.json() as { grant?: string };
    return fetch(`${BASE}${pathAndQuery}`, {
      headers: { "x-catalog-grant": String(data.grant || "") },
      credentials: "include",
      cache: "no-store",
    });
  } catch {
    return plain();
  }
}
