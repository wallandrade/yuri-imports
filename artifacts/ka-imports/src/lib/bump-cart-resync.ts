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
  bumpOfferQty?: number;
  bumpOfferPrice?: number;
  bumpExcessPrice?: number;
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
  if (priced.length === 1) {
    const row = priced[0]!;
    const listOnly = close(row.sentPrice, list) && !close(list, charged);
    if (listOnly) {
      return {
        ...item,
        regularPrice: row.currentPrice,
        isBump: true,
        lineKey,
        selectedVariants: item.selectedVariants,
      };
    }
    const packageQty = item.bumpOfferQty;
    const packagePrice = item.bumpOfferPrice;
    const knownOffer = packageQty != null && packageQty > 0
      && packagePrice != null && packagePrice > 0;
    const rowQty = row.quantity;
    if (knownOffer && rowQty != null && rowQty > packageQty) {
      return {
        ...item,
        quantity: nextQty,
        price: row.currentPrice,
        bumpOfferQty: nextQty,
        bumpOfferPrice: row.currentPrice,
        bumpExcessPrice: row.currentPrice,
        isBump: true,
        lineKey,
        selectedVariants: item.selectedVariants,
      };
    }
    if (knownOffer && rowQty != null && rowQty < packageQty) {
      const excessPrice = row.currentPrice;
      const price = mixedBumpUnitPrice({
        quantity: nextQty,
        offerQty: packageQty,
        offerPrice: packagePrice,
        excessPrice,
      });
      return {
        ...item,
        quantity: nextQty,
        price: price ?? item.price,
        bumpExcessPrice: excessPrice,
        isBump: true,
        lineKey,
        selectedVariants: item.selectedVariants,
      };
    }
    if (knownOffer) {
      const offerPrice = row.currentPrice;
      const price = mixedBumpUnitPrice({
        quantity: nextQty,
        offerQty: item.bumpOfferQty,
        offerPrice,
        excessPrice: item.bumpExcessPrice,
      });
      return {
        ...item,
        quantity: nextQty,
        price: price ?? offerPrice,
        bumpOfferPrice: offerPrice,
        isBump: true,
        lineKey,
        selectedVariants: item.selectedVariants,
      };
    }
    if (close(row.currentPrice, list)) {
      return {
        ...item,
        quantity: nextQty,
        price: row.currentPrice,
        bumpExcessPrice: row.currentPrice,
        regularPrice: row.currentPrice,
        isBump: true,
        lineKey,
        selectedVariants: item.selectedVariants,
      };
    }
    const offerQty = rowQty ?? nextQty;
    return {
      ...item,
      quantity: nextQty,
      price: row.currentPrice,
      bumpOfferQty: offerQty,
      bumpOfferPrice: row.currentPrice,
      bumpMaxQty: Math.max(item.bumpMaxQty ?? 0, offerQty),
      isBump: true,
      lineKey,
      selectedVariants: item.selectedVariants,
    };
  }

  const offer = priced[0]!;
  const excess = priced[1];
  const offerQty = offer.quantity ?? item.bumpOfferQty ?? nextQty;
  const offerPrice = offer.currentPrice;
  const excessPrice = excess?.currentPrice ?? item.bumpExcessPrice;
  const price = mixedBumpUnitPrice({
    quantity: nextQty,
    offerQty,
    offerPrice,
    excessPrice,
  });
  return {
    ...item,
    quantity: nextQty,
    price: price ?? item.price,
    bumpOfferQty: offerQty,
    bumpOfferPrice: offerPrice,
    bumpExcessPrice: excessPrice,
    bumpMaxQty: Math.max(item.bumpMaxQty ?? 0, nextQty),
    isBump: true,
    lineKey,
    selectedVariants: item.selectedVariants,
  };
}

/**
 * Abaixo do pacote: tabela. No pacote: oferta. Acima: oferta mais excedente.
 * Sem o preço de tabela, devolve null e a quantidade não muda.
 */
export function mixedBumpUnitPrice(input: {
  quantity: number;
  offerQty?: number;
  offerPrice?: number;
  excessPrice?: number;
}): number | null {
  const qty = input.quantity;
  if (!(qty > 0) || input.offerPrice == null || !(input.offerPrice > 0) || input.offerQty == null || !(input.offerQty > 0)) {
    return null;
  }
  if (qty === input.offerQty) return input.offerPrice;
  if (input.excessPrice == null || !(input.excessPrice > 0)) return null;
  if (qty < input.offerQty) return input.excessPrice;
  return (input.offerQty * input.offerPrice + (qty - input.offerQty) * input.excessPrice) / qty;
}
