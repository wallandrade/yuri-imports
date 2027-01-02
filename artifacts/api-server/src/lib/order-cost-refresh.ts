/**
 * Botão "Recalcular custo" no card do pedido.
 * Só preenche itens sem custo (ausente ou zero) com o custo atual do catálogo.
 * Item que já tem custo maior que zero fica como está (custo do dia da venda).
 */

export type CostRefreshChange = {
  id: string;
  name: string;
  quantity: number;
  previousCost: number;
  newCost: number;
};

function itemId(item: Record<string, unknown>): string {
  return String(item.id ?? item.productId ?? "").trim();
}

export function storedItemCost(item: Record<string, unknown>): number {
  const raw = Number(item.costPrice ?? item.costprice ?? item.cost ?? NaN);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** Ids dos itens que estão sem custo e podem ser preenchidos. */
export function missingCostProductIds(items: Array<Record<string, unknown>>): string[] {
  const ids = new Set<string>();
  for (const item of items) {
    const id = itemId(item);
    if (!id) continue;
    if (storedItemCost(item) > 0) continue;
    ids.add(id);
  }
  return Array.from(ids);
}

export function fillMissingItemCosts(
  items: Array<Record<string, unknown>>,
  catalogCostById: Map<string, number>,
): { items: Array<Record<string, unknown>>; changes: CostRefreshChange[] } {
  const changes: CostRefreshChange[] = [];
  const next = items.map((item) => {
    const id = itemId(item);
    if (!id) return item;
    if (storedItemCost(item) > 0) return item;
    const catalogCost = Number(catalogCostById.get(id) ?? NaN);
    if (!Number.isFinite(catalogCost) || catalogCost <= 0) return item;
    const newCost = Math.round(catalogCost * 100) / 100;
    changes.push({
      id,
      name: String(item.name ?? "Produto"),
      quantity: Number(item.quantity) || 0,
      previousCost: 0,
      newCost,
    });
    return { ...item, costPrice: newCost };
  });
  return { items: next, changes };
}

export function costRefreshDetail(changes: CostRefreshChange[]): string {
  return changes
    .map((c) => `${c.quantity}x ${c.name}: R$ ${c.previousCost.toFixed(2)} → R$ ${c.newCost.toFixed(2)}`)
    .join("; ")
    .slice(0, 900);
}
