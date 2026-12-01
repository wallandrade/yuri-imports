import { useMemo, useState } from "react";
import { useLocation } from "wouter";
import type { Product } from "@workspace/api-client-react";
import { checkoutPathForSlug, formatCurrency, getActiveSellerCode } from "@/lib/utils";
import { isCatalogSoldOut } from "@/lib/product-availability";
import { useCart } from "@/store/use-cart";
import { claimPendingFlashIfAny } from "@/lib/flash-offer";
import { usePharmaAddedNotice } from "@/components/pharma/PharmaAddedNotice";
import { catalogUnitPrice } from "@/lib/catalog-unit-price";
import { pharmaOffPercent, pharmaSalePrice } from "@/lib/pharma-catalog-query";
import { ShoppingCart } from "lucide-react";
import { TrustMarks } from "@/components/pharma/TrustMarks";
import { toast } from "sonner";

type SelectedVariant = { groupName?: string; option?: string };

const FALLBACK = "https://placehold.co/200x200/f3f4f6/9ca3af?text=+";

export function PharmaProductPurchase({
  product,
  sellerSlug,
  image,
  selectedVariants,
  variantError,
  hasRequiredVariants,
}: {
  product: Product;
  sellerSlug?: string;
  image?: string | null;
  selectedVariants: SelectedVariant[];
  variantError: string | null;
  hasRequiredVariants: boolean;
}) {
  const { addItem, setIsOpen } = useCart();
  const showNotice = usePharmaAddedNotice((state) => state.show);
  const [, setLocation] = useLocation();
  const [quantity, setQuantity] = useState(1);
  const isSoldOut = isCatalogSoldOut(product);
  const bulkEnabled = Boolean((product as { bulkDiscountEnabled?: boolean }).bulkDiscountEnabled);
  const tiers = (product as { bulkDiscountTiers?: unknown }).bulkDiscountTiers;
  const hasTiers = bulkEnabled && Array.isArray(tiers) && tiers.length > 0;
  const listPrice = Number(product.price) || 0;
  const oneBox = catalogUnitPrice(product, 1);
  const unitPrice = catalogUnitPrice(product, quantity);
  const total = unitPrice * quantity;
  const photo = image || product.image || FALLBACK;
  const selectedCard = quantity >= 4 ? 4 : quantity;

  const wholesaleHint = useMemo(() => {
    if (!hasTiers) return null;
    const current = catalogUnitPrice(product, quantity);
    const next = [1, 2, 3, 4]
      .filter((qty) => qty > quantity)
      .map((qty) => ({ qty, price: catalogUnitPrice(product, qty) }))
      .find((item) => item.price < current - 0.001);
    if (!next || !(oneBox > 0)) return null;
    const percent = Math.max(1, Math.round((1 - next.price / oneBox) * 100));
    return { more: next.qty - quantity, price: next.price, percent };
  }, [hasTiers, quantity, product, oneBox]);

  function guard(): boolean {
    if (!hasRequiredVariants) {
      toast.error(variantError || "Selecione as variantes para continuar.");
      return false;
    }
    return true;
  }

  async function add(closeDrawer: boolean) {
    if (!guard()) return;
    const flash = await claimPendingFlashIfAny(product.id, quantity);
    if (flash.error) {
      toast.error(flash.error);
      return;
    }
    addItem(product, {
      quantity,
      unitPrice: flash.reservation ? flash.reservation.flashPrice : unitPrice,
      selectedVariants,
      flash: flash.reservation
        ? { reservationId: flash.reservation.id, expiresAt: flash.reservation.expiresAt, catalogPrice: unitPrice }
        : undefined,
    });
    if (closeDrawer) setIsOpen(false);
    showNotice({ name: product.name, image: photo, addedQty: quantity });
  }

  async function buyNow() {
    if (!guard()) return;
    const flash = await claimPendingFlashIfAny(product.id, quantity);
    if (flash.error) {
      toast.error(flash.error);
      return;
    }
    addItem(product, {
      quantity,
      unitPrice: flash.reservation ? flash.reservation.flashPrice : unitPrice,
      selectedVariants,
      flash: flash.reservation
        ? { reservationId: flash.reservation.id, expiresAt: flash.reservation.expiresAt, catalogPrice: unitPrice }
        : undefined,
    });
    setIsOpen(false);
    setLocation(checkoutPathForSlug(sellerSlug || getActiveSellerCode()));
  }

  const circles = (count: number) => (
    <div className="flex justify-center -space-x-1.5">
      {Array.from({ length: count }).map((_, index) => (
        <img key={index} src={photo} alt="" className="h-6 w-6 rounded-full border-2 border-white object-cover" />
      ))}
    </div>
  );

  return (
    <div className="space-y-4">
      {isSoldOut && <p className="text-sm font-semibold text-[var(--pharma-off)]">Produto esgotado no momento.</p>}
      {hasTiers ? (
        <>
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400">Tabela de preços</h2>
          <div className="grid grid-cols-4 gap-1.5">
            {[1, 2, 3, 4].map((qty) => {
              const price = catalogUnitPrice(product, qty);
              const cheaper = price < oneBox - 0.001;
              const percent = cheaper ? pharmaOffPercent(oneBox, price) : null;
              const selected = selectedCard === qty;
              return (
                <button
                  key={qty}
                  type="button"
                  onClick={() => setQuantity(qty)}
                  className={`rounded-2xl border px-1 py-2 text-center ${selected ? "border-[var(--pharma-green)] bg-[var(--pharma-green-soft)]" : "border-neutral-200 bg-white"}`}
                >
                  {circles(qty)}
                  <p className={`mt-1.5 text-xs font-semibold ${selected ? "text-[var(--pharma-green-ink)]" : "text-neutral-700"}`}>{qty >= 4 ? "4cx+" : `${qty}cx`}</p>
                  <p className="text-xs font-bold leading-tight text-[var(--pharma-green)]">{formatCurrency(price)}</p>
                  {cheaper && percent != null && (
                    <p className="text-[10px] leading-tight">
                      <span className="text-neutral-400 line-through">{formatCurrency(oneBox)}</span>
                      <span className="ml-0.5 text-[var(--pharma-off)]">-{percent}%</span>
                    </p>
                  )}
                </button>
              );
            })}
          </div>
        </>
      ) : (
        circles(Math.min(4, quantity))
      )}

      <div className="flex items-center justify-between gap-3 rounded-full border border-neutral-200 bg-white px-4 py-2">
        <div className="flex items-center gap-3">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-neutral-400">Qtd</span>
          <div className="flex items-center">
            <button type="button" className="h-8 w-8 text-lg text-neutral-500" onClick={() => setQuantity((value) => Math.max(1, value - 1))} aria-label="Diminuir">−</button>
            <span className="w-6 text-center text-sm font-semibold">{quantity}</span>
            <button type="button" className="h-8 w-8 text-lg text-neutral-500" onClick={() => setQuantity((value) => Math.min(99, value + 1))} aria-label="Aumentar">+</button>
          </div>
        </div>
        <div className="text-right">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-400">Total</p>
          {!hasTiers && pharmaSalePrice(product as never) < listPrice && (
            <p className="text-xs text-neutral-400 line-through">{formatCurrency(listPrice * quantity)}</p>
          )}
          <p className="text-lg font-bold leading-none text-neutral-900">{formatCurrency(total)}</p>
        </div>
      </div>

      {wholesaleHint && (
        <p className="rounded-2xl bg-[var(--pharma-green-soft)] px-4 py-3 text-sm leading-snug text-[var(--pharma-green-ink)]">
          Adicione mais {wholesaleHint.more} un. para garantir preço de atacado ({formatCurrency(wholesaleHint.price)}) e economize {wholesaleHint.percent}% vs varejo.
        </p>
      )}

      {hasTiers ? (
        <button
          type="button"
          onClick={() => add(false)}
          className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-[var(--pharma-green)] text-base font-semibold text-white disabled:opacity-50"
        >
          <ShoppingCart className="h-5 w-5" />
          Adicionar ao carrinho
        </button>
      ) : (
        <div className="grid gap-2">
          <button
            type="button"
            onClick={() => add(true)}
            className="h-12 w-full rounded-xl border border-neutral-300 bg-white text-sm font-semibold disabled:opacity-50"
          >
            Adicionar ao carrinho
          </button>
          <button
            type="button"
            onClick={buyNow}
            className="h-12 w-full rounded-xl bg-[var(--pharma-green)] text-sm font-semibold text-white disabled:opacity-50"
          >
            Comprar agora
          </button>
        </div>
      )}

      <TrustMarks className="justify-center pt-0.5" />
    </div>
  );
}
