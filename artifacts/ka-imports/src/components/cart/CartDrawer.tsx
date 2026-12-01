import { motion, AnimatePresence } from "framer-motion";
import { X, Plus, Minus, ShoppingBag, ArrowRight, Trash2 } from "lucide-react";
import { cartLineId } from "@/lib/product-variants";
import { useCart } from "@/store/use-cart";
import { Button } from "@/components/ui/button";
import { checkoutPathForSlug, formatCurrency, getActiveSellerCode, getSellerSlugFromPath } from "@/lib/utils";
import { Link, useLocation } from "wouter";
import { PHARMA_COMPACT_THEME, useStoreTheme } from "@/lib/store-theme";

export function CartDrawer() {
  const { items, isOpen, setIsOpen, updateQuantity, removeItem, getSubtotal } = useCart();
  const [location, setLocation] = useLocation();
  const pharma = useStoreTheme() === PHARMA_COMPACT_THEME;

  const handleCheckout = () => {
    setIsOpen(false);
    const sellerCode = getSellerSlugFromPath(location) || getActiveSellerCode();
    const checkoutHref = checkoutPathForSlug(sellerCode);
    setLocation(checkoutHref);
  };

  if (pharma) {
    if (!isOpen) return null;
    const lines = items.filter((item) => !(item as { isBump?: boolean }).isBump);
    return (
      <>
        <button type="button" aria-label="Fechar carrinho" className="fixed inset-0 z-50 bg-black/35" onClick={() => setIsOpen(false)} />
        <div className="fixed inset-y-0 right-0 z-50 flex w-[calc(100%-3.5rem)] max-w-96 flex-col rounded-l-3xl bg-white shadow-2xl">
          <div className="flex items-center gap-2 border-b px-4 py-4">
            <ShoppingBag className="h-5 w-5 text-[var(--pharma-green)]" />
            <h2 className="text-lg font-bold">Meu Carrinho</h2>
          </div>
          <div className="flex-1 overflow-y-auto px-4 py-3">
            {lines.length === 0 ? (
              <p className="py-10 text-center text-sm text-neutral-500">Seu carrinho está vazio.</p>
            ) : (
              <div className="space-y-3">
                {lines.map((item) => {
                  const bump = items.find((candidate) =>
                    Boolean((candidate as { isBump?: boolean }).isBump) &&
                    (candidate as { bumpForProductId?: string }).bumpForProductId === item.id,
                  );
                  const lineId = cartLineId(item);
                  const flash = item.flashOffer === true;
                  const lineTotal = item.price * item.quantity + (bump ? bump.price * bump.quantity : 0);
                  return (
                    <div key={lineId} className="flex gap-3">
                      <img
                        src={item.image || "https://placehold.co/112x112/f3f4f6/9ca3af?text=+"}
                        alt=""
                        className="h-14 w-14 shrink-0 rounded-xl border border-neutral-200 object-contain bg-white"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-start gap-2">
                          <p className="line-clamp-2 min-w-0 flex-1 text-xs font-semibold uppercase text-neutral-900">{item.name}</p>
                          <button type="button" aria-label="Remover" className="shrink-0 text-neutral-400" onClick={() => removeItem(lineId)}>
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                        <p className="mt-1 text-xs text-neutral-500">
                          {flash ? `Oferta relâmpago · ${item.quantity} un` : `${formatCurrency(item.price)} cada`}
                        </p>
                        <div className="mt-1.5 flex items-center justify-between gap-2">
                          <p className="text-sm font-bold text-[var(--pharma-green-ink)]">{formatCurrency(lineTotal)}</p>
                          <div className="flex items-center rounded-full border border-neutral-200 bg-white">
                            <button
                              type="button"
                              aria-label="Diminuir"
                              disabled={item.quantity <= 1}
                              onClick={() => updateQuantity(lineId, item.quantity - 1)}
                              className="flex h-8 w-8 items-center justify-center text-neutral-600 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              <Minus className="h-3.5 w-3.5" />
                            </button>
                            <span className="min-w-5 px-0.5 text-center text-sm font-semibold text-neutral-900">{item.quantity}</span>
                            <button
                              type="button"
                              aria-label="Aumentar"
                              onClick={() => updateQuantity(lineId, item.quantity + 1)}
                              className="flex h-8 w-8 items-center justify-center text-neutral-600 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          {lines.length > 0 && (
            <div className="space-y-2 border-t px-4 py-4">
              <p className="text-base font-bold text-[var(--pharma-green-ink)]">Total: {formatCurrency(getSubtotal())}</p>
              <button type="button" className="h-11 w-full rounded-xl bg-[var(--pharma-green)] text-sm font-semibold text-white" onClick={handleCheckout}>
                Finalizar Pedido
              </button>
              <button type="button" className="h-11 w-full rounded-xl text-sm font-semibold text-neutral-700" onClick={() => setIsOpen(false)}>
                Continuar comprando
              </button>
            </div>
          )}
        </div>
      </>
    );
  }

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setIsOpen(false)}
            className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50"
          />
          <motion.div
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", damping: 25, stiffness: 200 }}
            className="fixed inset-y-0 right-0 w-full max-w-md bg-white shadow-2xl z-50 flex flex-col border-l border-border"
          >
            <div className="flex items-center justify-between p-6 border-b border-border">
              <h2 className="text-2xl font-display font-bold flex items-center gap-2">
                <ShoppingBag className="w-6 h-6 text-primary" />
                Seu Carrinho
              </h2>
              <Button variant="ghost" size="icon" onClick={() => setIsOpen(false)} className="rounded-full">
                <X className="w-5 h-5" />
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto p-6">
              {items.length === 0 ? (
                <div className="flex flex-col items-center justify-center h-full text-center space-y-6">
                  <div className="w-48 h-48 relative">
                    <div className="absolute inset-0 bg-primary/5 rounded-full blur-2xl"></div>
                    <img 
                      src={`${import.meta.env.BASE_URL}images/empty-cart.png`} 
                      alt="Carrinho vazio" 
                      className="w-full h-full object-contain relative z-10"
                      onError={(e) => {
                        // fallback if image generation failed
                        const parent = e.currentTarget.parentElement;
                        if (!parent) return;
                        e.currentTarget.style.display = "none";
                        const fallback = document.createElement("div");
                        fallback.className = "w-full h-full flex items-center justify-center text-primary/20";
                        const svgNS = "http://www.w3.org/2000/svg";
                        const icon = document.createElementNS(svgNS, "svg");
                        icon.setAttribute("width", "64");
                        icon.setAttribute("height", "64");
                        icon.setAttribute("viewBox", "0 0 24 24");
                        icon.setAttribute("fill", "none");
                        icon.setAttribute("stroke", "currentColor");
                        icon.setAttribute("stroke-width", "2");
                        icon.setAttribute("stroke-linecap", "round");
                        icon.setAttribute("stroke-linejoin", "round");

                        const pathOuter = document.createElementNS(svgNS, "path");
                        pathOuter.setAttribute("d", "M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z");
                        const pathTop = document.createElementNS(svgNS, "path");
                        pathTop.setAttribute("d", "M3 6h18");
                        const pathInner = document.createElementNS(svgNS, "path");
                        pathInner.setAttribute("d", "M16 10a4 4 0 0 1-8 0");

                        icon.append(pathOuter, pathTop, pathInner);
                        fallback.appendChild(icon);
                        parent.appendChild(fallback);
                      }}
                    />
                  </div>
                  <div>
                    <h3 className="text-xl font-bold text-foreground">Seu carrinho está vazio</h3>
                    <p className="text-muted-foreground mt-2">Explore nossos produtos e adicione itens ao carrinho.</p>
                  </div>
                  <Button onClick={() => setIsOpen(false)} className="mt-4">
                    Continuar Comprando
                  </Button>
                </div>
              ) : (
                <div className="space-y-6">
                  {items.filter((item) => !(item as { isBump?: boolean }).isBump).map((item) => {
                    const bumpItem = items.find(
                      (i) => !!(i as { isBump?: boolean }).isBump &&
                        (i as { bumpForProductId?: string }).bumpForProductId === item.id
                    ) as ({ quantity: number; price: number } | undefined);
                    const totalQty = bumpItem ? item.quantity + bumpItem.quantity : item.quantity;
                    return (
                    <motion.div 
                      layout
                      initial={{ opacity: 0, y: 20 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, scale: 0.9 }}
                      key={cartLineId(item)} 
                      className="flex gap-4 p-3 rounded-2xl border bg-gray-50 border-border/50"
                    >
                      <div className="w-20 h-20 bg-white rounded-xl overflow-hidden shrink-0 shadow-sm">
                        <img 
                          src={item.image || "https://images.unsplash.com/photo-1505740420928-5e560c06d30e?w=200&q=80"} 
                          alt={item.name} 
                          className="w-full h-full object-cover"
                        />
                      </div>
                      <div className="flex-1 flex flex-col py-1">
                        <div className="flex justify-between items-start gap-2">
                          <div className="flex-1">
                            <h4 className="font-semibold text-foreground leading-tight line-clamp-2">{item.name}</h4>
                            {Boolean((item as { variantLabel?: string }).variantLabel) && (
                              <p className="text-[11px] text-muted-foreground mt-0.5">{(item as { variantLabel?: string }).variantLabel}</p>
                            )}
                            {item.flashOffer ? (
                              <p className="text-[11px] font-semibold text-primary mt-0.5">Oferta relâmpago · {item.quantity} un</p>
                            ) : null}
                            {bumpItem && (
                              <span className="inline-flex items-center gap-1 text-[10px] bg-green-100 text-green-700 px-1.5 py-0.5 rounded-full font-semibold mt-0.5">
                                🏷️ Desconto aplicado no checkout
                              </span>
                            )}
                          </div>
                          <button 
                            onClick={() => removeItem(cartLineId(item))}
                            className="text-muted-foreground hover:text-destructive p-1 transition-colors"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                        <div className="mt-auto flex items-end justify-between">
                          <span className="font-bold text-primary">{formatCurrency(item.price)}</span>
                          <div className="flex items-center gap-3 bg-white border border-border rounded-lg p-1 shadow-sm">
                            <button 
                              onClick={() => updateQuantity(cartLineId(item), item.quantity - 1)}
                              className="w-6 h-6 flex items-center justify-center rounded-md hover:bg-muted text-foreground transition-colors"
                            >
                              <Minus className="w-3 h-3" />
                            </button>
                            <span className="text-sm font-medium w-4 text-center">{totalQty}</span>
                            <button
                              type="button"
                              onClick={() => updateQuantity(cartLineId(item), item.quantity + 1)}
                              className="w-6 h-6 flex items-center justify-center rounded-md hover:bg-muted text-foreground transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              <Plus className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      </div>
                    </motion.div>
                    );
                  })}
                </div>
              )}
            </div>

            {items.length > 0 && (
              <div className="p-4 bg-gray-50 border-t border-border shrink-0">
                <div className="flex items-center justify-between mb-3 text-base">
                  <span className="font-medium text-muted-foreground">Subtotal</span>
                  <span className="font-display font-bold text-xl text-foreground">
                    {formatCurrency(getSubtotal())}
                  </span>
                </div>
                <div className="flex flex-col gap-2">
                  <Button className="w-full shadow-xl shadow-primary/20" onClick={handleCheckout}>
                    Finalizar Pedido
                    <ArrowRight className="w-4 h-4 ml-2" />
                  </Button>
                  <Button variant="outline" className="w-full" onClick={() => setIsOpen(false)}>
                    Continuar comprando
                  </Button>
                </div>
              </div>
            )}
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
