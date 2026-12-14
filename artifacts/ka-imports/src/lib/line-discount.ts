/** Mesma conta do servidor (`api-server/src/lib/line-discount.ts`). */

export function roundLineMoney(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

export function clampLineDiscount(unitPrice: number, quantity: number, raw: unknown): number {
  const gross = Math.max(0, Number(unitPrice) || 0) * Math.max(0, Number(quantity) || 0);
  const discount = Math.max(0, Number(raw) || 0);
  if (!(gross > 0) || !(discount > 0)) return 0;
  return roundLineMoney(Math.min(gross, discount));
}

export function lineNetAmount(unitPrice: number, quantity: number, rawDiscount: unknown): number {
  const qty = Math.max(0, Number(quantity) || 0);
  const gross = Math.max(0, Number(unitPrice) || 0) * qty;
  return roundLineMoney(Math.max(0, gross - clampLineDiscount(unitPrice, qty, rawDiscount)));
}

function lineDiscountMatchKey(productId: unknown, variants: unknown): string {
  const id = String(productId || "").trim();
  if (!id) return "";
  const parts: string[] = [];
  if (Array.isArray(variants)) {
    for (const item of variants) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const group = String(row.groupName || "").trim().toLowerCase();
      const option = String(row.option || "").trim().toLowerCase();
      if (!group && !option) continue;
      parts.push(`${group}=${option}`);
    }
  }
  parts.sort();
  return `${id}\n${parts.join("|")}`;
}

/**
 * Mesma regra do api-server (`limitedLineDiscountsForEdit`).
 * O vendedor limitado não leva o desconto da primeira linha para as outras.
 * Se a quantidade de linhas daquele item muda, o desconto dessas linhas fica zero.
 */
export function limitedLineDiscountsForEdit(
  storedProducts: unknown,
  incoming: Array<{ id?: unknown; selectedVariants?: unknown }>,
): number[] {
  const storedByKey = new Map<string, number[]>();
  if (Array.isArray(storedProducts)) {
    for (const item of storedProducts) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const key = lineDiscountMatchKey(row.id, row.selectedVariants);
      if (!key) continue;
      const list = storedByKey.get(key) ?? [];
      list.push(roundLineMoney(Math.max(0, Number(row.lineDiscount) || 0)));
      storedByKey.set(key, list);
    }
  }
  const incomingKeys = incoming.map((item) => lineDiscountMatchKey(item?.id, item?.selectedVariants));
  const incomingCounts = new Map<string, number>();
  for (const key of incomingKeys) {
    if (!key) continue;
    incomingCounts.set(key, (incomingCounts.get(key) ?? 0) + 1);
  }
  const cursor = new Map<string, number>();
  return incomingKeys.map((key) => {
    const storedList = key ? storedByKey.get(key) ?? [] : [];
    if (!key || (incomingCounts.get(key) ?? 0) !== storedList.length) return 0;
    const index = cursor.get(key) ?? 0;
    cursor.set(key, index + 1);
    return storedList[index] ?? 0;
  });
}
