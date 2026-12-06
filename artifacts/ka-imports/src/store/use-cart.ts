import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { CartItem, Product } from "@workspace/api-client-react";
import { catalogBaseUnitPrice, catalogUnitPrice } from "@/lib/catalog-unit-price";
import { isProductUnavailable } from "@/lib/product-availability";
import {
  buildVariantLabel,
  cartLineKey,
  normalizeSelectedVariants,
  parseVariantGroups,
  variantImageFromSelection,
  variantSelectionError,
  type SelectedVariant,
} from "@/lib/product-variants";

export { isProductUnavailable };

type BulkDiscountTier = {
  minQty: number;
  maxQty: number | null;
  unitPrice: number;
  label?: string | null;
};

type CartItemExtended = CartItem & {
  image?: string;
  baseUnitPrice: number;
  regularPrice: number;
  bulkDiscountEnabled?: boolean;
  bulkDiscountTiers?: BulkDiscountTier[];
  selectedVariants?: SelectedVariant[];
  variantLabel?: string;
  lineKey?: string;
  isBump?: boolean;
  bumpForProductId?: string;
  bumpOfferId?: string;
  bumpProductId?: string;
  bumpTierQty?: number;
  bumpMaxQty?: number;
  flashOffer?: boolean;
  flashReservationId?: string;
  flashUnitPrice?: number;
  flashExpiresAt?: string;
};

function matchesCartLine(item: { id: string; lineKey?: string }, itemId: string): boolean {
  if (item.lineKey) return item.lineKey === itemId;
  return item.id === itemId;
}

function sameCartLine(item: CartItemExtended, lineKey: string): boolean {
  if (item.isBump) return false;
  const currentKey = item.lineKey || cartLineKey(item.id, item.selectedVariants ?? []);
  return currentKey === lineKey;
}

function getBaseUnitPrice(product: Product): number {
  return catalogBaseUnitPrice(product);
}

function parseBulkDiscountTiers(raw: unknown): BulkDiscountTier[] {
  if (!Array.isArray(raw)) return [];

  const normalized = raw
    .map((tier) => {
      const item = tier as Record<string, unknown>;
      const minQty = Number(item.minQty);
      const maxQtyRaw = item.maxQty;
      const maxQty = maxQtyRaw == null ? null : Number(maxQtyRaw);
      const unitPrice = Number(item.unitPrice);
      const label = item.label == null ? null : String(item.label);

      if (!Number.isFinite(minQty) || minQty < 1) return null;
      if (maxQty !== null && (!Number.isFinite(maxQty) || maxQty < minQty)) return null;
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) return null;

      const parsed: BulkDiscountTier = { minQty, maxQty, unitPrice, label };
      return parsed;
    })
    .filter((tier): tier is BulkDiscountTier => tier !== null);

  return normalized.sort((a, b) => a.minQty - b.minQty);
}

function getTierUnitPrice(baseUnitPrice: number, quantity: number, tiers: BulkDiscountTier[]): number {
  if (tiers.length === 0) return baseUnitPrice;
  const match = tiers.find((tier) => quantity >= tier.minQty && (tier.maxQty == null || quantity <= tier.maxQty));
  return match?.unitPrice ?? baseUnitPrice;
}

export type ServerUnitPrice = {
  id: string;
  sentPrice: number;
  currentPrice: number;
  quantity?: number;
};

type CatalogProduct = Product & {
  bulkDiscountEnabled?: boolean;
  bulkDiscountTiers?: unknown;
};

interface CartState {
  items: CartItemExtended[];
  isOpen: boolean;
  setIsOpen: (isOpen: boolean) => void;
  resyncFromCatalog: (catalog: CatalogProduct[] | null, serverPrices?: ServerUnitPrice[]) => void;
  alignCatalogPrices: (catalog: CatalogProduct[]) => void;
  addItem: (
    product: Product,
    options?: {
      quantity?: number;
      unitPrice?: number;
      selectedVariants?: Array<{ groupName?: string; option?: string }>;
      flash?: { reservationId: string; expiresAt: string; catalogPrice?: number };
    },
  ) => void;
  addBumpItem: (
    bumpOfferId: string,
    anchorProductId: string,
    product: { id: string; name: string; price: number; image?: string },
    bumpedPrice: number,
    bumpedQty: number,
    tierQty?: number,
  ) => void;
  removeItem: (itemId: string) => void;
  updateQuantity: (itemId: string, quantity: number) => void;
  clearCart: () => void;
  getSubtotal: () => number;
  getCardSubtotal: () => number;
}

