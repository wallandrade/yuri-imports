/**
 * SellerCheckoutPage — handles /:seller/checkout and /:seller/checkout?product=:id
 *
 * 1. Confirma o vendedor na API antes de gravar. Link inválido não substitui o salvo.
 * 2. Busca o WhatsApp desse vendedor e guarda em sessionStorage.
 * 3. Se ?product= estiver presente, deixa o Checkout incluir o produto no carrinho.
 */
import { useRef, useEffect } from "react";
import { useRoute, useSearch } from "wouter";
import Checkout from "@/pages/Checkout";
import { fetchAndCacheSellerWhatsApp, resolveCheckoutSellerCode } from "@/lib/utils";

export default function SellerCheckoutPage() {
  const [, params] = useRoute("/:seller/checkout");
  const searchString = useSearch();

  const seller = params?.seller?.toLowerCase() ?? "";

  useEffect(() => {
    if (!seller) return;
    let cancelled = false;
    void (async () => {
      const confirmed = await resolveCheckoutSellerCode(seller);
      if (cancelled || !confirmed) return;
      void fetchAndCacheSellerWhatsApp(confirmed);
    })();
    return () => {
      cancelled = true;
    };
  }, [seller]);

  // --- Queue pending product from ?product= (synchronous, before Checkout mounts) ---
  const pendingQueuedRef = useRef(false);
  if (!pendingQueuedRef.current) {
    pendingQueuedRef.current = true;
    const sp = new URLSearchParams(searchString);
    const productId = sp.get("product");
    if (productId) {
      sessionStorage.setItem("ka_pending_product", productId);
    }
  }

  return <Checkout />;
}
