export type CatalogGrantCache = {
  ids: string[];
  grant: string;
  exp: number;
};

/** Ids do carrinho, únicos e ordenados, no teto do token. */
export function normalizeGrantIds(ids: string[]): string[] {
  const unique: string[] = [];
  for (const id of ids) {
    const text = String(id || "").trim();
    if (!text || unique.includes(text)) continue;
    unique.push(text);
    if (unique.length >= 40) break;
  }
  unique.sort();
  return unique;
}

/**
 * Reusa o token se ele ainda cobre estes ids e falta mais que a folga.
 * Uma visita pedia um grant por leitura; o mesmo carrinho passa a pedir um.
 */
/**
 * Quem espera o mesmo POST fica com o token resolvido.
 * Não relê o cache global: outro conjunto de ids pode ter gravado por cima.
 * Um conjunto maior que já está em voo serve para um subconjunto.
 */
export function takeSharedGrant(
  inflight: Map<string, Promise<string | null>>,
  ids: string[],
  start: () => Promise<string | null>,
): Promise<string | null> {
  const key = ids.join(",");
  const existing = inflight.get(key);
  if (existing) return existing;
  for (const [otherKey, other] of inflight) {
    const otherIds = otherKey.split(",").filter(Boolean);
    if (ids.length > 0 && ids.every((id) => otherIds.includes(id))) return other;
  }
  const pending = start().finally(() => {
    if (inflight.get(key) === pending) inflight.delete(key);
  });
  inflight.set(key, pending);
  return pending;
}

export function catalogGrantCacheHit(
  cache: CatalogGrantCache | null,
  ids: string[],
  now: number,
  skewMs = 20_000,
): string | null {
  if (!cache || ids.length === 0 || !cache.grant || cache.exp <= now + skewMs) return null;
  const allowed = new Set(cache.ids);
  return ids.every((id) => allowed.has(id)) ? cache.grant : null;
}