export const useCart = create<CartState>()(
  persist(
    (set, get) => ({
      items: [],
      isOpen: false,

      setIsOpen: (isOpen) => set({ isOpen }),

      resyncFromCatalog: (catalog, serverPrices = []) => {
        const byId = catalog ? new Map(catalog.map((product) => [product.id, product])) : null;
        set((state) => {
          const pending = serverPrices.map((row) => ({ ...row }));
          return {
            items: state.items.flatMap((item) => {
              if (item.isBump) {
                const productId = String(item.bumpProductId || "");
                if (!productId) return [item];
                const charged = Number(item.price);
                const list = Number(item.regularPrice ?? item.price);
                const takeMatches = (sent: number) => pending.filter((row) =>
                  row.id === productId && Math.abs(row.sentPrice - sent) < 0.001,
                );
                const chargedMatches = takeMatches(charged);
                if (chargedMatches.length > 1 || (chargedMatches[0]?.quantity != null && chargedMatches[0].quantity < item.quantity)) {
                  const [offerRow, ...extraRows] = chargedMatches;
                  if (!offerRow || !(offerRow.currentPrice > 0)) return [item];
                  for (const row of chargedMatches) {
                    const index = pending.indexOf(row);
                    if (index >= 0) pending.splice(index, 1);
                  }
                  const offerQty = offerRow.quantity != null && offerRow.quantity > 0
                    ? offerRow.quantity
                    : item.quantity;
                  const extras = extraRows.flatMap((row) => {
                    const qty = row.quantity ?? 0;
                    if (!(qty > 0) || !(row.currentPrice > 0)) return [];
                    return [{
                      id: productId,
                      name: item.name,
                      price: row.currentPrice,
                      baseUnitPrice: row.currentPrice,
                      regularPrice: row.currentPrice,
                      quantity: qty,
                      image: item.image,
                    } as CartItemExtended];
                  });
                  return [{
                    ...item,
                    price: offerRow.currentPrice,
                    quantity: offerQty,
                    bumpMaxQty: offerQty,
                  }, ...extras];
                }
                const take = (sent: number) => {
                  const index = pending.findIndex((row) =>
                    row.id === productId && Math.abs(row.sentPrice - sent) < 0.001,
                  );
                  if (index < 0) return null;
                  const accepted = pending[index]?.currentPrice;
                  if (typeof accepted !== "number" || !(accepted > 0)) return null;
                  pending.splice(index, 1);
                  return accepted;
                };
                const nextCharged = take(charged);
                const nextList = Math.abs(list - charged) < 0.001 ? nextCharged : take(list);
                if (nextCharged == null && nextList == null) return [item];
                return [{
                  ...item,
                  price: nextCharged ?? item.price,
                  regularPrice: nextList ?? item.regularPrice,
                }];
              }
              const product = byId?.get(item.id);
              if (byId && (!product || isProductUnavailable(product))) return [];

              const sentPrice = item.flashOffer && item.flashReservationId
                ? Number(item.flashUnitPrice ?? item.price)
                : item.price;
              const changeIndex = pending.findIndex((row) =>
                row.id === item.id && Math.abs(row.sentPrice - sentPrice) < 0.001,
              );
              const accepted = changeIndex >= 0 ? pending.splice(changeIndex, 1)[0]?.currentPrice : null;
              if (item.flashOffer && item.flashReservationId) {
                const price = accepted ?? sentPrice;
                return [{ ...item, price, baseUnitPrice: price, flashUnitPrice: price }];
              }
              if (!product) {
                if (accepted == null) return [item];
                return [{ ...item, price: accepted }];
              }

            const bulkDiscountEnabled = product.bulkDiscountEnabled === true;
            const bulkDiscountTiers = bulkDiscountEnabled
              ? parseBulkDiscountTiers(product.bulkDiscountTiers)
              : [];
            const baseUnitPrice = getBaseUnitPrice(product);
            const price = accepted ?? catalogUnitPrice(product, item.quantity);
              return [{
                ...item,
                price,
                baseUnitPrice,
                regularPrice: Number(product.price) || item.regularPrice,
                bulkDiscountEnabled,
                bulkDiscountTiers,
              }];
            }),
          };
        });
      },

      alignCatalogPrices: (catalog) => {
        const byId = new Map(catalog.map((product) => [product.id, product]));
        set((state) => {
          let changed = false;
          const items = state.items.map((item) => {
            if (item.isBump || (item.flashOffer && item.flashReservationId)) return item;
            const product = byId.get(item.id);
            if (!product || isProductUnavailable(product)) return item;
            const price = catalogUnitPrice(product, item.quantity);
            const baseUnitPrice = catalogBaseUnitPrice(product);
            const bulkDiscountEnabled = product.bulkDiscountEnabled === true;
            const bulkDiscountTiers = bulkDiscountEnabled
              ? parseBulkDiscountTiers(product.bulkDiscountTiers)
              : [];
            const regularPrice = Number(product.price) || item.regularPrice;
            const samePrice = Math.abs(price - item.price) < 0.001;
            const sameBase = Math.abs(baseUnitPrice - Number(item.baseUnitPrice ?? item.price)) < 0.001;
            const sameBulk = bulkDiscountEnabled === (item.bulkDiscountEnabled === true);
            if (samePrice && sameBase && sameBulk) return item;
            changed = true;
            return { ...item, price, baseUnitPrice, regularPrice, bulkDiscountEnabled, bulkDiscountTiers };
          });
          return changed ? { items } : state;
        });
      },

      addBumpItem: (bumpOfferId, anchorProductId, product, bumpedPrice, bumpedQty, tierQty) => {
        if (!(bumpedPrice > 0) || !Number.isInteger(bumpedQty) || bumpedQty <= 0) return;
        const cartId = `bump_${bumpOfferId}`;
        const parsedTier = Number(tierQty);
        const bumpTierQty = Number.isInteger(parsedTier) && parsedTier > 1 ? parsedTier : undefined;
        set((state) => {
          const exists = state.items.some((i) => i.id === cartId);
          if (exists) {
            return {
              items: state.items.map((i) =>
                i.id === cartId
                  ? { ...i, price: bumpedPrice, regularPrice: product.price, quantity: bumpedQty, bumpForProductId: anchorProductId, bumpProductId: product.id, bumpTierQty, bumpMaxQty: bumpedQty, image: product.image, name: product.name }
                  : i
              ),
            };
          }
          return {
            items: [
              ...state.items,
              {
                id: cartId,
                name: product.name,
                price: bumpedPrice,
                baseUnitPrice: product.price,
                regularPrice: product.price,
                quantity: bumpedQty,
                image: product.image,
                isBump: true,
                bumpForProductId: anchorProductId,
                bumpOfferId,
                bumpProductId: product.id,
                bumpTierQty,
                bumpMaxQty: bumpedQty,
              } as CartItemExtended,
            ],
          };
        });
      },

      addItem: (product, options) => {
        set((state) => {
          if (isProductUnavailable(product)) {
            return state;
          }

          const addQuantity = Math.max(1, Number(options?.quantity ?? 1) || 1);
          const variantGroups = parseVariantGroups((product as Product & { variantGroups?: unknown }).variantGroups);
          if (variantSelectionError(variantGroups, options?.selectedVariants)) {
            return state;
          }
          const selectedVariants = normalizeSelectedVariants(variantGroups, options?.selectedVariants);
          const variantLabel = buildVariantLabel(selectedVariants);
          const displayName = variantLabel ? `${product.name} - ${variantLabel}` : product.name;
          const lineKey = cartLineKey(product.id, selectedVariants);
          const lineImage = variantImageFromSelection(variantGroups, selectedVariants) || product.image;
          const regularPrice = product.price;

          if (options?.flash) {
            const flashPrice = Number(options.unitPrice);
            if (!Number.isFinite(flashPrice) || flashPrice <= 0) return state;
            const kept = state.items.filter((item) => !sameCartLine(item, lineKey));
            return {
              items: [
                ...kept,
                {
                  id: product.id,
                  lineKey,
                  name: displayName,
                  price: flashPrice,
                  baseUnitPrice: flashPrice,
                  regularPrice: options.flash.catalogPrice ?? regularPrice,
                  quantity: addQuantity,
                  image: lineImage,
                  bulkDiscountEnabled: false,
                  bulkDiscountTiers: [],
                  selectedVariants,
                  variantLabel: variantLabel || undefined,
                  flashOffer: true,
                  flashReservationId: options.flash.reservationId,
                  flashUnitPrice: flashPrice,
                  flashExpiresAt: options.flash.expiresAt,
                } as CartItemExtended,
              ],
              isOpen: true,
            };
          }

          const bulkDiscountEnabled = (product as Product & { bulkDiscountEnabled?: boolean }).bulkDiscountEnabled === true;
          const bulkDiscountTiers = bulkDiscountEnabled
            ? parseBulkDiscountTiers((product as Product & { bulkDiscountTiers?: unknown }).bulkDiscountTiers)
            : [];
          const baseUnitPrice = getBaseUnitPrice(product);

          const existingItem = state.items.find((item) => sameCartLine(item, lineKey));
          if (existingItem?.flashOffer) {
            return {
              items: state.items.map((item) =>
                sameCartLine(item, lineKey)
                  ? { ...item, quantity: item.quantity + addQuantity }
                  : item,
              ),
              isOpen: true,
            };
          }

          if (existingItem) {
            const nextQuantity = existingItem.quantity + addQuantity;
            const tiersForPrice = bulkDiscountEnabled ? (existingItem.bulkDiscountTiers ?? bulkDiscountTiers) : [];
            const nextPrice = options?.unitPrice ?? getTierUnitPrice(baseUnitPrice, nextQuantity, tiersForPrice);
            return {
              items: state.items.map((item) =>
                sameCartLine(item, lineKey)
                  ? {
                    ...item,
                    name: displayName,
                    quantity: nextQuantity,
                    price: nextPrice,
                    baseUnitPrice,
                    image: lineImage,
                    bulkDiscountEnabled,
                    bulkDiscountTiers: tiersForPrice,
                    selectedVariants,
                    variantLabel: variantLabel || undefined,
                    lineKey,
                  }
                  : item
              ),
              isOpen: true,
            };
          }

          const initialPrice = options?.unitPrice ?? getTierUnitPrice(baseUnitPrice, addQuantity, bulkDiscountTiers);

          return {
            items: [
              ...state.items,
              {
                id: product.id,
                lineKey,
                name: displayName,
                price: initialPrice,
                baseUnitPrice,
                regularPrice,
                quantity: addQuantity,
                image: lineImage,
                bulkDiscountEnabled,
                bulkDiscountTiers,
                selectedVariants,
                variantLabel: variantLabel || undefined,
              } as CartItemExtended,
            ],
            isOpen: true,
          };
        });
      },

      removeItem: (itemId) => {
        set((state) => {
          const touchedProductIds = new Set(
            state.items
              .filter((item) => item.lineKey === itemId || item.id === itemId)
              .map((item) => item.id),
          );
          const kept = state.items.filter(
            (item) => item.lineKey !== itemId && item.id !== itemId && item.bumpForProductId !== itemId,
          );
          const productStillThere = (productId: string) =>
            kept.some((item) => item.id === productId && item.isBump !== true);
          return {
            items: kept.filter((item) => {
              if (item.isBump !== true) return true;
              const anchor = item.bumpForProductId;
              if (!anchor || !touchedProductIds.has(anchor)) return true;
              return productStillThere(anchor);
            }),
          };
        });
      },

      updateQuantity: (itemId, quantity) => {
        set((state) => ({
          items: state.items.map((item) => {
            if (!matchesCartLine(item, itemId)) return item;
            if (item.flashOffer) {
              return { ...item, quantity: Math.max(1, quantity) };
            }
            const nextQuantity = Math.max(1, Math.trunc(Number(quantity) || 1));
            const cappedQuantity = item.isBump === true && item.bumpMaxQty != null && item.bumpMaxQty > 0
              ? Math.min(item.bumpMaxQty, nextQuantity)
              : nextQuantity;
            return {
              ...item,
              quantity: cappedQuantity,
              price: item.isBump === true
                ? Number(item.price)
                : (item.bulkDiscountEnabled === true)
                  ? getTierUnitPrice(Number(item.baseUnitPrice ?? item.price), cappedQuantity, item.bulkDiscountTiers ?? [])
                  : Number(item.baseUnitPrice ?? item.price),
            };
          }),
        }));
      },

      clearCart: () => set({ items: [] }),

      getSubtotal: () => {
        return get().items.reduce((total, item) => total + item.price * item.quantity, 0);
      },

      getCardSubtotal: () => {
        return get().items.reduce(
          (total, item) => total + (item.regularPrice ?? item.price) * item.quantity,
          0
        );
      },
    }),
    {
      name: "ka-imports-cart",
      partialize: (state) => ({ items: state.items }),
    }
  )
);
