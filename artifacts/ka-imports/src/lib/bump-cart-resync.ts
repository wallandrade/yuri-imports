export type BumpPriceRow = {
  id: string;
  sentPrice: number;
  currentPrice: number;
  quantity?: number;
  lineKey?: string;
  bumpLine?: boolean;
};

export type BumpCartLine = {
  id: string;
  lineKey?: string;
  isBump?: boolean;
  bumpProductId?: string;
  price: number;
  regularPrice?: number;
  quantity: number;
  bumpMaxQty?: number;
  selectedVariants?: unknown;
};

function close(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.001;
}

/** Linha de preço do bump. A âncora do mesmo produto não pode consumir. */
export function isBumpPriceRow(row: BumpPriceRow): boolean {
  return row.bumpLine === true || Boolean(row.lineKey);
}

export function takeBumpPriceRows<T extends BumpCartLine>(item: T, pending: BumpPriceRow[]): T | null {
  const lineKey = item.lineKey || item.id;
  const productId = String(item.bumpProductId || "");
  const charged = Number(item.price);
  const list = Number(item.regularPrice ?? item.price);
  const matches = pending.filter((row) => {
    if (!isBumpPriceRow(row)) return false;
    if (row.lineKey) return row.lineKey === lineKey;
    return productId !== "" && row.id === productId && (close(row.sentPrice, charged) || close(row.sentPrice, list));
  });
  if (matches.length === 0) return null;
  for (const row of matches) {
    const index = pending.indexOf(row);
    if (index >= 0) pending.splice(index, 1);
  }
  const priced = matches.filter((row) => row.currentPrice > 0 && (row.quantity == null || row.quantity > 0));
  if (priced.length === 0) return item;
  const hasQuantity = priced.some((row) => row.quantity != null);
  const nextQty = hasQuantity
    ? priced.reduce((sum, row) => sum + (row.quantity ?? 0), 0)
    : item.quantity;
  const total = hasQuantity
    ? priced.reduce((sum, row) => sum + row.currentPrice * (row.quantity ?? 0), 0)
    : priced[0]!.currentPrice * item.quantity;
  if (!(nextQty > 0) || !(total > 0)) return item;
  const blended = total / nextQty;
  const listOnly = priced.length === 1 && close(priced[0]!.sentPrice, list) && !close(list, charged);
  return {
    ...item,
    quantity: nextQty,
    price: listOnly ? item.price : blended,
    regularPrice: listOnly ? blended : item.regularPrice,
    bumpMaxQty: Math.max(item.bumpMaxQty ?? 0, nextQty),
    isBump: true,
    lineKey,
    selectedVariants: item.selectedVariants,
  };
}
