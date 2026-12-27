import { lazy, Suspense, Component, ReactNode } from "react";
import { Switch, Route, Router as WouterRouter, useLocation } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useEffect } from "react";
import { RefreshCw } from "lucide-react";
import { BrandLoader } from "@/components/pharma/BrandLoader";
import { SitePasswordGate, useStorefrontWidgetsAllowed } from "@/components/SitePasswordGate";
import SocialProofWidget from "@/components/SocialProofWidget";
import { FlashOfferHost } from "@/components/FlashOfferHost";
import PeptideChatWidget from "@/components/PeptideChatWidget";
import { captureReferralFromCurrentUrl } from "@/lib/affiliate";
import { shouldShowMaintenancePage } from "@/lib/maintenance";
import { applyStoreThemeAttribute, useStoreTheme } from "@/lib/store-theme";
import { reportClientError } from "@/lib/client-error-reporting";
import { GROUP_PAGE_PATH, matchGroupPagePath } from "@/lib/group-page";
import Home from "@/pages/Home";
import { MaintenancePage } from "@/pages/MaintenancePage";
import CategoryPage from "@/pages/CategoryPage";
import OffersPage from "@/pages/OffersPage";
import CatalogoPdfPage from "@/pages/CatalogoPdfPage";
import SellerPage from "@/pages/SellerPage";
import FreightLookup from "@/pages/FreightLookup";

// ---------------------------------------------------------------------------
// React Error Boundary — prevents blank white page on uncaught render errors
// ---------------------------------------------------------------------------
class AppErrorBoundary extends Component<
  { children: ReactNode; locationKey?: string },
  { hasError: boolean; locationKey?: string }
