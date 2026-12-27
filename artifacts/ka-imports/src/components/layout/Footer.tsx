import { Link } from "wouter";
import { MessageCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getActiveSellerCode, getActiveWhatsApp, sellerHomePath, whatsAppSendUrl } from "@/lib/utils";
import { PHARMA_COMPACT_THEME, useStoreTheme } from "@/lib/store-theme";
import { TrustMarksFooterStrip } from "@/components/pharma/TrustMarks";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

const RESERVED_FIRST_SEGMENTS = new Set([
  "",
  "admin",
  "login",
  "checkout",
  "pix",
  "success",
  "r",
  "pagamento",
  "payment-link",
  "kyc",
  "rifas",
  "produto",
  "frete",
  "catalogo",
  "calculadora",
  "ofertas",
  "categoria",
]);

function getSellerSlugFromPathname(pathname: string): string | null {
  const seg = pathname.replace(/^\/+/, "").split("/")[0]?.toLowerCase() ?? "";
  if (!seg || RESERVED_FIRST_SEGMENTS.has(seg)) return null;
  return seg;
}

async function resolveSupportWhatsApp(): Promise<string> {
  const slug = getSellerSlugFromPathname(window.location.pathname);
  if (!slug) return getActiveWhatsApp();

  try {
    const res = await fetch(`${BASE}/api/sellers/${encodeURIComponent(slug)}`);
    if (res.ok) {
      const data = (await res.json()) as { whatsapp?: string };
      const whatsapp = (data?.whatsapp ?? "").replace(/\D/g, "");
      if (whatsapp) {
        try { sessionStorage.setItem("sellerWhatsapp", whatsapp); } catch {}
        try { sessionStorage.setItem("sellerWhatsappSlug", slug); } catch {}
        return whatsapp;
      }
    }
  } catch {
    // ignore and fallback below
  }

  return getActiveWhatsApp();
}

async function openWhatsApp(text: string) {
  const number = await resolveSupportWhatsApp();
  const url = whatsAppSendUrl(number, text);
  window.open(url, "_blank", "noopener,noreferrer");
}

export function Footer() {
  const pharma = useStoreTheme() === PHARMA_COMPACT_THEME;
  return (
    <footer className="bg-white border-t border-border mt-auto">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
          <div>
            <div className="flex items-center gap-2 mb-4">
              <span className={`font-bold text-xl ${pharma ? "text-[var(--pharma-green-ink)]" : "text-primary"}`}>Yury</span>
            </div>
            <p className="text-muted-foreground text-sm">
              A sua loja de importados com os melhores preços e garantia de qualidade.
            </p>
          </div>

          <div>
            <h3 className="font-bold text-foreground mb-4">Links Úteis</h3>
            <ul className="space-y-2 text-sm text-muted-foreground">
              <li><a href={sellerHomePath(getActiveSellerCode())} className="hover:text-primary transition-colors">Produtos</a></li>
              <li><Link href="/catalogo" className="hover:text-primary transition-colors">Catálogo em PDF</Link></li>
              <li><Link href="/calculadora" className="hover:text-primary transition-colors">Calculadora de dose</Link></li>
              <li>
                <button
                  type="button"
                  onClick={() => openWhatsApp("Olá, gostaria de suporte.")}
                  className="hover:text-primary transition-colors"
                >
                  Suporte
                </button>
              </li>
            </ul>
          </div>

          <div>
            <h3 className="font-bold text-foreground mb-4">Atendimento</h3>
            <p className="text-muted-foreground text-sm mb-4">
              Precisa de ajuda? Fale com nosso suporte diretamente pelo WhatsApp.
            </p>
            <Button
              type="button"
              variant="outline"
              className="w-full border-green-500 text-green-600 hover:bg-green-50 hover:border-green-600"
              onClick={() => openWhatsApp("Olá, gostaria de tirar uma dúvida.")}
            >
              <MessageCircle className="w-5 h-5 mr-2" />
              Suporte via WhatsApp
            </Button>
          </div>
        </div>

        <div className="mt-12 pt-6 border-t border-border text-center text-sm text-muted-foreground">
          <TrustMarksFooterStrip className="mb-4" />
          <p>© {new Date().getFullYear()} Yury - Todos os direitos reservados</p>
        </div>
      </div>
    </footer>
  );
}
