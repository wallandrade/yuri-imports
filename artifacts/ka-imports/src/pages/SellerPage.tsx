/**
 * SellerPage — catches /:seller routes (e.g. /beatriz, /kaique).
 *
 * Confirma o vendedor na API antes de gravar. Link inválido não apaga
 * quem já estava salvo. O WhatsApp entra depois dessa confirmação.
 */
import { useEffect, useState } from "react";
import { useRoute, useLocation, useSearch } from "wouter";
import Home from "@/pages/Home";
import { fetchAndCacheSellerWhatsApp, resolveCheckoutSellerCode } from "@/lib/utils";

export default function SellerPage() {
  const [, params] = useRoute("/:seller");
  const [, setLocation] = useLocation();
  const searchString = useSearch();
  const [, setSellerEpoch] = useState(0);

  const seller = params?.seller?.toLowerCase() ?? "";

  useEffect(() => {
    if (!seller) return;
    let cancelled = false;
    void (async () => {
      const confirmed = await resolveCheckoutSellerCode(seller);
      if (cancelled) return;
      setSellerEpoch((value) => value + 1);
      if (confirmed) void fetchAndCacheSellerWhatsApp(confirmed);
    })();
    return () => {
      cancelled = true;
    };
  }, [seller]);

  // --- Handle ?product= deep-link — navigate to product detail page ---
  useEffect(() => {
    if (!seller) return;
    const sp = new URLSearchParams(searchString);
    const productId = sp.get("product");
    if (productId) {
      setLocation(`/${seller}/produto/${productId}`);
    }
  }, [seller, searchString, setLocation]);

  // Render the full store in-place — URL stays as /{seller}
  return <Home />;
}