> {
  constructor(props: { children: ReactNode; locationKey?: string }) {
    super(props);
    this.state = { hasError: false, locationKey: props.locationKey };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  static getDerivedStateFromProps(
    props: { children: ReactNode; locationKey?: string },
    state: { hasError: boolean; locationKey?: string }
  ) {
    if (state.hasError && props.locationKey !== state.locationKey) {
      return { hasError: false, locationKey: props.locationKey };
    }
    return { locationKey: props.locationKey };
  }
  componentDidCatch(error: Error, info: { componentStack: string }) {
    const message = error?.message ?? "";
    const isChunkLoadError = /ChunkLoadError|Loading chunk [\d]+ failed|Failed to fetch dynamically imported module|Importing a module script failed/i.test(message);

    reportClientError({
      type: "error_boundary",
      message: message || "error_boundary_unknown",
      stack: error?.stack,
      source: "AppErrorBoundary.componentDidCatch",
      componentStack: info?.componentStack,
      metadata: {
        chunkLoadError: isChunkLoadError,
      },
    });

    if (isChunkLoadError) {
      try {
        const reloadFlag = "ka_chunk_reload_once";
        const alreadyReloaded = sessionStorage.getItem(reloadFlag) === "1";
        if (!alreadyReloaded) {
          sessionStorage.setItem(reloadFlag, "1");
          window.location.reload();
          return;
        }
      } catch {
        // Ignore storage access errors and fall back to error UI.
      }
    } else {
      try {
        sessionStorage.removeItem("ka_chunk_reload_once");
      } catch {
        // Ignore storage access errors.
      }
    }

    console.error("[ErrorBoundary] Uncaught error:", error, info.componentStack);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex flex-col items-center justify-center p-6 text-center bg-background">
          <div className="max-w-sm space-y-4">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-red-100 mx-auto">
              <RefreshCw className="w-8 h-8 text-red-600" />
            </div>
            <h2 className="text-xl font-bold text-foreground">Algo deu errado</h2>
            <p className="text-muted-foreground text-sm">
              Ocorreu um erro inesperado. Por favor, recarregue a página e tente novamente.
            </p>
            <button
              onClick={() => window.location.reload()}
              className="w-full px-4 py-3 bg-primary text-primary-foreground rounded-xl font-semibold text-sm"
            >
              Recarregar página
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const Admin               = lazy(() => import("@/pages/Admin"));
const Checkout            = lazy(() => import("@/pages/Checkout"));
const MotoboyPortal       = lazy(() => import("@/pages/MotoboyPortal"));
const PixPayment          = lazy(() => import("@/pages/PixPayment"));
const Success             = lazy(() => import("@/pages/Success"));
const AdminLogin          = lazy(() => import("@/pages/AdminLogin"));
const CustomerLogin       = lazy(() => import("@/pages/CustomerLogin"));
const RedefinirSenha      = lazy(() => import("@/pages/RedefinirSenha"));
const CorrigirEntrega     = lazy(() => import("@/pages/CorrigirEntrega"));
const CustomerOrders      = lazy(() => import("@/pages/CustomerOrders"));
const PaymentLink         = lazy(() => import("@/pages/PaymentLink"));
const ProductDetail       = lazy(() => import("@/pages/ProductDetail"));
const SellerCheckoutPage  = lazy(() => import("@/pages/SellerCheckoutPage"));
const KYCPolicy           = lazy(() => import("@/pages/KYCPolicy"));
const KYCSubmit           = lazy(() => import("@/pages/KYCSubmit"));
const Support             = lazy(() => import("@/pages/Support"));
const RaffleList          = lazy(() => import("@/pages/RaffleList"));
const RaffleDetail        = lazy(() => import("@/pages/RaffleDetail"));
const RafflePix           = lazy(() => import("@/pages/RafflePix"));
const RaffleConsulta      = lazy(() => import("@/pages/RaffleConsulta"));
const NotFound            = lazy(() => import("@/pages/not-found"));
const WhatsAppGroup2      = lazy(() => import("@/pages/WhatsAppGroup2"));
const GrupoWhatsApp       = lazy(() => import("@/pages/GrupoWhatsApp"));
const DoseCalculatorPage  = lazy(() => import("@/pages/DoseCalculatorPage"));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error: any) => {
        // Don't retry on 4xx errors, only on network errors and 5xx
        if (error?.status >= 400 && error?.status < 500) return false;
        return failureCount < 3;
      },
      refetchOnWindowFocus: false,
      staleTime: 60 * 1000, // 1 minute - keep data fresh but reduce requests
      gcTime: 5 * 60 * 1000, // 5 minutes - keep cached data longer
    },
  },
});

function PageLoader() {
  return (
    <div className="flex items-center justify-center min-h-screen">
      <BrandLoader size="lg" />
    </div>
  );
}

function ReferralShortLink() {
  const [, setLocation] = useLocation();

  useEffect(() => {
    captureReferralFromCurrentUrl();
    setLocation("/");
  }, [setLocation]);

  return <PageLoader />;
}

function useSiteProtection() {
  useEffect(() => {
    const preventDefault = (e: Event) => e.preventDefault();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "F12") { e.preventDefault(); return; }
      if (e.ctrlKey && e.shiftKey && ["I", "J", "C", "K"].includes(e.key.toUpperCase())) { e.preventDefault(); return; }
      if (e.ctrlKey && ["U", "S", "P"].includes(e.key.toUpperCase())) { e.preventDefault(); return; }
      if (e.metaKey && e.altKey && ["I", "J"].includes(e.key.toUpperCase())) { e.preventDefault(); return; }
    };

    document.addEventListener("contextmenu", preventDefault);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("contextmenu", preventDefault);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);
}

function Router() {
  useSiteProtection();
  return (
    <Suspense fallback={<PageLoader />}>
      <Switch>
        <Route path="/"                 component={Home} />
        <Route path="/ofertas"          component={OffersPage} />
        <Route path="/catalogo"         component={CatalogoPdfPage} />
        <Route path="/categoria/:categoryName" component={CategoryPage} />
        <Route path="/checkout"         component={Checkout} />
        <Route path="/frete"            component={FreightLookup} />
        <Route path="/calculadora"      component={DoseCalculatorPage} />
        <Route path="/pix/:id"          component={PixPayment} />
        <Route path="/success"          component={Success} />
        <Route path="/admin/login"      component={AdminLogin} />
        <Route path="/admin/fornecedores" component={Admin} />
        <Route path="/admin/:group/:item" component={Admin} />
        <Route path="/admin/:group"     component={Admin} />
        <Route path="/admin"            component={Admin} />
        <Route path="/motoboy"          component={MotoboyPortal} />
        <Route path="/login"            component={CustomerLogin} />
        <Route path="/redefinir-senha"  component={RedefinirSenha} />
        <Route path="/corrigir-entrega" component={CorrigirEntrega} />
        <Route path="/minha-conta/pedidos" component={CustomerOrders} />
        <Route path="/r/:code"          component={ReferralShortLink} />
        <Route path="/pagamento"        component={PaymentLink} />
        <Route path="/payment-link"     component={PaymentLink} />
        <Route path="/kyc"              component={KYCPolicy} />
        <Route path="/kyc/:orderId"     component={KYCSubmit} />
        <Route path="/suporte"          component={Support} />
        <Route path="/rifas/consulta"   component={RaffleConsulta} />
        <Route path="/rifas/pix/:id"    component={RafflePix} />
        <Route path="/rifas/:id"        component={RaffleDetail} />
        <Route path="/rifas"            component={RaffleList} />
          <Route path="/grupo2"           component={WhatsAppGroup2} />
        <Route path="/:seller/produto/:id" component={ProductDetail} />
        <Route path="/produto/:id"      component={ProductDetail} />
        <Route path="/:seller/checkout" component={SellerCheckoutPage} />
        <Route path="/:seller/ofertas"  component={OffersPage} />
        <Route path="/:seller/categoria/:categoryName" component={CategoryPage} />
        <Route path="/:seller"          component={SellerPage} />
        <Route component={NotFound} />
      </Switch>
    </Suspense>
  );
}

function StorefrontWidgets() {
  const allowed = useStorefrontWidgetsAllowed();
  const [location] = useLocation();
  if (!allowed) return null;
  const showPeptideChat = location === "/login" || location.startsWith("/minha-conta");
  return (
    <>
      {!location.startsWith("/admin") && !location.startsWith("/motoboy") && <SocialProofWidget />}
      <FlashOfferHost />
      {showPeptideChat && <PeptideChatWidget />}
    </>
  );
}

function AppInner() {
  const [location] = useLocation();
  const storeTheme = useStoreTheme();

  useEffect(() => {
    captureReferralFromCurrentUrl();
  }, [location]);

  useEffect(() => {
    applyStoreThemeAttribute(storeTheme);
  }, [storeTheme]);

  return (
    <AppErrorBoundary locationKey={location}>
      <SitePasswordGate>
        <Router />
        <StorefrontWidgets />
      </SitePasswordGate>
    </AppErrorBoundary>
  );
}

function GroupPageRoute({ typo }: { typo: boolean }) {
  const [, setLocation] = useLocation();
  useEffect(() => {
    if (typo) setLocation(GROUP_PAGE_PATH, { replace: true });
  }, [typo, setLocation]);
  return (
    <Suspense fallback={<PageLoader />}>
      <GrupoWhatsApp />
    </Suspense>
  );
}

function AppOrMaintenance() {
  const [location] = useLocation();
  // compras-yu.com/grupos: só a página do grupo do WhatsApp, sem senha do site, manutenção ou avisos da loja.
  const groupPage = matchGroupPagePath(location);
  if (groupPage) {
    return <GroupPageRoute typo={groupPage === "typo"} />;
  }
  if (shouldShowMaintenancePage(location)) {
    return <MaintenancePage />;
  }
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AppInner />
        <Toaster position="top-center" richColors theme="light" />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

function App() {
  return (
    <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
      <AppOrMaintenance />
    </WouterRouter>
  );
}

export default App;
