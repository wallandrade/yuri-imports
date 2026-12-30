import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { useLocation } from "wouter";
import { useForm, type FieldErrors } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  ShieldCheck, Truck, CreditCard, QrCode, ArrowLeft,
  MessageCircle, AlertTriangle, MapPin, Loader2, Tag, X, CheckCircle2, Zap, Minus, Plus, ExternalLink, Camera, IdCard, FileText, Clock, Calendar
} from "lucide-react";
import { BrandLoader } from "@/components/pharma/BrandLoader";
import { TrustMarks } from "@/components/pharma/TrustMarks";
import { motion, AnimatePresence } from "framer-motion";
import { toast } from "sonner";

import { CheckoutLayout } from "@/components/layout/CheckoutLayout";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useLiveTracking } from "@/hooks/useLiveTracking";
import { CHECKOUT_INVALID_TOAST, firstInvalidCheckoutField, isBulkCheckoutPhoneChange, nationalCheckoutPhoneDigits } from "@/lib/checkout-invalid";
import { cartLineId } from "@/lib/product-variants";
import { checkoutWhatsappExtraLines } from "@/lib/checkout-whatsapp-extra";
import { isProductUnavailable, useCart, type ServerUnitPrice } from "@/store/use-cart";
import { fetchCheckoutCatalog } from "@/lib/catalog-grant";

type CheckoutCatalogProduct = {
  id: string;
  name: string;
  description?: string | null;
  price: number;
  promoPrice?: number | null;
  promoEndsAt?: string | null;
  image?: string | null;
  unit?: string;
  category?: string;
  isActive?: boolean;
  isSoldOut?: boolean;
  stock?: number | null;
  bulkDiscountEnabled?: boolean;
  bulkDiscountTiers?: unknown;
};
import { getStoredReferralCode } from "@/lib/affiliate";
import { getCheckoutSecurityHeaders } from "@/lib/checkout-security";
import { getCustomerAuthHeaders, getCustomerToken } from "@/lib/customer-auth";
import { getFlashVisitorId } from "@/lib/flash-offer";
import { assignedSellerMatchesLink, formatCurrency, getActiveSellerCode, getActiveWhatsApp, getSellerSlugFromCheckoutPath, resolveCheckoutSellerCode, setSellerContext, whatsAppSendUrl } from "@/lib/utils";
import {
  CHECKOUT_INSURANCE_SETTING_KEYS,
  catalogProductId,
  computeCartInsuranceAmount,
  computeInsuranceAmount,
  insurancePlanCustomerLabel,
  parseInsuranceEnabled,
  parseInsurancePercent,
  parseInsuranceKeepPercent,
  parseInsuranceProductIds,
  parseOptionalInsurancePercent,
  parseInsuranceLabel,
  parseInsuranceDescription,
  DEFAULT_CHECKOUT_INSURANCE,
  type InsurancePlan,
} from "@/lib/checkout-insurance";
import { CheckoutInsuranceOffer } from "@/components/CheckoutInsuranceOffer";
import { coverageToShippingOption, fetchMotoboyCoverage, type MotoboyCoverageResult } from "@/lib/motoboy-coverage";
import { listMotoboyDeliveryDays } from "@/lib/motoboy-delivery-days";
import { MOTOBOY_PIX_DELIVERY_ONLY_KEY, dueOnDeliveryAmount, parseMotoboyPixDeliveryOnly, splitMotoboyPixPayment } from "@/lib/motoboy-pix-split";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const LANDER_GOLD_MIN_QTY = 5;

function isLanderGoldCategory(value: string): boolean {
  const normalized = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
  return normalized.includes("lander gold") || normalized.includes("landerlan gold");
}

interface ShippingOption {
  id: string; name: string; description: string | null; price: number;
  sortOrder: number; isActive: boolean;
}

function applyMotoboyCoverageResult(
  coverage: MotoboyCoverageResult,
  neighborhoodFallback: string,
  setMotoboyNeighborhoodId: (id: string | null) => void,
  setMotoboyShippingOption: (opt: ShippingOption | null) => void,
): "motoboy" | "consult" | "none" {
  if (coverage.consult) {
    setMotoboyNeighborhoodId(null);
    setMotoboyShippingOption(null);
    return "consult";
  }
  if (coverage.match) {
    setMotoboyNeighborhoodId(coverage.match.id);
    setMotoboyShippingOption(coverageToShippingOption(coverage.match, neighborhoodFallback));
    return "motoboy";
  }
  setMotoboyNeighborhoodId(null);
  setMotoboyShippingOption(null);
  return "none";
}

function genId() {
  return Math.random().toString(36).slice(2, 12);
}

function rememberAssignedSeller(sellerCode?: string | null, sellerWhatsapp?: string | null): void {
  const slug = String(sellerCode || "").trim().toLowerCase();
  const active = getActiveSellerCode();
  // Rodízio devolve um vendedor, mas isso não vira link. Só renova quem já veio de /{slug}.
  if (assignedSellerMatchesLink(active, slug)) setSellerContext(slug);
  const digits = String(sellerWhatsapp || "").replace(/\D/g, "");
  if (!slug || !digits) return;
  if (active && !assignedSellerMatchesLink(active, slug)) return;
  try {
    sessionStorage.setItem("sellerWhatsapp", digits);
    sessionStorage.setItem("sellerWhatsappSlug", slug);
  } catch {
    // ignore
  }
}

function formatCPF(value: string) {
  const d = value.replace(/\D/g, "").slice(0, 11);
  if (d.length <= 3) return d;
  if (d.length <= 6) return `${d.slice(0, 3)}.${d.slice(3)}`;
  if (d.length <= 9) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6)}`;
  return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
}

function formatPhone(value: string, fromAutofill = false) {
  const d = nationalCheckoutPhoneDigits(value, fromAutofill);
  if (d.length <= 2) return d.length ? `(${d}` : "";
  if (d.length <= 6) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
  if (d.length <= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
}

function pluralizeUnit(unit: string, qty: number): string {
  if (qty <= 1) return unit;
  const map: Record<string, string> = {
    unidade: "unidades", caixa: "caixas", frasco: "frascos",
    ampola: "ampolas", caneta: "canetas", par: "pares", kit: "kits",
  };
  return map[unit] ?? unit + "s";
}

function normalizeSelectedVariants(raw: unknown): Array<{ groupName: string; option: string }> {
  if (!Array.isArray(raw)) return [];

  return raw
    .map((item) => {
      const value = item as Record<string, unknown>;
      const groupName = String(value.groupName ?? "").trim();
      const option = String(value.option ?? "").trim();
      if (!groupName || !option) return null;
      return { groupName, option };
    })
    .filter((item): item is { groupName: string; option: string } => Boolean(item));
}

function resolveVariantLabel(item: Record<string, unknown>): string {
  const explicit = String(item.variantLabel ?? "").trim();
  if (explicit) return explicit;
  const selected = normalizeSelectedVariants(item.selectedVariants);
  return selected.map((variant) => `${variant.groupName}: ${variant.option}`).join(" / ");
}

type CheckoutCartLine = {
  id: string;
  name: string;
  quantity: number;
  price: number;
  regularPrice?: number;
  isBump?: boolean;
  bumpProductId?: string;
  bumpOfferId?: string;
  bumpForProductId?: string;
  bumpTierQty?: number;
  lineKey?: string;
  flashOffer?: boolean;
  flashReservationId?: string;
  flashUnitPrice?: number;
  selectedVariants?: unknown;
  variantLabel?: string;
};

function checkoutProductLines(items: CheckoutCartLine[], mode: "charged" | "card") {
  return items.map((item) => {
    const isFlash = item.flashOffer === true && Boolean(item.flashReservationId);
    const reserved = Number(item.flashUnitPrice ?? item.price);
    const charged = isFlash && Number.isFinite(reserved) && reserved > 0 ? reserved : item.price;
    const isBump = item.isBump === true;
    return {
      id: item.bumpProductId ?? item.id,
      name: item.name,
      quantity: item.quantity,
      price: mode === "card" ? (item.regularPrice ?? item.price) : charged,
      isBump,
      bumpOfferId: isBump ? item.bumpOfferId : undefined,
      bumpAnchorProductId: isBump ? item.bumpForProductId : undefined,
      bumpTierQty: isBump ? item.bumpTierQty : undefined,
      lineKey: isBump ? (item.lineKey || item.id) : undefined,
      flashOffer: mode === "charged" && isFlash ? true as const : undefined,
      selectedVariants: normalizeSelectedVariants(item.selectedVariants),
      variantLabel: resolveVariantLabel(item as unknown as Record<string, unknown>) || undefined,
    };
  });
}

function formatCEP(value: string) {
  const d = value.replace(/\D/g, "").slice(0, 8);
  if (d.length <= 5) return d;
  return `${d.slice(0, 5)}-${d.slice(5)}`;
}

const checkoutSchema = z.object({
  name: z.string().min(3, "Nome completo é obrigatório"),
  email: z.string().email("E-mail inválido"),
  phone: z.string().min(14, "Telefone inválido (com DDD)"),
  document: z.string().min(14, "CPF inválido (ex: 000.000.000-00)"),
  cep: z.string().min(9, "CEP inválido"),
  street: z.string().min(3, "Rua é obrigatória"),
  number: z.string().min(1, "Número é obrigatório"),
  complement: z.string().optional(),
  neighborhood: z.string().min(2, "Bairro é obrigatório"),
  city: z.string().min(2, "Cidade é obrigatória"),
  state: z.string().min(2, "Estado é obrigatório"),
});

type CheckoutFormData = z.infer<typeof checkoutSchema>;

function readServerUnitPrices(value: unknown): ServerUnitPrice[] {
  if (!value || typeof value !== "object") return [];
  const items = (value as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  return items.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const id = String((row as { id?: unknown }).id || "").trim();
    const sentPrice = Number((row as { sentPrice?: unknown }).sentPrice);
    const currentPrice = Number((row as { currentPrice?: unknown }).currentPrice);
    if (!id || !Number.isFinite(sentPrice) || !Number.isFinite(currentPrice)) return [];
    const quantityRaw = (row as { quantity?: unknown }).quantity;
    const quantity = Number(quantityRaw);
    const lineKeyRaw = (row as { lineKey?: unknown }).lineKey;
    const lineKey = typeof lineKeyRaw === "string" && lineKeyRaw.trim() ? lineKeyRaw.trim() : undefined;
    return [{
      id,
      sentPrice,
      currentPrice,
      quantity: Number.isInteger(quantity) && quantity > 0 ? quantity : undefined,
      lineKey,
      bumpLine: (row as { bumpLine?: unknown }).bumpLine === true,
    }];
  });
}

export default function Checkout() {
  const [location, setLocation] = useLocation();
  const { items, getSubtotal, getCardSubtotal, clearCart, addItem, addBumpItem, removeItem, updateQuantity, setIsOpen, resyncFromCatalog, alignCatalogPrices } = useCart();

  // Garante que o carrinho lateral não abre no checkout
  useEffect(() => { setIsOpen(false); }, [setIsOpen]);

  useLiveTracking("checkout");

  const [pendingCheck, setPendingCheck] = useState(() => !!sessionStorage.getItem("ka_pending_product"));
  // "standard" | "fast"
  const [checkoutMode, setCheckoutMode] = useState<"standard" | "fast">("standard");
  // Fast mode state: "initial" | "checking" | "motoboy" | "nomotoboy"
  const [fastModeStep, setFastModeStep] = useState<"initial" | "checking" | "motoboy" | "nomotoboy">("initial");
  const [fastName, setFastName] = useState("");
  const [fastCep, setFastCep] = useState("");
  const [baseShippingOptions, setBaseShippingOptions] = useState<ShippingOption[]>([]);
  const [motoboyShippingOption, setMotoboyShippingOption] = useState<ShippingOption | null>(null);
  const [motoboyNeighborhoodId, setMotoboyNeighborhoodId] = useState<string | null>(null);
  const [motoboyConsultHint, setMotoboyConsultHint] = useState(false);
  // Motoboy scheduling
  const [motoboySlotDate, setMotoboySlotDate] = useState<string>("");
  const [motoboySlotTime, setMotoboySlotTime] = useState<string>("");
  const [motoboySlotLabel, setMotoboySlotLabel] = useState<string>("");
  const [motoboyAvailableSlots, setMotoboyAvailableSlots] = useState<Array<{ start: string; end: string; label: string }>>([]);
  const [motoboySlotLoading, setMotoboySlotLoading] = useState(false);
  const motoboyDeliveryDays = useMemo(() => listMotoboyDeliveryDays(), []);
  const selectMotoboyDeliveryDay = useCallback(async (date: string) => {
    setMotoboySlotDate(date);
    setMotoboySlotTime("");
    setMotoboySlotLabel("");
    setMotoboyAvailableSlots([]);
    if (!date || !motoboyNeighborhoodId) return;
    setMotoboySlotLoading(true);
    try {
      const res = await fetch(`${BASE}/api/motoboy-slots/available?date=${date}&neighborhood_id=${motoboyNeighborhoodId}`);
      const data = await res.json() as { slots?: Array<{ start?: string; end?: string; label?: string } | string> };
      const slots = (data.slots ?? []).flatMap((slot) => {
        if (typeof slot === "string") {
          return slot ? [{ start: slot, end: slot, label: slot }] : [];
        }
        const start = String(slot.start || "").trim();
        if (!start) return [];
        const end = String(slot.end || "").trim();
        const clock = (value: string) => value.replaceAll("24:00", "00:00");
        const startClock = clock(start);
        const endClock = clock(end);
        const label = clock(String(slot.label || "").trim()) || (endClock ? `Entrega das ${startClock} às ${endClock}` : startClock);
        return [{ start, end, label }];
      });
      setMotoboyAvailableSlots(slots);
    } catch {
      setMotoboyAvailableSlots([]);
    } finally {
      setMotoboySlotLoading(false);
    }
  }, [motoboyNeighborhoodId]);
  const [shippingLoading, setShippingLoading] = useState(true);
  const [queuePreview, setQueuePreview] = useState<{ availableSlots: number; deadlineHours: number } | null>(null);
  const [carrierEstimate, setCarrierEstimate] = useState<{ carrier: string; deliveryTimeDays: number } | null>(null);
  const [selectedShippingId, setSelectedShippingId] = useState<string | null>(null);
  const [insurancePlan, setInsurancePlan] = useState<InsurancePlan>("none");
  const [insuranceEnabled, setInsuranceEnabled] = useState(true);
  const [insuranceFullEnabled, setInsuranceFullEnabled] = useState(true);
  const [insuranceReducedEnabled, setInsuranceReducedEnabled] = useState(true);
  const [insurancePercent, setInsurancePercent] = useState(10);
  const [insuranceReducedPercent, setInsuranceReducedPercent] = useState(10);
  const [insuranceKeepPercent, setInsuranceKeepPercent] = useState(10);
  const [insuranceCashbackEnabled, setInsuranceCashbackEnabled] = useState(true);
  const [insuranceProductPercent, setInsuranceProductPercent] = useState<number | null>(null);
  const [insuranceProductIds, setInsuranceProductIds] = useState<string[]>([]);
  const [insuranceFullLabel, setInsuranceFullLabel] = useState("");
  const [insuranceFullDescription, setInsuranceFullDescription] = useState("");
  const [insuranceReducedLabel, setInsuranceReducedLabel] = useState("");
  const [insuranceReducedDescription, setInsuranceReducedDescription] = useState("");
  const [showCardModal, setShowCardModal] = useState(false);
  const [whatsappModalData, setWhatsappModalData] = useState<{ url: string; orderId: string; orderRef: string } | null>(null);
  const [isOpeningWhatsApp, setIsOpeningWhatsApp] = useState(false);
  const [cardModalStep, setCardModalStep] = useState<"card_pricing" | "kyc_notice" | "installments" | "kyc_link">("card_pricing");
  const [installments, setInstallments] = useState(1);
  const [kycOrderId, setKycOrderId] = useState("");
  const [kycOrderRef, setKycOrderRef] = useState("");
  const [kycWhatsAppUrl, setKycWhatsAppUrl] = useState("");
  const [kycVerified, setKycVerified] = useState(false);
  const [cpfDisplay, setCpfDisplay] = useState("");
  const [phoneDisplay, setPhoneDisplay] = useState("");
  const [cepDisplay, setCepDisplay] = useState("");
  const [cepLoading, setCepLoading] = useState(false);
  const [couponInput, setCouponInput] = useState("");
  const [couponLoading, setCouponLoading] = useState(false);
  const [appliedCoupon, setAppliedCoupon] = useState<{
    code: string; discountType: string; discountValue: number;
    eligibleProductIds: string[];
  } | null>(null);
  const [affiliateCreditAvailable, setAffiliateCreditAvailable] = useState(0);
  const [affiliateCreditLoading, setAffiliateCreditLoading] = useState(false);
  const [useAffiliateCredit, setUseAffiliateCredit] = useState(false);
  const [storeCreditAvailable, setStoreCreditAvailable] = useState(0);
  const [storeCreditLoading, setStoreCreditLoading] = useState(false);
  const [useStoreCredit, setUseStoreCredit] = useState(false);
  const [paymentMethods, setPaymentMethods] = useState({ pix: true, card: true, whatsapp: false });
  const [checkoutWhatsappNumber, setCheckoutWhatsappNumber] = useState("5535999768759");
  const [freeShippingMinStandard, setFreeShippingMinStandard] = useState<number | null>(null);
  const [freeShippingMinMotoboy, setFreeShippingMinMotoboy] = useState<number | null>(null);
  const [motoboyPixDeliveryOnly, setMotoboyPixDeliveryOnly] = useState(false);
  const [motoboyEligibleProductIds, setMotoboyEligibleProductIds] = useState<string[]>([]);
  const cartMotoboyEligibleRef = useRef(true);
  const [productCategoryById, setProductCategoryById] = useState<Map<string, string>>(new Map());
  const [productCatalogById, setProductCatalogById] = useState<Map<string, CheckoutCatalogProduct>>(new Map());

  useEffect(() => {
    if (items.length === 0) {
      setProductCategoryById(new Map());
      setProductCatalogById(new Map());
      return;
    }

    let cancelled = false;
    const ids = [...new Set(items.flatMap((item) => {
      const row = item as { id: string; isBump?: boolean; bumpProductId?: string };
      if (row.isBump) return row.bumpProductId ? [row.bumpProductId] : [];
      return [row.id];
    }))];
    void fetchCheckoutCatalog(`/api/products?ids=${encodeURIComponent(ids.join(","))}`, ids)
      .then((res) => {
        if (!res.ok) throw new Error("PRODUCTS_FETCH_FAILED");
        return res.json() as Promise<{ products?: CheckoutCatalogProduct[] }>;
      })
      .then((data) => {
        if (cancelled) return;
        const nextMap = new Map<string, string>();
        for (const product of data.products ?? []) {
          nextMap.set(product.id, String(product.category ?? ""));
        }
        setProductCategoryById(nextMap);
        setProductCatalogById((prev) => {
          const next = new Map(prev);
          for (const product of data.products ?? []) next.set(product.id, product);
          return next;
        });
        alignCatalogPrices((data.products ?? []) as Parameters<typeof alignCatalogPrices>[0]);
      })
      .catch(() => {
        if (!cancelled) {
          setProductCategoryById(new Map());
          setProductCatalogById(new Map());
        }
      });

    return () => {
      cancelled = true;
    };
  }, [items, alignCatalogPrices]);

  const validateCartAvailability = useCallback(async () => {
    const nonBumpItems = items.filter((item) => !(item as { isBump?: boolean }).isBump);
    if (nonBumpItems.length === 0) return true;

    try {
      const res = await fetchCheckoutCatalog(`/api/products?ids=${encodeURIComponent(nonBumpItems.map((item) => item.id).join(","))}`, nonBumpItems.map((item) => item.id));
      if (!res.ok) {
        toast.error("Não foi possível conferir o estoque agora. Tente de novo.");
        return false;
      }
      const data = await res.json() as { products?: Array<{
        id: string;
        name: string;
        price: number;
        promoPrice?: number | null;
        promoEndsAt?: string | null;
        image?: string | null;
        unit?: string;
        category?: string;
        description?: string;
        isActive?: boolean;
        isSoldOut?: boolean;
        stock?: number;
      }> };

      const byId = new Map((data.products ?? []).map((product) => [product.id, product]));
      const unavailable = nonBumpItems.filter((item) => {
        const product = byId.get(item.id);
        return !product || isProductUnavailable(product as Parameters<typeof isProductUnavailable>[0]);
      });

      if (unavailable.length === 0) return true;

      unavailable.forEach((item) => removeItem(item.id));
      const names = unavailable.map((item) => item.name).slice(0, 3).join(", ");
      toast.error(`Removemos itens indisponiveis do carrinho: ${names}.`);
      return false;
    } catch {
      toast.error("Não foi possível conferir o estoque agora. Tente de novo.");
      return false;
    }
  }, [items, removeItem]);

  const syncCartWithLatestProducts = useCallback(async (serverPrices?: ServerUnitPrice[]) => {
    try {
      const res = await fetchCheckoutCatalog(`/api/products?ids=${encodeURIComponent(useCart.getState().items.map((item) => item.id).join(","))}`, useCart.getState().items.map((item) => item.id));
      if (!res.ok) {
        if (!serverPrices?.length) return false;
        resyncFromCatalog(null, serverPrices);
        setAppliedCoupon(null);
        return true;
      }

      const data = await res.json() as { products?: Parameters<typeof resyncFromCatalog>[0] };
      resyncFromCatalog(data.products ?? [], serverPrices ?? []);
      setAppliedCoupon(null);
      return true;
    } catch {
      if (!serverPrices?.length) return false;
      resyncFromCatalog(null, serverPrices);
      setAppliedCoupon(null);
      return true;
    }
  }, [resyncFromCatalog]);

  const checkoutItemsAtCatalogPrice = useCallback(async () => {
    try {
      const res = await fetchCheckoutCatalog(`/api/products?ids=${encodeURIComponent(useCart.getState().items.map((item) => item.id).join(","))}`, useCart.getState().items.map((item) => item.id));
      if (res.ok) {
        const data = await res.json() as { products?: Parameters<typeof alignCatalogPrices>[0] };
        alignCatalogPrices(data.products ?? []);
      }
    } catch {
      // segue com o preço já mostrado
    }
    return useCart.getState().items;
  }, [alignCatalogPrices]);

  // Order bumps for checkout
  interface CheckoutBump {
    id: string; productId: string; offerProductId?: string | null; title: string; cardTitle?: string | null; description?: string | null;
    image?: string | null; discountType: string; discountValue?: number | null;
    buyQuantity?: number | null; getQuantity?: number | null;
    tiers?: Array<{ qty: number; price: number; image?: string }> | null;
    unit?: string | null;
    discountTagType?: string | null;
  }
  const [checkoutBumps, setCheckoutBumps] = useState<CheckoutBump[]>([]);
  useEffect(() => {
    if (items.length === 0) { setCheckoutBumps([]); return; }
    let cancelled = false;
    const productIds = new Set(
      items
        .filter((i) => !(i as { isBump?: boolean }).isBump)
        .map((i) => i.id)
    );
    const bumpIds = [...productIds].join(",");
    void fetchCheckoutCatalog(`/api/order-bumps?productIds=${encodeURIComponent(bumpIds)}`, [...productIds])
      .then((r) => r.ok ? r.json() : { bumps: [] })
      .then(async (data: { bumps: CheckoutBump[] }) => {
        const bumps = (data.bumps || []).filter((b) => productIds.has(b.productId));
        const offerIds = [...new Set(bumps.map((bump) => (bump.offerProductId || bump.productId || "").trim()).filter(Boolean))];
        if (offerIds.length > 0) {
          try {
            const res = await fetchCheckoutCatalog(`/api/products?ids=${encodeURIComponent(offerIds.join(","))}`, offerIds);
            if (res.ok) {
              const body = await res.json() as { products?: CheckoutCatalogProduct[] };
              if (!cancelled) {
                setProductCatalogById((prev) => {
                  const next = new Map(prev);
                  for (const product of body.products ?? []) next.set(product.id, product);
                  return next;
                });
              }
            }
          } catch {
            // sem o produto ofertado o card espera; o servidor continua dono do preço
          }
        }
        if (!cancelled) setCheckoutBumps(bumps);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [items.length]);

  const checkoutOffers = useMemo(() => {
    return checkoutBumps
      .map((bump) => {
        const triggerItem = items.find((item) => item.id === bump.productId);
        if (!triggerItem) return null;

        const offerId = (bump.offerProductId || bump.productId || "").trim();
        const offerProduct = productCatalogById.get(offerId);
        if (!offerProduct) return null;

        return { bump, triggerItem, offerProduct };
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
  }, [checkoutBumps, items, productCatalogById]);

  // Auto-apply tier bump when user manually changes cart quantity to match a tier
  const nonBumpSnapshot = useMemo(
    () => items.filter((i) => !(i as { isBump?: boolean }).isBump).map((i) => `${cartLineId(i)}:${i.quantity}`).join(","),
    [items]
  );
  useEffect(() => {
    if (checkoutBumps.length === 0) return;
    for (const bump of checkoutBumps) {
      if (bump.discountType !== "quantity_tiers" || !bump.tiers?.length) continue;
      const cartItem = items.find((i) => i.id === bump.productId);
      if (!cartItem || cartItem.flashOffer) continue;
      const bumpCartId = `bump_${bump.id}`;
      const bumpItem = items.find((i) => i.id === bumpCartId);
      const cartQty = cartItem.quantity;

      const offerId = (bump.offerProductId || bump.productId || "").trim();
      const offerProduct = productCatalogById.get(offerId);
      if (!offerProduct) continue;
      const bumpProduct = { id: offerProduct.id, name: offerProduct.name, price: offerProduct.price, image: bump.image ?? offerProduct.image ?? undefined };

      if (!bumpItem) {
        // Caso 1: nenhum bump aplicado — auto-aplicar se qty > 1
        if (cartQty <= 1) continue;
        const bestTier = [...bump.tiers].sort((a, b) => b.qty - a.qty).find((t) => t.qty <= cartQty);
        if (!bestTier || bestTier.qty <= 1) continue;
        const baseExtra = bestTier.qty - 1;
        updateQuantity(cartLineId(cartItem), 1);
        addBumpItem(bump.id, cartItem.id, bumpProduct, bestTier.price / baseExtra, baseExtra, bestTier.qty);
        toast.success(`Desconto progressivo aplicado! (${bestTier.qty} ${bump.unit || "unidades"})`);
      } else if (cartQty > 1) {
        // Caso 2: bump já aplicado mas item principal qty > 1 (usuário aumentou fora do checkout)
        // Recomputa o tier correto para o total real (main + bump extras)
        const totalQty = cartQty + bumpItem.quantity;
        const bestTier = [...bump.tiers].sort((a, b) => b.qty - a.qty).find((t) => t.qty <= totalQty);
        removeItem(bumpCartId);
        if (bestTier && bestTier.qty > 1) {
          updateQuantity(cartLineId(cartItem), 1);
          const baseExtra = bestTier.qty - 1;
          addBumpItem(bump.id, cartItem.id, bumpProduct, bestTier.price / baseExtra, baseExtra, bestTier.qty);
          toast.success(`Desconto atualizado! (${bestTier.qty} ${bump.unit || "unidades"})`);
        } else {
          // Abaixo do menor tier — mantém a nova qty sem bump
          updateQuantity(cartLineId(cartItem), totalQty);
        }
      }
      // Caso 3: bumpItem existe e cartQty === 1 → tudo correto, nenhuma ação
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonBumpSnapshot, checkoutBumps, productCatalogById]);

  const [isCreatingOrder, setIsCreatingOrder] = useState(false);
  const [isCheckingOut, setIsCheckingOut] = useState(false);
  const [isWhatsAppSubmitting, setIsWhatsAppSubmitting] = useState(false);
  const isLoading = isCreatingOrder || isCheckingOut;

  const createOrderWithSecurity = useCallback(async (payload: Record<string, unknown>) => {
    setIsCreatingOrder(true);
    try {
      const submitOrder = async (forceRefreshToken = false) => {
        const resp = await fetch(`${BASE}/api/orders`, {
          method: "POST",
          headers: await getCheckoutSecurityHeaders(
            getCustomerAuthHeaders() as Record<string, string>,
            forceRefreshToken,
          ),
          body: JSON.stringify({
            ...payload,
            draftId: sessionStorage.getItem("yury_checkout_draft_id") || undefined,
          }),
        });
        const result = await resp.json() as Record<string, unknown>;
        return { resp, result };
      };

      let { resp, result } = await submitOrder(false);
      const invalidToken =
        resp.status === 403 &&
        (result.error === "INVALID_CHECKOUT_TOKEN" || result.message === "Sessão de checkout inválida. Recarregue a página e tente novamente.");

      if (invalidToken) {
        ({ resp, result } = await submitOrder(true));
      }

      if (!resp.ok) {
        const error = new Error(String(result.message || "Erro ao registrar pedido.")) as Error & {
          data?: { error?: string; message?: string; items?: ServerUnitPrice[] };
        };
        error.data = {
          error: typeof result.error === "string" ? result.error : undefined,
          message: typeof result.message === "string" ? result.message : undefined,
          items: readServerUnitPrices(result),
        };
        throw error;
      }

      return result as { id: string; orderNumber?: number | null; sellerCode?: string | null; sellerWhatsapp?: string | null };
    } finally {
      setIsCreatingOrder(false);
    }
  }, []);

  const requireMotoboySlot = () => {
    if (!selectedShippingId?.startsWith("motoboy_")) return true;
    if (!motoboySlotDate) { toast.error("Escolha uma data para a entrega por Motoboy."); return false; }
    if (!motoboySlotTime) { toast.error("Escolha um período para a entrega por Motoboy."); return false; }
    return true;
  };

  // Mensagem "Pix pago" do Motoboy (formato "ENTREGAS DE HOJE"): marca e dia/período escolhidos.
  const motoboyPaidFields = () => {
    const isMotoboy = selectedShippingId?.startsWith("motoboy_") ?? false;
    return {
      isMotoboy,
      motoboySlotDate: isMotoboy && motoboySlotDate ? motoboySlotDate : null,
      motoboySlotLabel: isMotoboy && motoboySlotTime ? motoboySlotLabel || motoboySlotTime : null,
    };
  };

  const bookMotoboySlotForOrder = async (
    orderId: string,
    data: { neighborhood: string; city: string; name: string },
  ): Promise<boolean> => {
    if (!selectedShippingId?.startsWith("motoboy_")) return true;
    if (!motoboySlotDate || !motoboySlotTime || !motoboyNeighborhoodId) {
      toast.error("Escolha data e período da entrega Motoboy.");
      return false;
    }
    try {
      const bookRes = await fetch(`${BASE}/api/motoboy-slots/book`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId,
          neighborhoodId: motoboyNeighborhoodId,
          neighborhoodName: data.neighborhood,
          city: data.city,
          slotDate: motoboySlotDate,
          slotTime: motoboySlotTime,
          clientName: data.name,
        }),
      });
      if (!bookRes.ok) {
        const bookErr = await bookRes.json() as { message?: string };
        toast.error(bookErr.message || "Horário do motoboy não disponível. Escolha outro.");
        return false;
      }
      return true;
    } catch {
      toast.warning("Pedido criado, mas não foi possível registrar o agendamento. Entre em contato.");
      return true;
    }
  };

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const res = await fetch(`${BASE}/api/settings`);
        if (!res.ok) return;
        const data = await res.json() as Record<string, string>;
        const parseEnabled = (value: string | undefined, defaultValue = true) => {
          if (value == null || value === "") return defaultValue;
          const normalized = String(value).trim().toLowerCase();
          return !["0", "false", "off", "no", "disabled"].includes(normalized);
        };
        const parseCurrency = (value?: string) => {
          const parsed = Number(value ?? "");
          if (!Number.isFinite(parsed) || parsed <= 0) return null;
          return parsed;
        };
        if (!cancelled) {
          const storePix = data["checkout_store_enable_pix"] ?? data["checkout_enable_pix"];
          const storeCard = data["checkout_store_enable_card"] ?? data["checkout_enable_card"];
          const storeWhatsapp = data["checkout_store_enable_whatsapp"] ?? data["checkout_enable_whatsapp"];
          const storeWhatsappNumber = String(data["checkout_store_whatsapp_number"] ?? "").replace(/\D/g, "");
          setPaymentMethods({
            pix: parseEnabled(storePix),
            card: parseEnabled(storeCard),
            whatsapp: parseEnabled(storeWhatsapp, false),
          });
          if (storeWhatsappNumber) {
            setCheckoutWhatsappNumber(storeWhatsappNumber);
          }
          setFreeShippingMinStandard(parseCurrency(data["checkout_free_shipping_min_subtotal"]));
          // Motoboy com Pix só da entrega: o motoboy nunca sai grátis (igual à API).
          const pixDeliveryOnly = parseMotoboyPixDeliveryOnly(data[MOTOBOY_PIX_DELIVERY_ONLY_KEY]);
          setFreeShippingMinMotoboy(pixDeliveryOnly ? null : parseCurrency(data["checkout_free_shipping_min_motoboy"]));
          setMotoboyPixDeliveryOnly(pixDeliveryOnly);
          {
            const rawEligible = String(data["motoboy_eligible_product_ids"] ?? "").trim();
            let ids: string[] = [];
            if (rawEligible) {
              try {
                const parsed = JSON.parse(rawEligible) as unknown;
                if (Array.isArray(parsed)) {
                  ids = [...new Set(parsed.map((v) => String(v ?? "").trim()).filter(Boolean))];
                }
              } catch {
                ids = [...new Set(rawEligible.split(",").map((v) => v.trim()).filter(Boolean))];
              }
            }
            setMotoboyEligibleProductIds(ids);
          }
          if (data["checkout_mode"] === "fast") setCheckoutMode("fast");
          setInsuranceEnabled(parseInsuranceEnabled(data[CHECKOUT_INSURANCE_SETTING_KEYS.enabled]));
          setInsuranceFullEnabled(parseInsuranceEnabled(data[CHECKOUT_INSURANCE_SETTING_KEYS.fullEnabled], true));
          setInsuranceReducedEnabled(parseInsuranceEnabled(data[CHECKOUT_INSURANCE_SETTING_KEYS.reducedEnabled], true));
          setInsurancePercent(parseInsurancePercent(data[CHECKOUT_INSURANCE_SETTING_KEYS.percent]));
          setInsuranceReducedPercent(parseInsurancePercent(data[CHECKOUT_INSURANCE_SETTING_KEYS.reducedPercent] ?? "10"));
          setInsuranceKeepPercent(parseInsuranceKeepPercent(data[CHECKOUT_INSURANCE_SETTING_KEYS.keepPercent]));
          setInsuranceCashbackEnabled(parseInsuranceEnabled(data[CHECKOUT_INSURANCE_SETTING_KEYS.cashbackEnabled], true));
          setInsuranceProductPercent(parseOptionalInsurancePercent(data[CHECKOUT_INSURANCE_SETTING_KEYS.productPercent]));
          setInsuranceProductIds(parseInsuranceProductIds(data[CHECKOUT_INSURANCE_SETTING_KEYS.productIds]));
          setInsuranceFullLabel(parseInsuranceLabel(data[CHECKOUT_INSURANCE_SETTING_KEYS.fullLabel]));
          setInsuranceFullDescription(parseInsuranceDescription(data[CHECKOUT_INSURANCE_SETTING_KEYS.fullDescription]));
          setInsuranceReducedLabel(parseInsuranceLabel(
            data[CHECKOUT_INSURANCE_SETTING_KEYS.reducedLabel],
            DEFAULT_CHECKOUT_INSURANCE.reducedLabel,
          ));
          setInsuranceReducedDescription(parseInsuranceDescription(
            data[CHECKOUT_INSURANCE_SETTING_KEYS.reducedDescription],
            DEFAULT_CHECKOUT_INSURANCE.reducedDescription,
          ));
        }
      } catch {
        // Keep defaults enabled on network errors.
      }
    })();

    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!insuranceEnabled) setInsurancePlan("none");
    else if (insurancePlan === "full" && !insuranceFullEnabled) setInsurancePlan("none");
    else if (insurancePlan === "reduced" && !insuranceReducedEnabled) setInsurancePlan("none");
  }, [insuranceEnabled, insuranceFullEnabled, insuranceReducedEnabled, insurancePlan]);

  // Smart quantity increase — respects order bump tiers
  const handleQtyIncrease = useCallback((item: (typeof items)[0]) => {
    const lineId = cartLineId(item);
    if (item.flashOffer) {
      updateQuantity(lineId, item.quantity + 1);
      return;
    }
    const bump = checkoutBumps.find(
      (b) => b.productId === item.id && b.discountType === "quantity_tiers" && b.tiers?.length
    );
    if (!bump) { updateQuantity(lineId, item.quantity + 1); return; }

    const bumpCartId = `bump_${bump.id}`;
    const bumpItem = items.find((i) => i.id === bumpCartId);
    const currentTotal = (bumpItem ? 1 + (bumpItem.quantity ?? 0) : item.quantity);
    const newTotal = currentTotal + 1;

    const bestTier = [...bump.tiers!].sort((a, b) => b.qty - a.qty).find((t) => t.qty <= newTotal);
    if (bumpItem) removeItem(bumpCartId);
    if (bestTier && bestTier.qty > 1) {
      updateQuantity(lineId, 1);
      const baseExtra = bestTier.qty - 1;
      const offerId = (bump.offerProductId || bump.productId || "").trim();
      const offerProduct = productCatalogById.get(offerId);
      if (!offerProduct) {
        updateQuantity(lineId, newTotal);
        return;
      }
      addBumpItem(bump.id, item.id, { id: offerProduct.id, name: offerProduct.name, price: offerProduct.price, image: bump.image ?? offerProduct.image ?? undefined }, bestTier.price / baseExtra, baseExtra, bestTier.qty);
      toast.success(`${bestTier.qty} ${bump.unit || "unidades"} — desconto aplicado!`);
    } else {
      updateQuantity(lineId, newTotal);
    }
  }, [checkoutBumps, items, productCatalogById, updateQuantity, removeItem, addBumpItem]);

  // Smart quantity decrease — respects order bump tiers
  const handleQtyDecrease = useCallback((item: (typeof items)[0]) => {
    const lineId = cartLineId(item);
    if (item.flashOffer) {
      if (item.quantity <= 1) {
        removeItem(lineId);
        return;
      }
      updateQuantity(lineId, item.quantity - 1);
      return;
    }
    const bump = checkoutBumps.find(
      (b) => b.productId === item.id && b.discountType === "quantity_tiers" && b.tiers?.length
    );
    const bumpCartId = bump ? `bump_${bump.id}` : null;
    const bumpItem = bumpCartId ? items.find((i) => i.id === bumpCartId) : null;
    const currentTotal = bump ? (bumpItem ? 1 + (bumpItem.quantity ?? 0) : item.quantity) : item.quantity;
    const newTotal = currentTotal - 1;

    if (newTotal <= 0) { removeItem(lineId); return; }

    if (!bump) { updateQuantity(lineId, newTotal); return; }

    if (bumpItem && bumpCartId) removeItem(bumpCartId);
    const bestTier = [...bump.tiers!].sort((a, b) => b.qty - a.qty).find((t) => t.qty <= newTotal);
    if (bestTier && bestTier.qty > 1) {
      updateQuantity(lineId, 1);
      const baseExtra = bestTier.qty - 1;
      const offerId = (bump.offerProductId || bump.productId || "").trim();
      const offerProduct = productCatalogById.get(offerId);
      if (!offerProduct) {
        updateQuantity(lineId, newTotal);
        return;
      }
      addBumpItem(bump.id, item.id, { id: offerProduct.id, name: offerProduct.name, price: offerProduct.price, image: bump.image ?? offerProduct.image ?? undefined }, bestTier.price / baseExtra, baseExtra, bestTier.qty);
      toast.success(`${bestTier.qty} ${bump.unit || "unidades"} — desconto aplicado!`);
    } else {
      updateQuantity(lineId, newTotal);
    }
  }, [checkoutBumps, items, productCatalogById, updateQuantity, removeItem, addBumpItem]);

  // Visible total qty for a non-bump item (main + bump extras)
  const visibleQty = useCallback((item: (typeof items)[0]) => {
    const bump = checkoutBumps.find((b) => b.productId === item.id && b.discountType === "quantity_tiers");
    if (!bump) return item.quantity;
    const bumpItem = items.find((i) => i.id === `bump_${bump.id}`);
    return bumpItem ? 1 + (bumpItem.quantity ?? 0) : item.quantity;
  }, [checkoutBumps, items]);

  // URL `/{slug}/checkout` ganha. Em `/checkout`, usa o vendedor salvo. Sem os dois, a API gira.
  const urlSellerCode = getSellerSlugFromCheckoutPath(location);
  const [resolvedSellerCode, setResolvedSellerCode] = useState(
    () => urlSellerCode || getActiveSellerCode(),
  );
  const normalizedSellerCode = resolvedSellerCode;
  const sellerHomeHref = normalizedSellerCode ? `/${encodeURIComponent(normalizedSellerCode)}` : "/";

  const sellerCodeForSubmit = useCallback(async (): Promise<string | undefined> => {
    const code = await resolveCheckoutSellerCode(getSellerSlugFromCheckoutPath(location));
    setResolvedSellerCode(code);
    return code || undefined;
  }, [location]);

  useEffect(() => {
    let cancelled = false;
    void resolveCheckoutSellerCode(urlSellerCode).then((code) => {
      if (!cancelled) setResolvedSellerCode(code);
    });
    return () => {
      cancelled = true;
    };
  }, [urlSellerCode]);

  const resolveSellerWhatsAppStrict = useCallback(async (slug: string): Promise<string | null> => {
    const normalizedSeller = String(slug || "").trim().toLowerCase();
    if (!normalizedSeller) return null;

    try {
      const res = await fetch(`${BASE}/api/sellers/${encodeURIComponent(normalizedSeller)}`);
      if (res.ok) {
        const data = (await res.json()) as { whatsapp?: string };
        const whatsapp = String(data?.whatsapp || "").replace(/\D/g, "");
        if (whatsapp) return whatsapp;
      }
    } catch {
      // ignore and fall back below
    }

    const cachedWhatsapp = sessionStorage.getItem("sellerWhatsapp") || "";
    const cachedSlug = (sessionStorage.getItem("sellerWhatsappSlug") || "").toLowerCase();
    if (cachedWhatsapp && cachedSlug === normalizedSeller) {
      const normalizedCached = cachedWhatsapp.replace(/\D/g, "");
      if (normalizedCached) return normalizedCached;
    }

    // Fail closed to avoid routing customer to another seller.
    return null;
  }, []);

  const resolveCheckoutWhatsAppNumber = useCallback(async (assignedWhatsapp?: string | null): Promise<string | null> => {
    const assignedDigits = String(assignedWhatsapp || "").replace(/\D/g, "");
    if (assignedDigits) return assignedDigits;

    const slug = await resolveCheckoutSellerCode(getSellerSlugFromCheckoutPath(location));
    setResolvedSellerCode(slug);
    const sellerWhatsapp = slug ? await resolveSellerWhatsAppStrict(slug) : null;

    // Com vendedor na URL ou salvo, não consulta o próximo do rodízio.
    if (slug) return sellerWhatsapp;

    try {
      const res = await fetch(`${BASE}/api/sellers/home-next`);
      if (res.ok) {
        const data = (await res.json()) as { whatsapp?: string | null };
        const whatsapp = String(data?.whatsapp || "").replace(/\D/g, "");
        if (whatsapp) return whatsapp;
      }
    } catch {
      // fall through to store number
    }

    const configuredStoreWhatsapp = checkoutWhatsappNumber.replace(/\D/g, "");
    if (configuredStoreWhatsapp) return configuredStoreWhatsapp;

    const activeWhatsapp = getActiveWhatsApp().replace(/\D/g, "");
    return activeWhatsapp || null;
  }, [checkoutWhatsappNumber, location, resolveSellerWhatsAppStrict]);

  // Load shipping options from API
  useEffect(() => {
    setShippingLoading(true);
    fetch(`${BASE}/api/shipping-options`)
      .then((r) => r.json())
      .then((data: { options?: ShippingOption[] }) => {
        const opts = data.options ?? [];
        setBaseShippingOptions(opts);
        if (opts.length > 0) setSelectedShippingId(opts[0].id);
      })
      .catch(() => {})
      .finally(() => setShippingLoading(false));

    // Load queue preview for standard shipping
    fetch(`${BASE}/api/shipping-queue/preview`)
      .then((r) => r.json())
      .then((data: { availableSlots: number; deadlineHours: number }) => {
        if (data.availableSlots > 0) setQueuePreview(data);
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const cep = cepDisplay.replace(/\D/g, "");
    const standardShipping = Boolean(selectedShippingId && !selectedShippingId.startsWith("motoboy_"));
    setCarrierEstimate(null);
    if (cep.length !== 8 || !standardShipping) return;
    const controller = new AbortController();
    let cancelled = false;
    const timer = window.setTimeout(() => {
      fetch(`${BASE}/api/shipping/delivery-estimate?cep=${cep}`, { signal: controller.signal })
        .then(async (res) => {
          if (cancelled) return;
          if (!res.ok) {
            setCarrierEstimate(null);
            return;
          }
          const data = await res.json() as { carrier?: string | null; deliveryTimeDays?: number | null };
          if (cancelled) return;
          const days = Number(data.deliveryTimeDays);
          const carrier = String(data.carrier || "").trim();
          if (!carrier || !Number.isFinite(days) || days < 1) {
            setCarrierEstimate(null);
            return;
          }
          setCarrierEstimate({ carrier, deliveryTimeDays: Math.floor(days) });
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          if (err instanceof DOMException && err.name === "AbortError") return;
          setCarrierEstimate(null);
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [cepDisplay, selectedShippingId]);

  // Handle pending product added via seller checkout link (/{seller}?product={id})
  useEffect(() => {
    const pendingId = sessionStorage.getItem("ka_pending_product");
    if (!pendingId) { setPendingCheck(false); return; }
    sessionStorage.removeItem("ka_pending_product");
    void fetchCheckoutCatalog(`/api/products?ids=${encodeURIComponent(pendingId)}`, [pendingId])
      .then((r) => r.ok ? r.json() : { products: [] })
      .then((data: { products?: Array<{ id: string; name: string; price: number; promoPrice?: number | null; promoEndsAt?: string | null; image?: string | null; unit?: string; category?: string; description?: string; isActive?: boolean; isSoldOut?: boolean; stock?: number }> }) => {
        const found = data.products?.find((p) => p.id === pendingId);
        if (found && !isProductUnavailable(found as Parameters<typeof isProductUnavailable>[0])) {
          addItem(found as Parameters<typeof addItem>[0]);
          return;
        }
        toast.error("O produto do link de checkout esta indisponivel no momento.");
      })
      .catch(() => {})
      .finally(() => setPendingCheck(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const subtotal = getSubtotal();
  const nonBumpItems = useMemo(
    () => items.filter((item) => !(item as { isBump?: boolean }).isBump),
    [items]
  );
  const isLanderGoldItem = useCallback((item: (typeof items)[number]) => {
    const category = (productCategoryById.get(item.id) ?? "").trim().toLowerCase();
    if (isLanderGoldCategory(category)) return true;
    return isLanderGoldCategory(String(item.name ?? ""));
  }, [productCategoryById]);
  const isLanderGoldOnlyCart = nonBumpItems.length > 0 && nonBumpItems.every((item) => isLanderGoldItem(item));
  const landerGoldOnlyQty = nonBumpItems.reduce((acc, item) => (
    isLanderGoldItem(item) ? acc + item.quantity : acc
  ), 0);
  const shouldBlockLanderGoldOnlyCheckout = isLanderGoldOnlyCart && landerGoldOnlyQty < LANDER_GOLD_MIN_QTY;
  const missingLanderGoldQty = Math.max(0, LANDER_GOLD_MIN_QTY - landerGoldOnlyQty);

  const validateLanderGoldRule = useCallback(() => {
    if (!shouldBlockLanderGoldOnlyCheckout) return true;
    const pieceLabel = missingLanderGoldQty === 1 ? "peça" : "peças";
    toast.error(
      `Pedido mínimo para Lander Gold sozinho: ${LANDER_GOLD_MIN_QTY} peças. `
      + `Adicione mais ${missingLanderGoldQty} ${pieceLabel} ou inclua outro produto no carrinho.`
    );
    return false;
  }, [missingLanderGoldQty, shouldBlockLanderGoldOnlyCheckout]);

  const couponProductsPayload = useMemo(
    () => items.map((item) => ({
      id: catalogProductId(item as { id: string; bumpProductId?: string }),
      quantity: item.quantity,
      price: item.price,
      regularPrice: (item as { regularPrice?: number }).regularPrice ?? item.price,
    })),
    [items]
  );
  const insuranceLineItems = useMemo(
    () => couponProductsPayload.map((p) => ({ id: p.id, quantity: p.quantity, price: p.price })),
    [couponProductsPayload],
  );
  const cardInsuranceLineItems = useMemo(
    () => couponProductsPayload.map((p) => ({ id: p.id, quantity: p.quantity, price: p.regularPrice })),
    [couponProductsPayload],
  );
  const eligibleProductSubtotal = useMemo(() => {
    if (!appliedCoupon) return 0;
    if (!appliedCoupon.eligibleProductIds.length) {
      return couponProductsPayload.reduce((acc, p) => acc + p.price * p.quantity, 0);
    }
    const eligibleSet = new Set(appliedCoupon.eligibleProductIds);
    return couponProductsPayload.reduce((acc, p) => (
      eligibleSet.has(p.id) ? acc + p.price * p.quantity : acc
    ), 0);
  }, [appliedCoupon, couponProductsPayload]);
  const eligibleProductSubtotalCard = useMemo(() => {
    if (!appliedCoupon) return 0;
    if (!appliedCoupon.eligibleProductIds.length) {
      return couponProductsPayload.reduce((acc, p) => acc + p.regularPrice * p.quantity, 0);
    }
    const eligibleSet = new Set(appliedCoupon.eligibleProductIds);
    return couponProductsPayload.reduce((acc, p) => (
      eligibleSet.has(p.id) ? acc + p.regularPrice * p.quantity : acc
    ), 0);
  }, [appliedCoupon, couponProductsPayload]);

  const isCartEligibleForMotoboyDelivery = useMemo(() => {
    if (motoboyEligibleProductIds.length === 0) return true;
    const cartIds = [...new Set(couponProductsPayload.map((p) => String(p.id || "").trim()).filter(Boolean))];
    if (cartIds.length === 0) return false;
    const allowed = new Set(motoboyEligibleProductIds);
    return cartIds.every((id) => allowed.has(id));
  }, [couponProductsPayload, motoboyEligibleProductIds]);

  cartMotoboyEligibleRef.current = isCartEligibleForMotoboyDelivery;

  // Merge regular options with motoboy option when available AND cart products are eligible
  const shippingOptions: ShippingOption[] =
    motoboyShippingOption && isCartEligibleForMotoboyDelivery
      ? [...baseShippingOptions, motoboyShippingOption]
      : baseShippingOptions;

  useEffect(() => {
    if (isCartEligibleForMotoboyDelivery) return;
    if (motoboyShippingOption) {
      setMotoboyShippingOption(null);
      setMotoboyNeighborhoodId(null);
      setMotoboySlotDate("");
      setMotoboySlotTime("");
    }
    if (selectedShippingId?.startsWith("motoboy_")) {
      setSelectedShippingId(null);
    }
    if (fastModeStep === "motoboy") {
      setFastModeStep("nomotoboy");
    }
  }, [isCartEligibleForMotoboyDelivery, motoboyShippingOption, selectedShippingId, fastModeStep]);

  const selectedShipping = shippingOptions.find((o) => o.id === selectedShippingId) ?? null;
  const shippingBaseCost = selectedShipping ? Number(selectedShipping.price) : 0;
  const isMotoboySelected = Boolean(selectedShippingId?.startsWith("motoboy_"));
  const freeShippingMinSubtotal = isMotoboySelected ? freeShippingMinMotoboy : freeShippingMinStandard;
  const isFreeShippingEligible = freeShippingMinSubtotal != null && subtotal >= freeShippingMinSubtotal;
  const shippingCost = isFreeShippingEligible ? 0 : shippingBaseCost;
  const shippingSavings = isFreeShippingEligible ? shippingBaseCost : 0;
  const missingForFreeShipping = isFreeShippingEligible || freeShippingMinSubtotal == null
    ? 0
    : Math.max(0, freeShippingMinSubtotal - subtotal);
  const insuranceFullPreview = computeCartInsuranceAmount({
    includeInsurance: insuranceEnabled && insuranceFullEnabled,
    defaultPercent: insurancePercent,
    specialPercent: insuranceProductPercent,
    specialProductIds: insuranceProductIds,
    items: insuranceLineItems,
    fallbackSubtotal: subtotal,
  });
  const insuranceReducedPreview = computeInsuranceAmount(subtotal, insuranceEnabled && insuranceReducedEnabled, insuranceReducedPercent);
  const includeInsurance = insurancePlan !== "none";
  const insuranceCopy = { fullLabel: insuranceFullLabel, reducedLabel: insuranceReducedLabel };
  const insuranceAmount = insurancePlan === "full"
    ? insuranceFullPreview
    : insurancePlan === "reduced"
      ? insuranceReducedPreview
      : 0;
  const baseTotal = subtotal + shippingCost + insuranceAmount;
  const hasFlashOffer = items.some((item) => item.flashOffer === true);
  const flashCheckoutBody = () => {
    const line = items.find((item) => item.flashReservationId);
    if (!line?.flashReservationId) return {};
    return {
      flashReservationId: line.flashReservationId,
      flashVisitorId: getFlashVisitorId(),
    };
  };
  const discountAmount = !hasFlashOffer && appliedCoupon
    ? appliedCoupon.discountType === "percent"
      ? eligibleProductSubtotal * (appliedCoupon.discountValue / 100)
      : Math.min(appliedCoupon.discountValue, eligibleProductSubtotal)
    : 0;
  const total = Math.max(0, subtotal + shippingCost + insuranceAmount - discountAmount);
  const affiliateCreditToApply = useAffiliateCredit ? Math.min(affiliateCreditAvailable, total) : 0;
  const afterAffiliate = Math.max(0, total - affiliateCreditToApply);
  const storeCreditToApply = useStoreCredit ? Math.min(storeCreditAvailable, afterAffiliate) : 0;
  const payableTotal = Math.max(0, afterAffiliate - storeCreditToApply);
  // Motoboy com Pix só da entrega: o Pix cobra a taxa; o resto na chegada.
  // Quem decide é a API (confere a taxa com a cobertura); isto só mostra ao cliente antes de pagar.
  const motoboyPixSplit = splitMotoboyPixPayment({
    enabled: motoboyPixDeliveryOnly,
    isMotoboy: isMotoboySelected,
    shippingCost,
    payable: payableTotal,
  });

  // Card payment uses regular (non-promo) prices
  const cardSubtotal = getCardSubtotal();
  const cardDiscountAmount = !hasFlashOffer && appliedCoupon
    ? appliedCoupon.discountType === "percent"
      ? eligibleProductSubtotalCard * (appliedCoupon.discountValue / 100)
      : Math.min(appliedCoupon.discountValue, eligibleProductSubtotalCard)
    : 0;
  const cardInsuranceAmount = insurancePlan === "full"
    ? computeCartInsuranceAmount({
      includeInsurance: insuranceEnabled && insuranceFullEnabled,
      defaultPercent: insurancePercent,
      specialPercent: insuranceProductPercent,
      specialProductIds: insuranceProductIds,
      items: cardInsuranceLineItems,
      fallbackSubtotal: cardSubtotal,
    })
    : insurancePlan === "reduced"
      ? computeInsuranceAmount(cardSubtotal, insuranceEnabled && insuranceReducedEnabled, insuranceReducedPercent)
      : 0;
  const cardBaseTotal = cardSubtotal + shippingCost + cardInsuranceAmount;
  const cardNetTotal = Math.max(0, cardBaseTotal - cardDiscountAmount);

  useEffect(() => {
    const token = getCustomerToken();
    if (!token) {
      setAffiliateCreditAvailable(0);
      setUseAffiliateCredit(false);
      setStoreCreditAvailable(0);
      setUseStoreCredit(false);
      return;
    }

    let active = true;
    setAffiliateCreditLoading(true);
    setStoreCreditLoading(true);
    fetch(`${BASE}/api/me/affiliate/credit-balance`, {
      headers: getCustomerAuthHeaders(),
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as { availableCredit?: number };
      })
      .then((data) => {
        if (!active) return;
        const available = Number(data?.availableCredit || 0);
        setAffiliateCreditAvailable(Number.isFinite(available) ? available : 0);
      })
      .catch(() => {
        if (active) setAffiliateCreditAvailable(0);
      })
      .finally(() => {
        if (active) setAffiliateCreditLoading(false);
      });

    fetch(`${BASE}/api/me/store-credit`, {
      headers: getCustomerAuthHeaders(),
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as { balance?: number };
      })
      .then((data) => {
        if (!active) return;
        const available = Number(data?.balance || 0);
        setStoreCreditAvailable(Number.isFinite(available) ? available : 0);
      })
      .catch(() => {
        if (active) setStoreCreditAvailable(0);
      })
      .finally(() => {
        if (active) setStoreCreditLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const applyCoupon = async () => {
    if (!couponInput.trim()) return;
    setCouponLoading(true);
    try {
      const res = await fetch(`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/coupons/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: couponInput.trim(),
          orderValue: baseTotal,
          products: couponProductsPayload.map((p) => ({ id: p.id, quantity: p.quantity, price: p.price })),
        }),
      });
      const data = await res.json() as {
        valid?: boolean;
        code?: string;
        discountType?: string;
        discountValue?: number;
        eligibleProductIds?: string[];
        message?: string;
      };
      if (!res.ok || !data.valid) {
        toast.error(data.message || "Cupom inválido.");
        return;
      }
      setAppliedCoupon({
        code: data.code!,
        discountType: data.discountType!,
        discountValue: data.discountValue!,
        eligibleProductIds: Array.isArray(data.eligibleProductIds) ? data.eligibleProductIds : [],
      });
      setCouponInput("");
      toast.success(`Cupom ${data.code} aplicado!`);
    } catch {
      toast.error("Erro ao validar cupom. Tente novamente.");
    } finally {
      setCouponLoading(false);
    }
  };

  const removeCoupon = () => { setAppliedCoupon(null); };

  const {
    register,
    handleSubmit,
    setValue,
    getValues,
    watch,
    formState: { errors },
  } = useForm<CheckoutFormData>({
    resolver: zodResolver(checkoutSchema),
  });
  const draftWatch = watch(["name", "email", "phone", "cep", "street", "number", "complement", "neighborhood", "city", "state"]);
  const draftFingerprint = useRef("");

  useEffect(() => {
    const draftId = new URLSearchParams(window.location.search).get("draft");
    if (!draftId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`${BASE}/api/checkout/draft/${encodeURIComponent(draftId)}`, {
          headers: await getCheckoutSecurityHeaders(),
        });
        if (!res.ok || cancelled) return;
        const draft = await res.json() as {
          completed?: boolean;
          clientName?: string;
          clientEmail?: string;
          clientPhone?: string;
          address?: {
            cep?: string;
            street?: string;
            number?: string;
            complement?: string;
            neighborhood?: string;
            city?: string;
            state?: string;
          };
          products?: Array<{ id?: string; name?: string; quantity?: number; price?: number; image?: string; variantLabel?: string }>;
        };
        if (cancelled || draft.completed) return;
        sessionStorage.setItem("yury_checkout_draft_id", draftId);
        if (draft.clientName) setValue("name", draft.clientName);
        if (draft.clientEmail) setValue("email", draft.clientEmail);
        if (draft.clientPhone) {
          const phone = formatPhone(draft.clientPhone, true);
          setPhoneDisplay(phone);
          setValue("phone", phone);
        }
        const address = draft.address || {};
        if (address.cep) {
          const cep = formatCEP(address.cep);
          setCepDisplay(cep);
          setValue("cep", cep);
        }
        if (address.street) setValue("street", address.street);
        if (address.number) setValue("number", address.number);
        if (address.complement) setValue("complement", address.complement);
        if (address.neighborhood) setValue("neighborhood", address.neighborhood);
        if (address.city) setValue("city", address.city);
        if (address.state) setValue("state", address.state);
        const products = Array.isArray(draft.products) ? draft.products : [];
        if (products.length > 0) {
          useCart.setState({
            items: products.map((item) => ({
              id: String(item.id || item.name || ""),
              name: String(item.name || ""),
              price: Number(item.price) || 0,
              baseUnitPrice: Number(item.price) || 0,
              regularPrice: Number(item.price) || 0,
              quantity: Math.max(1, Number(item.quantity) || 1),
              image: item.image,
              variantLabel: item.variantLabel,
            })),
          });
        }
      } catch {
        // rascunho ausente não bloqueia o checkout
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [setValue]);

  useEffect(() => {
    const [name, email, phone, cep, street, number, complement, neighborhood, city, state] = draftWatch;
    const phoneDigits = String(phone || "").replace(/\D/g, "");
    if (String(name || "").trim().length < 3) return;
    if (!String(email || "").includes("@")) return;
    if (phoneDigits.length < 10) return;
    if (items.length === 0) return;
    const products = items.map((item) => ({
      id: (item as { bumpProductId?: string }).bumpProductId ?? item.id,
      name: item.name,
      quantity: item.quantity,
      price: item.price,
      image: (item as { image?: string }).image,
      variantLabel: resolveVariantLabel(item as unknown as Record<string, unknown>) || undefined,
    }));
    const body = {
      id: sessionStorage.getItem("yury_checkout_draft_id") || undefined,
      clientName: String(name),
      clientEmail: String(email),
      clientPhone: String(phone),
      address: { cep, street, number, complement, neighborhood, city, state },
      products,
      subtotal,
      total,
    };
    const fingerprint = JSON.stringify(body);
    if (fingerprint === draftFingerprint.current) return;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await fetch(`${BASE}/api/checkout/draft`, {
            method: "POST",
            headers: await getCheckoutSecurityHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify(body),
          });
          if (!res.ok) return;
          const data = await res.json() as { id?: string };
          if (data.id) {
            sessionStorage.setItem("yury_checkout_draft_id", data.id);
            draftFingerprint.current = JSON.stringify({ ...body, id: data.id });
          }
        } catch {
          // falha do rascunho não interrompe a compra
        }
      })();
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [JSON.stringify(draftWatch), items, subtotal, total]);

  const syncPhoneField = useCallback((raw: string, fromAutofill = false) => {
    const formatted = formatPhone(raw, fromAutofill);
    setPhoneDisplay(formatted);
    setValue("phone", formatted, { shouldDirty: true, shouldTouch: true });
  }, [setValue]);

  const syncDocumentField = useCallback((raw: string) => {
    const formatted = formatCPF(raw);
    setCpfDisplay(formatted);
    setValue("document", formatted, { shouldDirty: true, shouldTouch: true });
  }, [setValue]);

  const applyCheckoutCepRef = useRef<(raw: string) => void>(() => {});

  const flushCheckoutAutofill = useCallback(() => {
    const phoneEl = document.getElementById("checkout-phone");
    const documentEl = document.getElementById("checkout-document");
    const cepEl = document.getElementById("checkout-cep");
    if (phoneEl instanceof HTMLInputElement) syncPhoneField(phoneEl.value, true);
    if (documentEl instanceof HTMLInputElement) syncDocumentField(documentEl.value);
    if (cepEl instanceof HTMLInputElement && formatCEP(cepEl.value) !== getValues("cep")) {
      void applyCheckoutCepRef.current(cepEl.value);
    }
  }, [getValues, syncDocumentField, syncPhoneField]);

  const focusCheckoutField = useCallback((field: NonNullable<ReturnType<typeof firstInvalidCheckoutField>>) => {
    const el = field === "phone"
      ? document.getElementById("checkout-phone")
      : field === "document"
        ? document.getElementById("checkout-document")
        : document.querySelector<HTMLElement>(`[name="${field}"]`);
    if (!(el instanceof HTMLElement)) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    window.setTimeout(() => el.focus({ preventScroll: true }), 250);
  }, []);

  const onInvalidCheckout = useCallback((formErrors: FieldErrors<CheckoutFormData>) => {
    toast.error(CHECKOUT_INVALID_TOAST);
    const field = firstInvalidCheckoutField(formErrors);
    if (field) focusCheckoutField(field);
  }, [focusCheckoutField]);

  const handleCPFChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    syncDocumentField(e.target.value);
  }, [syncDocumentField]);

  const handlePhoneChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const inputType = (e.nativeEvent as { inputType?: string }).inputType;
    syncPhoneField(e.target.value, isBulkCheckoutPhoneChange({
      inputType,
      previousValue: phoneDisplay,
      nextValue: e.target.value,
    }));
  }, [phoneDisplay, syncPhoneField]);

  const applyCheckoutCep = useCallback(async (raw: string) => {
    const formatted = formatCEP(raw);
    setCepDisplay(formatted);
    setValue("cep", formatted, { shouldValidate: false });

    const rawCep = formatted.replace(/\D/g, "");
    if (rawCep.length < 8) {
      setMotoboyShippingOption(null);
      setMotoboyConsultHint(false);
    }
    if (rawCep.length === 8) {
      setCepLoading(true);
      try {
        const res = await fetch(`https://viacep.com.br/ws/${rawCep}/json/`);
        const data = await res.json() as {
          erro?: boolean;
          logradouro?: string;
          bairro?: string;
          localidade?: string;
          uf?: string;
        };
        if (!data.erro) {
          if (data.logradouro) setValue("street", data.logradouro, { shouldValidate: false });
          if (data.bairro) setValue("neighborhood", data.bairro, { shouldValidate: false });
          if (data.localidade) setValue("city", data.localidade, { shouldValidate: false });
          if (data.uf) setValue("state", data.uf, { shouldValidate: false });
          if (!data.logradouro) {
            toast.info("CEP encontrado, mas sem rua cadastrada. Preencha o endereço manualmente.");
          }
          try {
            if (!cartMotoboyEligibleRef.current) {
              setMotoboyNeighborhoodId(null);
              setMotoboyShippingOption(null);
              setMotoboyConsultHint(false);
            } else {
              const coverage = await fetchMotoboyCoverage(BASE, {
                cep: rawCep,
                bairro: data.bairro ?? "",
                cidade: data.localidade ?? "",
              });
              const result = applyMotoboyCoverageResult(
                coverage,
                data.bairro ?? "",
                setMotoboyNeighborhoodId,
                setMotoboyShippingOption,
              );
              setMotoboyConsultHint(result === "consult");
            }
          } catch {
            setMotoboyShippingOption(null);
            setMotoboyConsultHint(false);
          }
        } else {
          setMotoboyShippingOption(null);
          setMotoboyConsultHint(false);
          toast.error("CEP não encontrado. Preencha o endereço manualmente.");
        }
      } catch {
        toast.error("Erro ao consultar CEP. Preencha o endereço manualmente.");
      } finally {
        setCepLoading(false);
      }
    }
  }, [setValue]);

  applyCheckoutCepRef.current = (raw: string) => {
    void applyCheckoutCep(raw);
  };

  const handleCEPChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    void applyCheckoutCep(e.target.value);
  }, [applyCheckoutCep]);

  if (pendingCheck) {
    return (
      <CheckoutLayout>
        <div className="flex-1 flex items-center justify-center">
          <BrandLoader size="lg" />
        </div>
      </CheckoutLayout>
    );
  }

  if (items.length === 0) {
    return (
      <CheckoutLayout>
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
          <h2 className="text-2xl font-bold mb-4">Seu carrinho está vazio</h2>
          <Button onClick={() => setLocation(sellerHomeHref)}>Voltar para loja</Button>
        </div>

        <AnimatePresence>
          {whatsappModalData && (
            <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="absolute inset-0 bg-black/60 backdrop-blur-sm"
                onClick={() => setWhatsappModalData(null)}
              />
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: 20 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 20 }}
                className="bg-card w-full max-w-md rounded-3xl shadow-2xl relative z-10 p-8 text-center"
              >
                <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-green-100 mb-4">
                  <CheckCircle2 className="w-8 h-8 text-green-600" />
                </div>

                <h2 className="text-2xl font-bold mb-2">Pedido #{whatsappModalData.orderRef} criado!</h2>
                <p className="text-muted-foreground mb-6">
                  Seu pedido foi criado com sucesso. Agora, clique no botão abaixo para solicitar a chave PIX ao vendedor.
                </p>

                <div className="space-y-3">
                  <Button
                    className="w-full gap-2 bg-green-600 hover:bg-green-700 text-white"
                    onClick={() => {
                      setIsOpeningWhatsApp(true);
                      window.open(whatsappModalData.url, "_blank", "noopener,noreferrer");
                      setTimeout(() => {
                        setWhatsappModalData(null);
                        setIsOpeningWhatsApp(false);
                      }, 500);
                    }}
                    disabled={isOpeningWhatsApp}
                  >
                    <MessageCircle className="w-4 h-4" />
                    {isOpeningWhatsApp ? "Abrindo..." : "Solicitar PIX no WhatsApp"}
                  </Button>

                  <Button
                    variant="ghost"
                    className="w-full"
                    onClick={() => setWhatsappModalData(null)}
                    disabled={isOpeningWhatsApp}
                  >
                    Fechar
                  </Button>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>
      </CheckoutLayout>
    );
  }

  const handlePixPayment = async (data: CheckoutFormData) => {
    if (!paymentMethods.pix) {
      toast.error("Pagamento via PIX está desativado no momento.");
      return;
    }

    if (!validateLanderGoldRule()) return;
    if (!requireMotoboySlot()) return;

    const cartAvailable = await validateCartAvailability();
    if (!cartAvailable) return;

    setIsCheckingOut(true);
    try {
      const clientPayload = {
        name: data.name,
        email: data.email,
        phone: data.phone,
        document: data.document,
      };

      const addressPayload = {
        cep: data.cep,
        street: data.street,
        number: data.number,
        complement: data.complement || "",
        neighborhood: data.neighborhood,
        city: data.city,
        state: data.state,
      };

      let productsPayload = checkoutProductLines(await checkoutItemsAtCatalogPrice() as CheckoutCartLine[], "charged");

      const affiliateCode = getStoredReferralCode();
      const orderSellerCode = await sellerCodeForSubmit();

      const postPix = async () => {
        const response = await fetch(`${BASE}/api/checkout/pix`, {
          method: "POST",
          headers: await getCheckoutSecurityHeaders(getCustomerAuthHeaders() as Record<string, string>),
          body: JSON.stringify({
            client: clientPayload,
            address: addressPayload,
            products: productsPayload,
            shippingType:    selectedShipping?.name ?? "Frete",
            includeInsurance,
            insurancePlan,
            subtotal,
            shippingCost,
            insuranceAmount,
            total,
            sellerCode: orderSellerCode,
            affiliateCode:   affiliateCode || undefined,
            useAffiliateCredit,
            useStoreCredit,
            couponCode:      hasFlashOffer ? undefined : appliedCoupon?.code,
            discountAmount:  discountAmount > 0 ? discountAmount : undefined,
            ...flashCheckoutBody(),
            draftId: sessionStorage.getItem("yury_checkout_draft_id") || undefined,
          }),
        });
        const body = await response.json() as {
          error?: string;
          orderId?: string;
          orderNumber?: number | null;
          transactionId?: string;
          status?: string;
          pixCode?: string;
          pixBase64?: string;
          pixImage?: string;
          pixAmount?: number;
          pixUniqueCents?: number | null;
          expiresAt?: string;
          coveredByAffiliateCredit?: boolean;
          coveredByStoreCredit?: boolean;
          affiliateCreditUsed?: number;
          remainingToPay?: number;
          /** Motoboy com Pix só da entrega: o cliente paga isto na chegada. */
          amountDueOnDelivery?: number | null;
          message?: string;
          sellerCode?: string | null;
          sellerWhatsapp?: string | null;
          sellerName?: string | null;
          items?: unknown;
        };
        return { response, body };
      };

      let { response: resp, body: result } = await postPix();
      if (!resp.ok && result.error === "PRICE_CHANGED") {
        await syncCartWithLatestProducts(readServerUnitPrices(result));
        productsPayload = checkoutProductLines(useCart.getState().items as CheckoutCartLine[], "charged");
        ({ response: resp, body: result } = await postPix());
      }

      if (!resp.ok) {
        if (result.error === "PRICE_CHANGED") {
          toast.error(result.message || "Os preços mudaram e o carrinho foi atualizado.");
          toast.info("Revise os novos valores e finalize novamente.");
          return;
        }
        toast.error(result.message || "Erro ao gerar pagamento PIX. Verifique os dados e tente novamente.");
        return;
      }

      if (result.coveredByAffiliateCredit || result.coveredByStoreCredit || result.status === "paid") {
        rememberAssignedSeller(result.sellerCode, result.sellerWhatsapp);
        const coveredOrderId = result.orderId || genId();
        if (result.orderId) {
          await bookMotoboySlotForOrder(result.orderId, {
            neighborhood: data.neighborhood,
            city: data.city,
            name: data.name,
          });
        }
        const coveredOrderRef = result.orderNumber != null ? String(result.orderNumber) : coveredOrderId;
        localStorage.setItem(
          "successOrder",
          JSON.stringify({
            orderId: coveredOrderId,
            orderNumber: result.orderNumber ?? null,
            orderRef: coveredOrderRef,
            clientName:     data.name,
            clientPhone:    data.phone,
            clientEmail:    data.email,
            clientDocument: data.document,
            address: {
              street:       data.street,
              number:       data.number,
              complement:   data.complement || "",
              neighborhood: data.neighborhood,
              city:         data.city,
              state:        data.state,
              cep:          data.cep,
            },
            products:        items.map((i) => ({
              name: i.name,
              quantity: i.quantity,
              price: i.price,
              variantLabel: resolveVariantLabel(i as unknown as Record<string, unknown>) || undefined,
            })),
            shippingType:    selectedShipping?.name ?? "Frete",
            ...motoboyPaidFields(),
            shippingCost,
            includeInsurance,
            insurancePlan,
            insuranceAmount,
            subtotal,
            discountAmount:  discountAmount > 0 ? discountAmount : 0,
            couponCode:      appliedCoupon?.code || "",
            total:           0,
          })
        );
        clearCart();
        setIsOpen(false);
        setLocation("/success");
        return;
      }

      const orderId = result.orderId!;
      const orderRef = result.orderNumber != null ? String(result.orderNumber) : orderId;
      const amountDueOnDelivery = dueOnDeliveryAmount(result.amountDueOnDelivery);
      rememberAssignedSeller(result.sellerCode, result.sellerWhatsapp);
      await bookMotoboySlotForOrder(orderId, {
        neighborhood: data.neighborhood,
        city: data.city,
        name: data.name,
      });

      localStorage.setItem(
        "currentPix",
        JSON.stringify({
          transactionId: result.transactionId,
          expiresAt:     result.expiresAt,
          pixCode:       result.pixCode,
          pixBase64:     result.pixBase64,
          pixImage:      result.pixImage,
          pixAmount:     typeof result.pixAmount === "number" ? result.pixAmount : undefined,
          amountDueOnDelivery: amountDueOnDelivery > 0 ? amountDueOnDelivery : undefined,
          orderId,
          orderNumber: result.orderNumber ?? null,
          orderRef,
          // WhatsApp do vendedor deste pedido: o "Já fiz o pagamento" abre a conversa certa mesmo se a aba se perder.
          sellerWhatsapp: result.sellerWhatsapp ?? null,
        })
      );
      localStorage.setItem(
        "pixOrderData",
        JSON.stringify({
          client:       clientPayload,
          products:     productsPayload,
          amount:       Number(result.remainingToPay ?? payableTotal),
          shippingType: selectedShipping?.name ?? "Frete",
          includeInsurance,
          insurancePlan,
          orderId,
          orderNumber: result.orderNumber ?? null,
          orderRef,
        })
      );
      localStorage.setItem(
        "successOrder",
        JSON.stringify({
          orderId,
          orderNumber: result.orderNumber ?? null,
          orderRef,
          clientName:     data.name,
          clientPhone:    data.phone,
          clientEmail:    data.email,
          clientDocument: data.document,
          address: {
            street:       data.street,
            number:       data.number,
            complement:   data.complement || "",
            neighborhood: data.neighborhood,
            city:         data.city,
            state:        data.state,
            cep:          data.cep,
          },
          products:        items.map((i) => ({
            name: i.name,
            quantity: i.quantity,
            price: i.price,
            variantLabel: resolveVariantLabel(i as unknown as Record<string, unknown>) || undefined,
          })),
          shippingType:    selectedShipping?.name ?? "Frete",
          ...motoboyPaidFields(),
          shippingCost,
          includeInsurance,
          insurancePlan,
          insuranceAmount,
          subtotal,
          discountAmount:  discountAmount > 0 ? discountAmount : 0,
          couponCode:      appliedCoupon?.code || "",
          // Pix pela chave da loja: o valor final já vem com o desconto de identificação (centavos únicos, com sinal).
          total:           typeof result.pixAmount === "number"
            ? result.pixAmount
            : amountDueOnDelivery > 0 && typeof result.remainingToPay === "number" ? result.remainingToPay : total,
          // Motoboy com Pix só da entrega: o cliente paga isto quando o motoboy chegar.
          amountDueOnDelivery: amountDueOnDelivery > 0 ? amountDueOnDelivery : undefined,
          pixUniqueCents:  typeof result.pixUniqueCents === "number" ? result.pixUniqueCents : 0,
          // Linhas "Prazo de entrega" e "Vendedor" da mensagem "Pagamento PIX Realizado".
          sellerName:      result.sellerName ?? null,
          deliveryDays:    selectedShipping?.id.startsWith("motoboy_") ? null : carrierEstimate?.deliveryTimeDays ?? null,
        })
      );
      clearCart();
      setIsOpen(false);
      setLocation(`/pix/${result.transactionId}`);
    } catch {
      toast.error("Erro de conexão. Verifique sua internet e tente novamente.");
    } finally {
      setIsCheckingOut(false);
    }
  };

  const handleCardPayment = () => {
    if (!paymentMethods.card) {
      toast.error("Pagamento com cartão está desativado no momento.");
      return;
    }

    flushCheckoutAutofill();
    handleSubmit(async () => {
      if (!validateLanderGoldRule()) return;
      if (!requireMotoboySlot()) return;

      const cartAvailable = await validateCartAvailability();
      if (!cartAvailable) return;

      setKycOrderId("");
      setKycOrderRef("");
      setKycWhatsAppUrl("");
      setKycVerified(false);
      // Check if this CPF already has an approved KYC
      const cpf = (getValues("document") as string | undefined)?.replace(/\D/g, "") ?? "";
      if (cpf) {
        try {
          const res = await fetch(`${import.meta.env.BASE_URL}api/kyc/check-cpf/${cpf}`, {
            method: "GET",
            headers: await getCheckoutSecurityHeaders(),
          });
          if (res.ok) {
            const data = (await res.json()) as { approved: boolean };
            if (data.approved) {
              setKycVerified(true);
              const hasPromo = cardSubtotal > subtotal;
              setCardModalStep(hasPromo ? "card_pricing" : "installments");
              setShowCardModal(true);
              return;
            }
          }
        } catch { /* ignore, proceed normally */ }
      }
      const hasPromo = cardSubtotal > subtotal;
      setCardModalStep(hasPromo ? "card_pricing" : "kyc_notice");
      setShowCardModal(true);
    }, onInvalidCheckout)();
  };

  const handleWhatsAppPayment = async (data: CheckoutFormData) => {
    if (!paymentMethods.whatsapp) {
      toast.error("Pagamento via WhatsApp está desativado no momento.");
      return;
    }

    // Require motoboy slot selection
    if (!requireMotoboySlot()) return;

    if (!validateLanderGoldRule()) return;

    setIsWhatsAppSubmitting(true);
    try {
    const cartAvailable = await validateCartAvailability();
    if (!cartAvailable) return;

    let productsPayload = checkoutProductLines(await checkoutItemsAtCatalogPrice() as CheckoutCartLine[], "charged");
    let pricedSubtotal = productsPayload.reduce((sum, item) => sum + item.price * item.quantity, 0);
    let pricedPayable = Math.max(0, payableTotal - subtotal + pricedSubtotal);

    const affiliateCode = getStoredReferralCode();
    const orderSellerCode = await sellerCodeForSubmit();

    try {
      const orderBody = () => ({
        client: { name: data.name, email: data.email, phone: data.phone, document: data.document },
        address: {
          cep: data.cep,
          street: data.street,
          number: data.number,
          complement: data.complement || "",
          neighborhood: data.neighborhood,
          city: data.city,
          state: data.state,
        },
        products: productsPayload,
        shippingType: selectedShipping?.name ?? "Frete",
        includeInsurance,
        insurancePlan,
        subtotal,
        shippingCost,
        insuranceAmount,
        total,
        paymentMethod: "whatsapp_pix" as const,
        sellerCode: orderSellerCode,
        affiliateCode: affiliateCode || undefined,
        couponCode: hasFlashOffer ? undefined : appliedCoupon?.code,
        discountAmount: discountAmount > 0 ? discountAmount : undefined,
        ...flashCheckoutBody(),
      });
      let order;
      try {
        order = await createOrderWithSecurity(orderBody());
      } catch (error) {
        const apiError = error as { data?: { error?: string; items?: ServerUnitPrice[] } };
        if (apiError?.data?.error !== "PRICE_CHANGED") throw error;
        await syncCartWithLatestProducts(apiError.data.items);
        productsPayload = checkoutProductLines(useCart.getState().items as CheckoutCartLine[], "charged");
        pricedSubtotal = productsPayload.reduce((sum, item) => sum + item.price * item.quantity, 0);
        pricedPayable = Math.max(0, payableTotal - subtotal + pricedSubtotal);
        order = await createOrderWithSecurity(orderBody());
      }

      const itemsText = productsPayload
        .map((item) => {
          const itemTotal = item.price * item.quantity;
          const variant = item.variantLabel ? ` (${item.variantLabel})` : "";
          return `- ${item.quantity}x ${item.name}${variant} — ${formatCurrency(itemTotal)}`;
        })
        .join("\n");

      const addressFull = [
        `${data.street}, ${data.number}`,
        data.complement,
        data.neighborhood,
        `${data.city}/${data.state}`,
        `CEP ${data.cep}`,
      ]
        .filter(Boolean)
        .join(", ");

      const isMotoboy = selectedShippingId?.startsWith("motoboy_") ?? false;

      const motoboyItemsText = productsPayload
        .map((item) => {
          const variant = item.variantLabel ? ` (${item.variantLabel})` : "";
          return `• ${item.quantity}x ${item.name}${variant}`;
        })
        .join("\n");

      const message = isMotoboy
        ? `🛵 *ENTREGAS DE HOJE*\n` +
          `━━━━━━━━━━━━━━━━━━\n\n` +
          `📦 *ENTREGA #${order.orderNumber != null ? String(order.orderNumber) : order.id}*\n` +
          `👤 *Cliente:* ${data.name}\n` +
          `📍 *Endereço:* ${data.street}, ${data.number}${data.complement ? ` — ${data.complement}` : ""}\n` +
          `🏘️ *Bairro:* ${data.neighborhood}\n` +
          `📮 *CEP:* ${data.cep}\n` +
          (motoboySlotDate && motoboySlotTime
            ? `🗓️ *Receber:* ${new Date(motoboySlotDate + "T12:00:00").toLocaleDateString("pt-BR")} — ${motoboySlotLabel || motoboySlotTime} (alguém em casa nesse intervalo)\n`
            : "") +
          `\n📦 *Itens:*\n${motoboyItemsText}\n\n` +
          `💰 *Subtotal:* ${formatCurrency(pricedSubtotal)}\n` +
          (discountAmount > 0 ? `🏷️ *Desconto${appliedCoupon?.code ? ` (${appliedCoupon.code})` : ""}:* -${formatCurrency(discountAmount)}\n` : "") +
          `🏍️ *Motoboy:* ${formatCurrency(shippingCost)}\n` +
          `💵 *TOTAL: ${formatCurrency(pricedPayable)}*\n\n` +
          `━━━━━━━━━━━━━━━━━━`
        : `Olá! Quero finalizar meu pedido.\n\n` +
          `Pedido: #${order.orderNumber != null ? String(order.orderNumber) : order.id}\n` +
          `Cliente: ${data.name}\n` +
          `Telefone: ${data.phone}\n` +
          `CPF: ${data.document}\n` +
          `E-mail: ${data.email}\n\n` +
          `Endereço: ${addressFull}\n\n` +
          `Itens:\n${itemsText}\n\n` +
          `Subtotal: ${formatCurrency(pricedSubtotal)}\n` +
          `Frete (${selectedShipping?.name ?? "Frete"}): ${formatCurrency(shippingCost)}${isFreeShippingEligible ? " (frete gratis)" : ""}\n` +
          (includeInsurance ? `${insurancePlanCustomerLabel(insurancePlan, insuranceCopy)}: +${formatCurrency(insuranceAmount)}\n` : "") +
          (discountAmount > 0
            ? `Desconto${appliedCoupon?.code ? ` (${appliedCoupon.code})` : ""}: -${formatCurrency(discountAmount)}\n`
            : "") +
          `Total: ${formatCurrency(pricedPayable)}\n` +
          checkoutWhatsappExtraLines({
            deliveryDays: carrierEstimate?.deliveryTimeDays,
            sellerName: (order as { sellerName?: string | null }).sellerName,
          }) +
          `\nPode me enviar a chave PIX para pagamento?`;

      rememberAssignedSeller(order.sellerCode, order.sellerWhatsapp);
      const supportNumber = await resolveCheckoutWhatsAppNumber(order.sellerWhatsapp);
      if (!supportNumber) {
        if (getActiveSellerCode()) {
          toast.error("Não foi possível encontrar o WhatsApp deste vendedor. Tente novamente em instantes.");
        } else {
          toast.error("Número de WhatsApp não configurado no admin.");
        }
        return;
      }

      const waUrl = whatsAppSendUrl(supportNumber, message);
      const orderRef = order.orderNumber != null ? String(order.orderNumber) : order.id;

      // Book motoboy slot after order creation
      if (isMotoboy) {
        const booked = await bookMotoboySlotForOrder(order.id, {
          neighborhood: data.neighborhood,
          city: data.city,
          name: data.name,
        });
        if (!booked) return;
      }

      // Store modal data to show confirmation dialog
      setWhatsappModalData({ url: waUrl, orderId: order.id, orderRef });
      toast.success(`Pedido #${orderRef} criado com sucesso!`);
      clearCart();
      setIsOpen(false);
    } catch (error) {
      const apiError = error as { data?: { error?: string; message?: string; items?: ServerUnitPrice[] } };
      if (apiError?.data?.error === "PRICE_CHANGED") {
        const synced = await syncCartWithLatestProducts(apiError.data.items);
        toast.error(apiError?.data?.message || "Os preços mudaram e o carrinho foi atualizado.");
        if (synced) toast.info("Revise os novos valores e tente novamente.");
        return;
      }
      toast.error(apiError?.data?.message || "Erro ao registrar pedido via WhatsApp. Tente novamente.");
    }
    } finally {
      setIsWhatsAppSubmitting(false);
    }
  };

  const handleWhatsAppCheckout = () => {
    if (!paymentMethods.whatsapp) {
      toast.error("Pagamento via WhatsApp está desativado no momento.");
      return;
    }
    flushCheckoutAutofill();
    handleSubmit(handleWhatsAppPayment, onInvalidCheckout)();
  };

  const finalizeCardPayment = async () => {
    if (!validateLanderGoldRule()) return;
    if (!requireMotoboySlot()) return;

    const data = getValues();
    const cardFee = installments <= 3 ? 100 : 0;
    // Card uses regular (non-promo) prices
    const cardTotal = cardNetTotal + cardFee;
    let cardProductsPayload = checkoutProductLines(await checkoutItemsAtCatalogPrice() as CheckoutCartLine[], "card");
    const affiliateCode = getStoredReferralCode();
    const orderSellerCode = await sellerCodeForSubmit();

    try {
      const orderBody = () => ({
        client: { name: data.name, email: data.email, phone: data.phone, document: data.document },
        address: {
          cep: data.cep,
          street: data.street,
          number: data.number,
          complement: data.complement || "",
          neighborhood: data.neighborhood,
          city: data.city,
          state: data.state,
        },
        products: cardProductsPayload,
        shippingType: selectedShipping?.name ?? "Frete",
        includeInsurance,
        insurancePlan,
        subtotal: cardSubtotal,
        shippingCost,
        insuranceAmount: cardInsuranceAmount,
        total: cardTotal,
        paymentMethod: "card_simulation" as const,
        cardInstallments: installments,
        sellerCode: orderSellerCode,
        affiliateCode: affiliateCode || undefined,
        couponCode: hasFlashOffer ? undefined : appliedCoupon?.code,
        discountAmount: cardDiscountAmount > 0 ? cardDiscountAmount : undefined,
        ...flashCheckoutBody(),
      });
      let order;
      try {
        order = await createOrderWithSecurity(orderBody());
      } catch (error) {
        const apiError = error as { data?: { error?: string; items?: ServerUnitPrice[] } };
        if (apiError?.data?.error !== "PRICE_CHANGED") throw error;
        await syncCartWithLatestProducts(apiError.data.items);
        cardProductsPayload = checkoutProductLines(useCart.getState().items as CheckoutCartLine[], "card");
        order = await createOrderWithSecurity(orderBody());
      }

      await bookMotoboySlotForOrder(order.id, {
        neighborhood: data.neighborhood,
        city: data.city,
        name: data.name,
      });

      const itemsText = cardProductsPayload
        .map((item) => `  • ${item.quantity}x ${item.name} — ${formatCurrency(item.price * item.quantity)}`)
        .join("\n");

      const addressFull = [
        `${data.street}, ${data.number}`,
        data.complement,
        data.neighborhood,
        `${data.city}/${data.state}`,
        `CEP ${data.cep}`,
      ].filter(Boolean).join(", ");

      const message =
        `💳 *Pedido via Cartão — Yury*\n\n` +
        `*Nº do Pedido:* ${order.orderNumber != null ? String(order.orderNumber) : order.id}\n` +
        `*Cliente:* ${data.name}\n` +
        `*CPF:* ${data.document}\n` +
        `*Telefone:* ${data.phone}\n` +
        `*E-mail:* ${data.email}\n\n` +
        `*Endereço de Entrega:*\n  ${addressFull}\n\n` +
        `*Produtos:*\n${itemsText}\n\n` +
        `*Subtotal:* ${formatCurrency(cardSubtotal)}\n` +
        `*Frete (${selectedShipping?.name ?? "Frete"}):* ${formatCurrency(shippingCost)}${isFreeShippingEligible ? " (frete gratis)" : ""}\n` +
        (includeInsurance ? `*Garantia:* ${insurancePlanCustomerLabel(insurancePlan, insuranceCopy)} (+${formatCurrency(cardInsuranceAmount)})\n` : "") +
        (cardDiscountAmount > 0
          ? `*Desconto${appliedCoupon?.code ? ` (${appliedCoupon.code})` : ""}:* -${formatCurrency(cardDiscountAmount)}\n`
          : "") +
        (cardFee > 0 ? `*Taxa parcelamento:* +${formatCurrency(cardFee)}\n` : "") +
        `*Parcelamento desejado:* ${installments}x\n` +
        `*Total:* ${formatCurrency(cardTotal)}\n\n` +
        `Aguardo o retorno para confirmar os detalhes!`;

      rememberAssignedSeller(order.sellerCode, order.sellerWhatsapp);
      const supportNumber = await resolveCheckoutWhatsAppNumber(order.sellerWhatsapp);
      if (!supportNumber) {
        if (getActiveSellerCode()) {
          toast.error("Não foi possível encontrar o WhatsApp deste vendedor. Tente novamente em instantes.");
        } else {
          toast.error("Número de WhatsApp não configurado no admin.");
        }
        return;
      }

      const waUrl = whatsAppSendUrl(supportNumber, message);
      setKycOrderId(order.id);
      setKycOrderRef(order.orderNumber != null ? String(order.orderNumber) : order.id);
      setKycWhatsAppUrl(waUrl);
      setCardModalStep("kyc_link");
    } catch (error) {
      const apiError = error as { data?: { error?: string; message?: string; items?: ServerUnitPrice[] } };
      if (apiError?.data?.error === "PRICE_CHANGED") {
        const synced = await syncCartWithLatestProducts(apiError.data.items);
        toast.error(apiError?.data?.message || "Os preços mudaram e o carrinho foi atualizado.");
        if (synced) toast.info("Revise os novos valores e tente novamente.");
        return;
      }
      toast.error(apiError?.data?.message || "Erro ao registrar pedido. Tente novamente.");
    }
  };

  return (
    <CheckoutLayout>
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 w-full">
        <button
          onClick={() => setLocation(sellerHomeHref)}
          className="flex items-center text-muted-foreground hover:text-primary mb-8 font-medium transition-colors"
        >
          <ArrowLeft className="w-4 h-4 mr-2" />
          Voltar para loja
        </button>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12">
          {/* Fast mode — show simplified form unless motoboy was found */}
          {checkoutMode === "fast" && fastModeStep !== "motoboy" ? (
            <>
              <div className="lg:col-span-7 space-y-6">
                <div className="bg-card p-6 rounded-2xl shadow-sm border border-border/50">
                  <h2 className="text-2xl font-bold mb-6">Finalizar Pedido</h2>
                  <div className="space-y-4">
                    <div>
                      <label className="block text-sm font-medium mb-1">Nome Completo *</label>
                      <input
                        value={fastName}
                        onChange={(e) => setFastName(e.target.value)}
                        placeholder="João da Silva"
                        className="w-full h-11 px-4 rounded-xl border-2 border-border outline-none focus:border-primary text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium mb-1">CEP *</label>
                      <input
                        value={fastCep}
                        onChange={async (e) => {
                          const raw = e.target.value.replace(/\D/g, "").slice(0, 8);
                          const formatted = raw.length > 5 ? `${raw.slice(0, 5)}-${raw.slice(5)}` : raw;
                          setFastCep(formatted);
                          if (raw.length === 8) {
                            setFastModeStep("checking");
                            try {
                              const viaRes = await fetch(`https://viacep.com.br/ws/${raw}/json/`);
                              const viaData = await viaRes.json() as { erro?: boolean; bairro?: string; localidade?: string; logradouro?: string; uf?: string };
                              if (viaData.erro) { setMotoboyConsultHint(false); setFastModeStep("nomotoboy"); return; }
                              if (!cartMotoboyEligibleRef.current) {
                                setMotoboyNeighborhoodId(null);
                                setMotoboyShippingOption(null);
                                setMotoboyConsultHint(false);
                                setFastModeStep("nomotoboy");
                                return;
                              }
                              const coverage = await fetchMotoboyCoverage(BASE, {
                                cep: raw,
                                bairro: viaData.bairro ?? "",
                                cidade: viaData.localidade ?? "",
                              });
                              const result = applyMotoboyCoverageResult(
                                coverage,
                                viaData.bairro ?? "",
                                setMotoboyNeighborhoodId,
                                setMotoboyShippingOption,
                              );
                              setMotoboyConsultHint(result === "consult");
                              if (result === "motoboy") {
                                setValue("name", fastName, { shouldValidate: false });
                                if (viaData.logradouro) setValue("street", viaData.logradouro, { shouldValidate: false });
                                if (viaData.bairro) setValue("neighborhood", viaData.bairro, { shouldValidate: false });
                                if (viaData.localidade) setValue("city", viaData.localidade, { shouldValidate: false });
                                if (viaData.uf) setValue("state", viaData.uf, { shouldValidate: false });
                                setValue("cep", formatted, { shouldValidate: false });
                                setCepDisplay(formatted);
                                setFastModeStep("motoboy");
                              } else {
                                setFastModeStep("nomotoboy");
                              }
                            } catch { setMotoboyConsultHint(false); setFastModeStep("nomotoboy"); }
                          } else {
                            setFastModeStep("initial");
                            setMotoboyConsultHint(false);
                          }
                        }}
                        placeholder="00000-000"
                        className="w-full h-11 px-4 rounded-xl border-2 border-border outline-none focus:border-primary text-sm"
                      />
                      {fastModeStep === "checking" && (
                        <p className="text-xs text-muted-foreground mt-1 flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> Verificando entrega...</p>
                      )}
                      {fastModeStep === "nomotoboy" && (
                        <p className="text-xs text-amber-700 mt-1">
                          {motoboyConsultHint
                            ? "⚠️ Motoboy acima de 200 km — consulte pessoalmente. Finalize via WhatsApp."
                            : "⚠️ Entrega por motoboy não disponível neste CEP. Finalize via WhatsApp."}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* No-motoboy WhatsApp button */}
                  {fastModeStep === "nomotoboy" && (
                    <button
                      type="button"
                      disabled={!fastName.trim()}
                      onClick={async () => {
                        if (!fastName.trim()) { toast.error("Informe seu nome completo."); return; }
                        const supportNumber = await resolveCheckoutWhatsAppNumber();
                        if (!supportNumber) { toast.error("WhatsApp não configurado."); return; }
                        const itemsText = items.map((item) => `• ${item.quantity}x ${item.name} — ${formatCurrency(item.price * item.quantity)}`).join("\n");
                        const message =
                          `🛒 *Novo Pedido*\n\n` +
                          `👤 *Cliente:* ${fastName.trim()}\n` +
                          `📮 *CEP:* ${fastCep}\n\n` +
                          `📦 *Itens:*\n${itemsText}\n\n` +
                          `💵 *TOTAL: ${formatCurrency(total)}*\n\n` +
                          `Pode me enviar a chave PIX para pagamento?`;
                        window.open(whatsAppSendUrl(supportNumber, message), "_blank");
                      }}
                      className="mt-6 w-full h-12 rounded-2xl bg-green-500 hover:bg-green-600 text-white font-bold flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
                    >
                      <MessageCircle className="w-5 h-5" /> Finalizar via WhatsApp
                    </button>
                  )}
                </div>
              </div>

              {/* Order summary column */}
              <div className="lg:col-span-5">
                <div className="bg-card p-6 rounded-2xl shadow-sm border border-border/50 sticky top-6">
                  <h3 className="font-bold text-lg mb-4">Resumo do Pedido</h3>
                  <div className="space-y-3">
                    {items.map((item) => (
                      <div key={cartLineId(item)} className="flex items-center gap-3">
                        {item.image && <img src={item.image} alt={item.name} className="w-12 h-12 rounded-lg object-cover shrink-0" />}
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium truncate">{item.name}</p>
                          <p className="text-xs text-muted-foreground">{item.quantity}x {formatCurrency(item.price)}</p>
                        </div>
                        <p className="text-sm font-semibold shrink-0">{formatCurrency(item.price * item.quantity)}</p>
                      </div>
                    ))}
                  </div>
                  <div className="mt-4 pt-4 border-t border-border">
                    <div className="flex justify-between font-bold text-lg">
                      <span>Total</span>
                      <span className="text-primary">{formatCurrency(total)}</span>
                    </div>
                  </div>
                </div>
              </div>
            </>
          ) : (
          <>
          <div className="lg:col-span-7 space-y-8">

            {/* Personal Data */}
            <div className="bg-card p-6 rounded-2xl shadow-sm border border-border/50">
              <h2 className="text-2xl font-bold mb-6">Dados do Comprador</h2>
              <form
                id="checkout-form"
                onSubmit={(event) => {
                  flushCheckoutAutofill();
                  void handleSubmit(handlePixPayment, onInvalidCheckout)(event);
                }}
                className="space-y-4"
              >
                <Input
                  label="Nome Completo *"
                  placeholder="João da Silva"
                  {...register("name")}
                  error={errors.name?.message}
                />
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <Input
                    label="E-mail *"
                    type="email"
                    placeholder="joao@exemplo.com"
                    {...register("email")}
                    error={errors.email?.message}
                  />
                  <div className="w-full space-y-1.5">
                    <label htmlFor="checkout-phone" className="text-sm font-medium text-foreground ml-1">Telefone (WhatsApp) *</label>
                    <input
                      id="checkout-phone"
                      name="phone"
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel"
                      autoCorrect="off"
                      aria-invalid={errors.phone ? true : undefined}
                      value={phoneDisplay}
                      onChange={handlePhoneChange}
                      onBlur={(event) => syncPhoneField(event.currentTarget.value, true)}
                      placeholder="(11) 99999-9999"
                      className={`flex h-12 w-full rounded-xl border-2 border-border bg-white px-4 py-2 text-base placeholder:text-muted-foreground focus-visible:outline-none focus-visible:border-primary focus-visible:ring-4 focus-visible:ring-primary/10 transition-all duration-200 ${errors.phone ? "border-destructive" : ""}`}
                    />
                    {errors.phone && <p className="text-sm text-destructive ml-1">{errors.phone.message}</p>}
                  </div>
                </div>
                <div className="w-full space-y-1.5">
                  <label htmlFor="checkout-document" className="text-sm font-medium text-foreground ml-1">CPF *</label>
                  <input
                    id="checkout-document"
                    name="cpf"
                    type="text"
                    inputMode="numeric"
                    autoComplete="on"
                    autoCorrect="off"
                    aria-invalid={errors.document ? true : undefined}
                    value={cpfDisplay}
                    onChange={handleCPFChange}
                    onBlur={(event) => syncDocumentField(event.currentTarget.value)}
                    placeholder="000.000.000-00"
                    className={`flex h-12 w-full rounded-xl border-2 border-border bg-white px-4 py-2 text-base placeholder:text-muted-foreground focus-visible:outline-none focus-visible:border-primary focus-visible:ring-4 focus-visible:ring-primary/10 transition-all duration-200 ${errors.document ? "border-destructive" : ""}`}
                  />
                  {errors.document && <p className="text-sm text-destructive ml-1">{errors.document.message}</p>}
                </div>
              </form>
            </div>

            {/* Address */}
            <div className="bg-card p-6 rounded-2xl shadow-sm border border-border/50">
              <div className="flex items-center gap-2 mb-6">
                <MapPin className="w-5 h-5 text-primary" />
                <h2 className="text-2xl font-bold">Endereço de Entrega</h2>
              </div>
              <div className="space-y-4">
                {/* CEP */}
                <div className="w-full space-y-1.5">
                  <label htmlFor="checkout-cep" className="text-sm font-medium text-foreground ml-1">CEP *</label>
                  <div className="relative">
                    <input
                      id="checkout-cep"
                      type="text"
                      name="cep"
                      inputMode="numeric"
                      autoComplete="postal-code"
                      value={cepDisplay}
                      onChange={handleCEPChange}
                      onBlur={(event) => {
                        if (formatCEP(event.currentTarget.value) !== getValues("cep")) {
                          void applyCheckoutCep(event.currentTarget.value);
                        }
                      }}
                      placeholder="00000-000"
                      maxLength={16}
                      className={`flex h-12 w-full rounded-xl border-2 border-border bg-white px-4 py-2 text-base placeholder:text-muted-foreground focus-visible:outline-none focus-visible:border-primary focus-visible:ring-4 focus-visible:ring-primary/10 transition-all duration-200 pr-10 ${errors.cep ? "border-destructive" : ""}`}
                    />
                    {cepLoading && (
                      <Loader2 className="absolute right-3 top-1/2 -translate-y-1/2 w-5 h-5 text-primary animate-spin" />
                    )}
                  </div>
                  {errors.cep && <p className="text-sm text-destructive ml-1">{errors.cep.message}</p>}
                  <p className="text-xs text-muted-foreground ml-1">
                    Digite o CEP para preenchimento automático do endereço
                  </p>
                </div>

                {/* Street + Number */}
                <div className="grid grid-cols-3 gap-4">
                  <div className="col-span-2">
                    <Input
                      label="Rua / Logradouro *"
                      placeholder="Rua das Flores"
                      {...register("street")}
                      error={errors.street?.message}
                    />
                  </div>
                  <Input
                    label="Número *"
                    placeholder="123"
                    {...register("number")}
                    error={errors.number?.message}
                  />
                </div>

                {/* Complement + Neighborhood */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <Input
                    label="Complemento"
                    placeholder="Apto 12, Bloco B"
                    {...register("complement")}
                  />
                  <Input
                    label="Bairro *"
                    placeholder="Centro"
                    {...register("neighborhood")}
                    error={errors.neighborhood?.message}
                  />
                </div>

                {/* City + State */}
                <div className="grid grid-cols-3 gap-4">
                  <div className="col-span-2">
                    <Input
                      label="Cidade *"
                      placeholder="São Paulo"
                      {...register("city")}
                      error={errors.city?.message}
                    />
                  </div>
                  <div className="w-full space-y-1.5">
                    <label className="text-sm font-medium text-foreground ml-1">Estado *</label>
                    <select
                      {...register("state")}
                      className={`flex h-12 w-full rounded-xl border-2 border-border bg-white px-3 py-2 text-base focus-visible:outline-none focus-visible:border-primary focus-visible:ring-4 focus-visible:ring-primary/10 transition-all duration-200 cursor-pointer ${errors.state ? "border-destructive" : ""}`}
                    >
                      <option value="">UF</option>
                      {["AC","AL","AP","AM","BA","CE","DF","ES","GO","MA","MT","MS","MG","PA","PB","PR","PE","PI","RJ","RN","RS","RO","RR","SC","SP","SE","TO"].map(uf => (
                        <option key={uf} value={uf}>{uf}</option>
                      ))}
                    </select>
                    {errors.state && <p className="text-sm text-destructive ml-1">{errors.state.message}</p>}
                  </div>
                </div>
              </div>
            </div>

            {/* ── Order Bumps ── */}
            {checkoutBumps.length > 0 && (
              <div className="rounded-2xl overflow-hidden border border-amber-200 shadow-sm">
                {/* Header */}
                <div className="bg-gradient-to-r from-slate-800 to-slate-700 px-4 py-3 flex items-center gap-2">
                  <Zap className="w-4 h-4 text-amber-400 fill-amber-400 flex-shrink-0" />
                  <span className="text-white font-bold text-sm tracking-wide">Ofertas Exclusivas para Você</span>
                </div>

                <div className="bg-white divide-y divide-amber-100">
                  {checkoutOffers.map(({ bump, triggerItem, offerProduct }) => {
                    const cartItem = triggerItem;
                    const effectivePrice = offerProduct.price;
                    const unit = bump.unit || "unidade";
                    const bumpCartId = `bump_${bump.id}`;
                    const alreadyApplied = items.some((i) => i.id === bumpCartId);
                    const cartQty = cartItem.quantity ?? 1;
                    const cartCost = cartItem.price * cartQty;
                    const regularPrice = offerProduct.price;
                    const originalPrice = regularPrice;
                    const bumpImage = bump.image ?? offerProduct.image ?? undefined;
                    const discountedUnitPrice = (() => {
                      if (bump.discountType === "percent") {
                        return Math.max(0, effectivePrice * (1 - (bump.discountValue ?? 0) / 100));
                      }
                      if (bump.discountType === "fixed") {
                        return Math.max(0, effectivePrice - (bump.discountValue ?? 0));
                      }
                      if (bump.discountType === "buy_x_get_y") {
                        const bQ = bump.buyQuantity ?? 1;
                        const gQ = bump.getQuantity ?? 2;
                        return Math.max(0, (effectivePrice * bQ) / gQ);
                      }
                      return effectivePrice;
                    })();
                    const bumpProduct = { id: offerProduct.id, name: offerProduct.name, price: originalPrice, image: bumpImage };

                    function getBumpBadge(): string {
                      if (bump.discountType === "percent")       return `-${bump.discountValue ?? 0}%`;
                      if (bump.discountType === "fixed")         return `-${formatCurrency(bump.discountValue ?? 0)}`;
                      if (bump.discountType === "buy_x_get_y")  return `Leve ${bump.getQuantity ?? 2} por ${bump.buyQuantity ?? 1}`;
                      return "";
                    }

                    function handleApply(overridePrice?: number, overrideQty?: number) {
                      let price = overridePrice ?? 0;
                      let qty = overrideQty ?? 1;
                      let tierQty: number | undefined;
                      if (overridePrice === undefined) {
                        if (bump.discountType === "percent") {
                          price = Math.max(0, effectivePrice * (1 - (bump.discountValue ?? 0) / 100));
                        } else if (bump.discountType === "fixed") {
                          price = Math.max(0, effectivePrice - (bump.discountValue ?? 0));
                        } else if (bump.discountType === "buy_x_get_y") {
                          const bQ = bump.buyQuantity ?? 1;
                          const gQ = bump.getQuantity ?? 2;
                          price = Math.max(0, (effectivePrice * bQ) / gQ);
                          qty = gQ;
                        } else if (bump.discountType === "quantity_tiers" && bump.tiers?.length) {
                          const firstTier = bump.tiers[0];
                          const baseExtra = Math.max(1, firstTier.qty - 1);
                          price = firstTier.price / baseExtra;
                          qty = baseExtra;
                          tierQty = firstTier.qty;
                        }
                      }
                      if (!(price > 0) || !Number.isInteger(qty) || qty <= 0) {
                        toast.error("Essa oferta não está disponível.");
                        return;
                      }
                      addBumpItem(bump.id, cartItem.id, bumpProduct, price, qty, tierQty);
                      toast.success("Oferta adicionada!");
                    }

                    function handleRemove() {
                      removeItem(bumpCartId);
                      toast("Oferta removida.");
                    }

                    return (
                      <div key={bump.id} className="p-4">
                        {/* Title row — only for non-tier bumps */}
                        {bump.discountType !== "quantity_tiers" && (
                          <div className="flex gap-3 mb-3">
                            {bumpImage ? (
                              <img src={bumpImage} alt={offerProduct.name} className="w-14 h-14 rounded-xl object-cover border border-amber-100 flex-shrink-0" />
                            ) : (
                              <div className="w-14 h-14 rounded-xl bg-amber-50 border border-amber-100 flex items-center justify-center flex-shrink-0">
                                <Zap className="w-6 h-6 text-amber-400" />
                              </div>
                            )}
                            <div className="flex-1 min-w-0">
                              <p className="font-bold text-sm text-gray-900 leading-tight">{bump.cardTitle || bump.title}</p>
                              <p className="text-xs text-emerald-700 mt-0.5 font-medium">{offerProduct.name}</p>
                              <div className="flex items-center gap-2 mt-1 flex-wrap">
                                <span className="text-xs text-gray-400 line-through">
                                  {formatCurrency(regularPrice)}
                                </span>
                                <span className="text-sm font-bold text-emerald-700">
                                  {formatCurrency(discountedUnitPrice)}
                                </span>
                                {bump.discountType === "buy_x_get_y" && (
                                  <span className="text-[11px] font-medium text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded-full">
                                    {bump.buyQuantity ?? 1} por {bump.getQuantity ?? 2}
                                  </span>
                                )}
                              </div>
                              {bump.description && <p className="text-xs mt-0.5 line-clamp-2 text-gray-500">{bump.description}</p>}
                              {getBumpBadge() && (
                                <span className="inline-flex items-center gap-1 mt-1.5 text-[11px] bg-rose-500 text-white px-2.5 py-0.5 rounded-full font-bold">
                                  <Zap className="w-2.5 h-2.5" />{getBumpBadge()}
                                </span>
                              )}
                            </div>
                          </div>
                        )}

                        {/* Tier cards */}
                        {bump.discountType === "quantity_tiers" && bump.tiers && bump.tiers.length > 0 ? (
                          <>
                            {bump.cardTitle || bump.title ? (
                              <p className="font-bold text-sm text-gray-900 mb-2">{bump.cardTitle || bump.title}</p>
                            ) : null}
                            {bump.description && <p className="text-xs text-gray-500 mb-3">{bump.description}</p>}
                            <div className="space-y-2">
                              {bump.tiers.map((tier, ti) => {
                                // Always base from 1 main unit — we restructure cart when applying
                                const baseExtra = Math.max(1, tier.qty - 1);
                                const pricePerExtraUnit = tier.price / baseExtra;
                                // Offer total uses effectivePrice (actual sale price) to match cart subtotal
                                const offerTotal = effectivePrice + tier.price;
                                // Average price per unit = subtotal / qty (what user sees in cart)
                                const avgPricePerUnit = offerTotal / tier.qty;
                                // Savings vs original (non-sale) price × qty
                                const regularTierTotal = regularPrice * tier.qty;
                                const savings = regularTierTotal - offerTotal;

                                let discountBadge: string | null = null;
                                if (bump.discountTagType === "percent" && savings > 0) {
                                  discountBadge = `-${Math.round((savings / regularTierTotal) * 100)}%`;
                                } else if (bump.discountTagType === "fixed" && savings > 0) {
                                  discountBadge = `-${formatCurrency(savings)}`;
                                }

                                const tierImage = tier.image || bump.image || offerProduct.image;
                                const isThisTierApplied = alreadyApplied && (() => {
                                  const applied = items.find((i) => i.id === bumpCartId);
                                  if (!applied) return false;
                                  const appliedQty = (applied as { quantity?: number }).quantity ?? 0;
                                  return appliedQty === baseExtra;
                                })();

                                return (
                                  <button key={ti}
                                    disabled={alreadyApplied}
                                    onClick={() => {
                                      if (alreadyApplied) return;
                                      if (cartItem.flashOffer) return;
                                      if (!(pricePerExtraUnit > 0) || !Number.isInteger(baseExtra) || baseExtra <= 0) {
                                        toast.error("Essa oferta não está disponível.");
                                        return;
                                      }
                                      // Always restructure: set main item to qty 1, add bump for extras
                                      if (cartQty > 1) updateQuantity(cartLineId(cartItem), 1);
                                      addBumpItem(bump.id, cartItem.id, bumpProduct, pricePerExtraUnit, baseExtra, tier.qty);
                                      toast.success("Oferta adicionada!");
                                    }}
                                    className={`w-full flex items-center gap-3 p-3 rounded-xl border-2 transition-all text-left ${
                                      alreadyApplied
                                        ? isThisTierApplied
                                          ? "border-green-400 bg-green-50 cursor-default"
                                          : "border-gray-100 bg-gray-50 opacity-40 cursor-default"
                                        : "border-amber-200 bg-white hover:border-amber-400 hover:shadow-md active:scale-[.99] cursor-pointer"
                                    }`}>
                                    {/* Image with badge */}
                                    <div className="relative flex-shrink-0">
                                      {tierImage ? (
                                        <img src={tierImage} alt={`${tier.qty} ${unit}`} className="w-14 h-14 rounded-lg object-cover" />
                                      ) : (
                                        <div className="w-14 h-14 rounded-lg bg-amber-50 border border-amber-100 flex items-center justify-center">
                                          <Zap className="w-6 h-6 text-amber-400" />
                                        </div>
                                      )}
                                      {discountBadge && !alreadyApplied && (
                                        <span className="absolute -top-1.5 -right-1.5 bg-rose-500 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-full shadow-sm whitespace-nowrap">
                                          {discountBadge}
                                        </span>
                                      )}
                                    </div>
                                    {/* Info */}
                                    <div className="flex-1 min-w-0">
                                      <p className="font-bold text-sm text-gray-900 leading-tight">
                                        {tier.qty} {pluralizeUnit(unit, tier.qty)} POR
                                      </p>
                                      <p className="text-xs text-gray-400 mt-0.5">
                                        cada {unit} sai por {formatCurrency(avgPricePerUnit)}
                                      </p>
                                    </div>
                                    {/* Total price */}
                                    <div className="text-right flex-shrink-0">
                                      {isThisTierApplied ? (
                                        <span className="text-green-600 font-bold text-sm">✓ Aplicado</span>
                                      ) : (
                                        <>
                                          <p className="font-extrabold text-base text-primary leading-tight">{formatCurrency(offerTotal)}</p>
                                          <p className="text-[10px] text-gray-400 mt-0.5">pedido completo</p>
                                        </>
                                      )}
                                    </div>
                                  </button>
                                );
                              })}
                            </div>
                          </>
                        ) : bump.discountType !== "quantity_tiers" ? (
                          !alreadyApplied ? (
                            <button onClick={() => handleApply()}
                              className="w-full flex items-center justify-center gap-2 bg-amber-500 hover:bg-amber-600 active:scale-[.99] text-white font-bold text-sm px-4 py-3 rounded-xl transition-all">
                              <Zap className="w-4 h-4 fill-white" />
                              Sim! Quero aproveitar essa oferta
                            </button>
                          ) : null
                        ) : null}

                        {alreadyApplied && bump.discountType !== "quantity_tiers" && (
                          <div className="flex items-center gap-2 mt-2">
                            <div className="flex-1 flex items-center justify-center gap-2 bg-green-500 text-white font-bold text-sm px-4 py-3 rounded-xl">
                              ✓ Oferta aplicada!
                            </div>
                            <button onClick={handleRemove}
                              className="flex items-center justify-center gap-1 border border-red-300 text-red-500 hover:bg-red-50 text-xs font-semibold px-3 py-3 rounded-xl transition-all">
                              Remover
                            </button>
                          </div>
                        )}

                        {alreadyApplied && bump.discountType === "quantity_tiers" && (
                          <button onClick={handleRemove}
                            className="mt-2 w-full flex items-center justify-center gap-1 border border-red-200 text-red-400 hover:bg-red-50 text-xs font-semibold px-3 py-2 rounded-xl transition-all">
                            Remover oferta
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Shipping & Options */}
            <div className="bg-card p-6 rounded-2xl shadow-sm border border-border/50 space-y-6">
              <h2 className="text-2xl font-bold">Entrega e Opções</h2>

              <div>
                <label className="text-sm font-medium text-foreground mb-3 block">Tipo de Frete</label>
                {shippingLoading ? (
                  <div className="flex items-center gap-2 py-4 text-muted-foreground text-sm">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Carregando opções de frete...
                  </div>
                ) : shippingOptions.length === 0 ? (
                  <div className="py-4 text-muted-foreground text-sm text-center rounded-xl border-2 border-border">
                    Nenhuma opção de frete disponível no momento.
                  </div>
                ) : (
                  <div className={`grid grid-cols-1 ${shippingOptions.length > 1 ? "sm:grid-cols-2" : ""} gap-4`}>
                    {shippingOptions.map((opt) => {
                      const prazoLabel = !opt.id.startsWith("motoboy_") && carrierEstimate
                        ? `${carrierEstimate.deliveryTimeDays} dia(s) úteis`
                        : opt.description;
                      return (
                      <div
                        key={opt.id}
                        onClick={() => {
                          setSelectedShippingId(opt.id);
                          if (!opt.id.startsWith("motoboy_")) {
                            setMotoboySlotDate("");
                            setMotoboySlotTime("");
                            setMotoboyAvailableSlots([]);
                          }
                        }}
                        className={`cursor-pointer p-4 rounded-xl border-2 transition-all flex items-start gap-4 ${selectedShippingId === opt.id ? "border-primary bg-primary/5" : "border-border hover:border-primary/30"}`}
                      >
                        <div className={`mt-0.5 w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 ${selectedShippingId === opt.id ? "border-primary" : "border-muted-foreground"}`}>
                          {selectedShippingId === opt.id && <div className="w-2.5 h-2.5 bg-primary rounded-full" />}
                        </div>
                        <div>
                          <p className="font-bold text-foreground flex items-center gap-2">
                            {opt.id.startsWith("motoboy_") ? <span className="text-base">🏍️</span> : <Truck className="w-4 h-4" />}
                            {opt.name}
                            {opt.id.startsWith("motoboy_") && (
                              <span className="text-xs font-normal px-1.5 py-0.5 bg-orange-100 text-orange-700 rounded-full">
                                {opt.id === "motoboy_dist" ? "Por km" : "Seu bairro"}
                              </span>
                            )}
                          </p>
                          {prazoLabel && (
                            <p className="text-sm text-muted-foreground mt-1">{prazoLabel}</p>
                          )}
                          <p className="font-semibold text-primary mt-2">
                            {isFreeShippingEligible
                              ? "Gratis"
                              : formatCurrency(Number(opt.price))}
                          </p>
                        </div>
                      </div>
                      );
                    })}
                  </div>
                )}

                {motoboyConsultHint && (
                  <p className="text-xs text-amber-800 mt-2">
                    Motoboy acima de 200 km neste CEP — consulte pessoalmente. O frete padrão da loja continua disponível.
                  </p>
                )}

                {/* Shipping queue preview — shown for standard (non-motoboy) shipping */}
                {selectedShippingId && !selectedShippingId.startsWith("motoboy_") && queuePreview && (
                  <div className="mt-3 rounded-xl border border-orange-200 bg-orange-50 px-4 py-3">
                    <p className="font-semibold text-sm text-orange-900 flex items-center gap-2">
                      <Clock className="w-4 h-4 text-orange-600" />
                      Postagem em até {queuePreview.deadlineHours} horas
                    </p>
                    <p className="text-sm text-orange-800 mt-1">
                      Restam <strong>{queuePreview.availableSlots} de 20 vagas</strong> neste prazo. Finalize sua compra para aproveitar.
                    </p>
                    <p className="text-xs text-orange-700 mt-1">A vaga é confirmada após a aprovação do pagamento. O prazo de transporte começa depois da postagem.</p>
                  </div>
                )}

                {/* Motoboy scheduling days */}
                {selectedShippingId?.startsWith("motoboy_") && motoboyNeighborhoodId && (
                  <div className="mt-4 bg-emerald-50 border border-emerald-200 rounded-2xl p-4 space-y-4">
                    <div>
                      <p className="font-semibold text-sm text-emerald-950 flex items-center gap-2">
                        <Calendar className="w-4 h-4" /> Quando você pode receber
                      </p>
                      <p className="text-xs text-emerald-800 mt-1 leading-relaxed">
                        Não tem horário marcado. Escolha o período em que vai ter alguém em casa — o motoboy entrega dentro desse intervalo.
                      </p>
                    </div>

                    <div>
                      <label className="block text-sm font-medium text-emerald-950 mb-2">Dia</label>
                      <div className="flex gap-2 overflow-x-auto pb-2 [scrollbar-width:thin] [&::-webkit-scrollbar]:h-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-emerald-300 [&::-webkit-scrollbar-track]:rounded-full [&::-webkit-scrollbar-track]:bg-emerald-100">
                        {motoboyDeliveryDays.map((day) => {
                          const selected = motoboySlotDate === day.ymd;
                          return (
                            <button
                              key={day.ymd}
                              type="button"
                              aria-pressed={selected}
                              onClick={() => { void selectMotoboyDeliveryDay(day.ymd); }}
                              className={`shrink-0 min-w-[4.5rem] rounded-xl border-2 px-2.5 py-2 text-center transition-all ${selected ? "border-emerald-800 bg-emerald-800 text-white" : "border-emerald-600/50 bg-white text-emerald-900 hover:border-emerald-700"}`}
                            >
                              <span className={`block text-[10px] font-semibold tracking-wide ${selected ? "text-emerald-100" : "text-emerald-700"}`}>{day.weekday}</span>
                              <span className="block text-sm font-bold mt-0.5">{day.dayMonth}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {motoboySlotDate && (
                      <div>
                        <label className="block text-sm font-medium text-emerald-950 mb-2">Período com alguém em casa</label>
                        {motoboySlotLoading ? (
                          <div className="flex items-center gap-2 text-sm text-emerald-800">
                            <Loader2 className="w-4 h-4 animate-spin" /> Carregando períodos...
                          </div>
                        ) : motoboyAvailableSlots.length === 0 ? (
                          <p className="text-sm text-red-600">Nenhum período disponível nesta data. Escolha outro dia.</p>
                        ) : (
                          <div className="flex flex-col gap-2">
                            {motoboyAvailableSlots.map((slot) => (
                              <button
                                key={slot.start}
                                type="button"
                                onClick={() => {
                                  setMotoboySlotTime(slot.start);
                                  setMotoboySlotLabel(slot.label);
                                }}
                                className={`px-4 py-3 rounded-xl text-sm font-semibold border-2 text-left transition-all ${motoboySlotTime === slot.start ? "border-emerald-800 bg-emerald-800 text-white" : "border-emerald-300 bg-white text-emerald-900 hover:border-emerald-600"}`}
                              >
                                {slot.label}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {motoboySlotDate && motoboySlotTime && (
                      <p className="text-sm font-semibold text-green-700 flex items-center gap-1">
                        ✅ {new Date(motoboySlotDate + "T12:00:00").toLocaleDateString("pt-BR")} — {motoboySlotLabel || motoboySlotTime}. Alguém precisa estar em casa nesse intervalo.
                      </p>
                    )}
                  </div>
                )}
                {freeShippingMinSubtotal != null && (
                  <div className={`mt-3 rounded-xl border px-3 py-2 text-sm ${isFreeShippingEligible ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-200 bg-amber-50 text-amber-800"}`}>
                    {isFreeShippingEligible
                      ? `Frete gratis (${isMotoboySelected ? "Motoboy" : "envio padrão"}) aplicado a partir de ${formatCurrency(freeShippingMinSubtotal)}.`
                      : `Faltam ${formatCurrency(missingForFreeShipping)} para frete gratis no ${isMotoboySelected ? "Motoboy" : "envio padrão"} (a partir de ${formatCurrency(freeShippingMinSubtotal)}).`}
                  </div>
                )}
              </div>

              {/* Insurance */}
              <CheckoutInsuranceOffer
                enabled={insuranceEnabled}
                fullEnabled={insuranceFullEnabled}
                reducedEnabled={insuranceReducedEnabled}
                plan={insurancePlan}
                onChange={setInsurancePlan}
                subtotal={subtotal}
                fullAmount={insuranceFullPreview}
                reducedAmount={insuranceReducedPreview}
                keepPercent={insuranceKeepPercent}
                cashbackEnabled={insuranceCashbackEnabled}
                isLoggedIn={Boolean(getCustomerToken())}
                fullLabel={insuranceFullLabel}
                fullDescription={insuranceFullDescription}
                reducedLabel={insuranceReducedLabel}
                reducedDescription={insuranceReducedDescription}
              />
            </div>
          </div>

          {/* Right Column: Summary */}
          <div className="lg:col-span-5">
            <div className="bg-card p-6 rounded-2xl shadow-xl shadow-primary/5 border border-primary/10 sticky top-28">
              <h2 className="text-xl font-bold mb-6">Resumo do Pedido</h2>

              <div className="space-y-4 mb-6 max-h-72 overflow-y-auto pr-2">
                {items.filter((item) => !(item as { isBump?: boolean }).isBump).map((item) => {
                  const bumpItem = items.find(
                    (i) => !!(i as { isBump?: boolean }).isBump &&
                      (i as { bumpForProductId?: string }).bumpForProductId === item.id
                  );
                  const mainTotal = item.price * item.quantity;
                  const bumpTotal = bumpItem ? bumpItem.price * bumpItem.quantity : 0;
                  return (
                    <div key={cartLineId(item)} className="space-y-2 rounded-xl p-2">
                      <div className="flex gap-3 items-start">
                        <div className="w-12 h-12 rounded-lg bg-muted overflow-hidden shrink-0 border border-border">
                          <img src={(item as typeof item & { image?: string }).image} alt={item.name} className="w-full h-full object-cover" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-semibold line-clamp-1 leading-tight">{item.name}</p>
                          <div className="flex items-center gap-2 mt-1">
                            <button
                              type="button"
                              onClick={() => handleQtyDecrease(item)}
                              className="w-5 h-5 flex items-center justify-center rounded border border-border bg-white hover:bg-muted transition-colors text-foreground"
                            >
                              <Minus className="w-2.5 h-2.5" />
                            </button>
                            <span className="text-xs font-semibold w-4 text-center">{item.quantity}</span>
                            <button
                              type="button"
                              onClick={() => handleQtyIncrease(item)}
                              className="w-5 h-5 flex items-center justify-center rounded border border-border bg-white hover:bg-muted transition-colors text-foreground"
                            >
                              <Plus className="w-2.5 h-2.5" />
                            </button>
                          </div>
                        </div>
                        <div className="flex flex-col items-end gap-0.5 shrink-0">
                          <p className="font-semibold text-sm">{formatCurrency(mainTotal)}</p>
                        </div>
                      </div>

                      {bumpItem && (
                        <div className="ml-12 rounded-xl border border-emerald-200 bg-emerald-50/70 p-2.5">
                          <div className="flex gap-2.5 items-start">
                            <div className="w-10 h-10 rounded-lg bg-white overflow-hidden shrink-0 border border-emerald-100">
                              <img
                                src={(bumpItem as typeof bumpItem & { image?: string }).image ?? (item as typeof item & { image?: string }).image}
                                alt={bumpItem.name}
                                className="w-full h-full object-cover"
                              />
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-1.5 mb-0.5">
                                <span className="text-[10px] font-bold uppercase tracking-wide text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded-full">
                                  Oferta adicionada
                                </span>
                                <span className="text-[10px] font-medium text-emerald-700">
                                  Order bump
                                </span>
                              </div>
                              <p className="text-xs font-semibold line-clamp-1 leading-tight text-emerald-950">
                                {bumpItem.name}
                              </p>
                              <div className="flex items-center gap-2 mt-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (bumpItem.quantity <= 1) {
                                      removeItem(bumpItem.id);
                                      return;
                                    }
                                    updateQuantity(bumpItem.id, bumpItem.quantity - 1);
                                  }}
                                  className="w-5 h-5 flex items-center justify-center rounded border border-emerald-200 bg-white hover:bg-emerald-100 transition-colors text-emerald-700"
                                >
                                  <Minus className="w-2.5 h-2.5" />
                                </button>
                                <span className="text-xs font-semibold w-4 text-center text-emerald-900">
                                  {bumpItem.quantity}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => updateQuantity(bumpItem.id, bumpItem.quantity + 1)}
                                  className="w-5 h-5 flex items-center justify-center rounded border border-emerald-200 bg-white hover:bg-emerald-100 transition-colors text-emerald-700"
                                >
                                  <Plus className="w-2.5 h-2.5" />
                                </button>
                                <p className="text-[11px] text-emerald-700 ml-1">
                                  {formatCurrency(bumpItem.price)} cada
                                </p>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => removeItem(bumpItem.id)}
                              className="text-[10px] text-muted-foreground underline hover:text-destructive ml-1 transition-colors shrink-0"
                            >
                              remover
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {shouldBlockLanderGoldOnlyCheckout && (
                <div className="mb-4 rounded-xl border border-red-200 bg-gradient-to-r from-red-50 to-rose-50 p-3.5">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 text-red-600 mt-0.5 shrink-0" />
                    <div className="flex-1">
                      <p className="text-sm font-semibold text-red-800">Pedido Lander Gold: minimo de 5 pecas</p>
                      <p className="text-xs text-red-700 mt-1 leading-relaxed">
                        Para comprar somente Lander Gold, o minimo e de {LANDER_GOLD_MIN_QTY} pecas.
                        Faltam {missingLanderGoldQty} {missingLanderGoldQty === 1 ? "peca" : "pecas"}.
                        Se preferir, adicione qualquer produto de outra marca e o checkout sera liberado.
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="mt-3 border-red-300 text-red-700 hover:bg-red-100"
                        onClick={() => setLocation(sellerHomeHref)}
                      >
                        Voltar ao catalogo
                      </Button>
                    </div>
                  </div>
                </div>
              )}

              <div className="space-y-3 py-4 border-t border-border mb-4">
                <div className="flex justify-between text-muted-foreground">
                  <span>Subtotal</span>
                  <span>{formatCurrency(subtotal)}</span>
                </div>
                <div className="flex justify-between text-muted-foreground">
                  <span>Frete ({selectedShipping?.name ?? "—"})</span>
                  <span>{formatCurrency(shippingCost)}</span>
                </div>
                {shippingSavings > 0 && (
                  <div className="flex justify-between text-emerald-700 font-semibold">
                    <span>Economia no frete</span>
                    <span>− {formatCurrency(shippingSavings)}</span>
                  </div>
                )}
                {includeInsurance && (
                  <div className="flex justify-between text-primary font-medium">
                    <span>{insurancePlanCustomerLabel(insurancePlan, insuranceCopy)}</span>
                    <span>{formatCurrency(insuranceAmount)}</span>
                  </div>
                )}
                {appliedCoupon && (
                  <div className="flex justify-between text-green-700 font-semibold">
                    <span className="flex items-center gap-1.5">
                      <Tag className="w-3.5 h-3.5" />
                      Cupom {appliedCoupon.code}
                    </span>
                    <span>− {formatCurrency(discountAmount)}</span>
                  </div>
                )}
                {useAffiliateCredit && affiliateCreditToApply > 0 && (
                  <div className="flex justify-between text-blue-700 font-semibold">
                    <span>Saldo de comissão aplicado</span>
                    <span>− {formatCurrency(affiliateCreditToApply)}</span>
                  </div>
                )}
                {useStoreCredit && storeCreditToApply > 0 && (
                  <div className="flex justify-between text-emerald-700 font-semibold">
                    <span>Saldo da loja aplicado</span>
                    <span>− {formatCurrency(storeCreditToApply)}</span>
                  </div>
                )}
              </div>

              {/* Coupon field — hidden if bump is applied */}
              {!items.some((i) => (i as { isBump?: boolean }).isBump === true) && (
              <div className="mb-4 pb-4 border-b border-border">
                {appliedCoupon ? (
                  <div className="flex items-center justify-between bg-green-50 border border-green-200 rounded-xl px-4 py-3">
                    <div className="flex items-center gap-2 text-green-800">
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                      <div>
                        <p className="text-sm font-bold">{appliedCoupon.code}</p>
                        <p className="text-xs">
                          {appliedCoupon.discountType === "percent"
                            ? `${appliedCoupon.discountValue}% de desconto`
                            : `${formatCurrency(discountAmount)} aplicado`}
                        </p>
                        {appliedCoupon.discountType === "fixed" && discountAmount < appliedCoupon.discountValue && (
                          <p className="text-[11px] text-green-700/80">
                            Limitado ao valor dos produtos elegíveis ({formatCurrency(eligibleProductSubtotal)}).
                          </p>
                        )}
                      </div>
                    </div>
                    <button type="button" onClick={removeCoupon} className="text-green-600 hover:text-red-500 transition-colors">
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <Tag className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                      <input
                        type="text"
                        value={couponInput}
                        onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                        onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), applyCoupon())}
                        placeholder="Cupom de desconto"
                        className="w-full h-10 pl-9 pr-3 rounded-xl border-2 border-border bg-white focus:border-primary outline-none text-sm font-mono tracking-wide uppercase"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={applyCoupon}
                      disabled={couponLoading || !couponInput.trim()}
                      className="px-4 h-10 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50 hover:bg-primary/90 transition-colors flex items-center gap-1.5 shrink-0"
                    >
                      {couponLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                      Aplicar
                    </button>
                  </div>
                )}
              </div>
              )}

              {getCustomerToken() && (
                <div className="mb-4 pb-4 border-b border-border space-y-3">
                  <div>
                    <label className="flex items-center justify-between gap-3 cursor-pointer">
                      <span className="text-sm font-medium text-foreground">Usar saldo de comissão</span>
                      <input
                        type="checkbox"
                        checked={useAffiliateCredit}
                        onChange={(e) => setUseAffiliateCredit(e.target.checked)}
                        disabled={affiliateCreditLoading || affiliateCreditAvailable <= 0}
                        className="w-4 h-4"
                      />
                    </label>
                    <p className="text-xs text-muted-foreground mt-1">
                      Saldo disponível: {affiliateCreditLoading ? "carregando..." : formatCurrency(affiliateCreditAvailable)}
                    </p>
                  </div>
                  {storeCreditAvailable > 0 && (
                  <div>
                    <label className="flex items-center justify-between gap-3 cursor-pointer">
                      <span className="text-sm font-medium text-foreground">Usar saldo da loja (seguro)</span>
                      <input
                        type="checkbox"
                        checked={useStoreCredit}
                        onChange={(e) => setUseStoreCredit(e.target.checked)}
                        disabled={storeCreditLoading}
                        className="w-4 h-4"
                      />
                    </label>
                    <p className="text-xs text-muted-foreground mt-1">
                      Saldo disponível: {formatCurrency(storeCreditAvailable)}
                    </p>
                    {useStoreCredit && storeCreditToApply > 0 && (
                      <p className="text-xs text-emerald-700 mt-1">
                        Será aplicado {formatCurrency(storeCreditToApply)} neste pedido.
                      </p>
                    )}
                  </div>
                  )}
                </div>
              )}

              <div className="flex items-end justify-between mb-2">
                <span className="text-lg font-medium">Total</span>
                <div className="text-right">
                  {appliedCoupon && (
                    <p className="text-sm text-muted-foreground line-through">{formatCurrency(baseTotal)}</p>
                  )}
                  <span className="text-3xl font-bold text-primary">{formatCurrency(payableTotal)}</span>
                </div>
              </div>
              {motoboyPixSplit && paymentMethods.pix && (
                <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 space-y-1">
                  <div className="flex items-center justify-between gap-3">
                    <span>No Pix agora (só a entrega do motoboy)</span>
                    <span className="font-bold">{formatCurrency(motoboyPixSplit.pixAmount)}</span>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <span>Na entrega, quando o motoboy chegar</span>
                    <span className="font-bold">{formatCurrency(motoboyPixSplit.dueOnDelivery)}</span>
                  </div>
                </div>
              )}
              {(() => {
                const totalSavings = items.reduce((acc, item) => {
                  const reg = (item as { regularPrice?: number }).regularPrice ?? item.price;
                  return acc + Math.max(0, reg - item.price) * item.quantity;
                }, 0);
                if (totalSavings <= 0) return null;
                return (
                  <div className="flex items-center justify-end gap-1.5 mb-5">
                    <span className="inline-flex items-center gap-1.5 bg-green-50 border border-green-200 text-green-700 font-semibold text-xs px-3 py-1.5 rounded-full">
                      🎉 Você economizou {formatCurrency(totalSavings)} nessa compra!
                    </span>
                  </div>
                );
              })()}

              <div className="space-y-3">
                {paymentMethods.pix && (
                  <Button
                    type="submit"
                    form="checkout-form"
                    size="lg"
                    className="w-full text-lg bg-green-600 hover:bg-green-700 border-none shadow-lg shadow-green-500/20"
                    disabled={isLoading || shouldBlockLanderGoldOnlyCheckout}
                  >
                    {isLoading ? (
                      <span className="flex items-center gap-2">
                        <span className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                        Gerando PIX...
                      </span>
                    ) : (
                      <span className="flex items-center gap-2">
                        <QrCode className="w-5 h-5" />
                        {motoboyPixSplit ? `Pagar a entrega com PIX (${formatCurrency(motoboyPixSplit.pixAmount)})` : "Pagar com PIX"}
                      </span>
                    )}
                  </Button>
                )}

                {paymentMethods.card && (
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    className="w-full text-lg border-2 hover:bg-gray-50"
                    onClick={handleCardPayment}
                    disabled={shouldBlockLanderGoldOnlyCheckout}
                  >
                    <CreditCard className="w-5 h-5 mr-2" />
                    Pagar com Cartão
                  </Button>
                )}

                {paymentMethods.whatsapp && (
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    className="w-full text-lg border-2 border-emerald-500 text-emerald-700 hover:bg-emerald-50"
                    onClick={handleWhatsAppCheckout}
                    disabled={isLoading || isWhatsAppSubmitting || shouldBlockLanderGoldOnlyCheckout}
                  >
                    {isWhatsAppSubmitting ? (
                      <span className="flex items-center gap-2">
                        <Loader2 className="w-5 h-5 animate-spin" />
                        Enviando…
                      </span>
                    ) : (
                      <span className="flex items-center gap-2">
                        <MessageCircle className="w-5 h-5" />
                        Finalizar via WhatsApp
                      </span>
                    )}
                  </Button>
                )}

                {!paymentMethods.pix && !paymentMethods.card && !paymentMethods.whatsapp && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                    No momento, os pagamentos estão temporariamente desativados. Tente novamente em instantes.
                  </div>
                )}
                <TrustMarks className="justify-center pt-1" />
              </div>
            </div>
          </div>
          </>
          )}
        </div>
      </div>

      {/* Card Payment Modal */}
      <AnimatePresence>
        {showCardModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 bg-black/60 backdrop-blur-sm"
              onClick={() => cardModalStep !== "kyc_link" ? setShowCardModal(false) : undefined}
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="bg-card w-full max-w-lg rounded-3xl shadow-2xl relative z-10 overflow-hidden max-h-[90vh] overflow-y-auto"
            >
              {/* Header */}
              <div className={`p-6 text-white text-center ${
                cardModalStep === "card_pricing" ? "bg-orange-600"
                : cardModalStep === "kyc_notice" ? "bg-amber-600"
                : cardModalStep === "kyc_link" ? "bg-green-600"
                : (cardModalStep === "installments" && kycVerified) ? "bg-green-600"
                : "bg-primary"
              }`}>
                {cardModalStep === "card_pricing" && <CreditCard className="w-12 h-12 mx-auto mb-3 opacity-80" />}
                {cardModalStep === "kyc_notice" && <ShieldCheck className="w-12 h-12 mx-auto mb-3 opacity-80" />}
                {cardModalStep === "installments" && !kycVerified && <CreditCard className="w-12 h-12 mx-auto mb-3 opacity-80" />}
                {cardModalStep === "installments" && kycVerified && <CheckCircle2 className="w-12 h-12 mx-auto mb-3 opacity-80" />}
                {cardModalStep === "kyc_link" && <CheckCircle2 className="w-12 h-12 mx-auto mb-3 opacity-80" />}
                <h3 className="text-xl font-bold">
                  {cardModalStep === "card_pricing" && "Valor para Pagamento no Cartão"}
                  {cardModalStep === "kyc_notice" && "Verificação KYC Obrigatória"}
                  {cardModalStep === "installments" && !kycVerified && "Pagamento no Cartão"}
                  {cardModalStep === "installments" && kycVerified && "Cliente Reconhecido!"}
                  {cardModalStep === "kyc_link" && "Pedido Registrado!"}
                </h3>
                <p className="text-white/80 mt-1 text-sm">
                  {cardModalStep === "card_pricing" && "Confira o resumo antes de continuar"}
                  {cardModalStep === "kyc_notice" && "Leia com atenção antes de prosseguir"}
                  {cardModalStep === "installments" && !kycVerified && "Simule o parcelamento e finalize via WhatsApp"}
                  {cardModalStep === "installments" && kycVerified && "KYC verificado — pode prosseguir diretamente"}
                  {cardModalStep === "kyc_link" && !kycVerified && "Agora complete o KYC para finalizar sua compra"}
                  {cardModalStep === "kyc_link" && kycVerified && "A vendedora entrará em contato pelo WhatsApp"}
                </p>
              </div>

              <div className="p-6 space-y-5">
                {/* Step 0: Card Pricing */}
                {cardModalStep === "card_pricing" && (
                  <>
                    <div className="bg-orange-50 border border-orange-200 rounded-xl p-4">
                      <p className="text-sm font-bold text-orange-800 mb-1">⚠️ Preço promocional exclusivo do PIX</p>
                      <p className="text-sm text-orange-700 leading-relaxed">
                        O valor com desconto exibido na loja é válido <strong>apenas para pagamentos via PIX</strong>.
                        Para compras no cartão de crédito, é aplicado o preço original dos produtos conforme abaixo.
                      </p>
                    </div>

                    <div className="bg-muted/40 rounded-xl p-4 space-y-3">
                      <p className="text-sm font-semibold text-foreground mb-2">Resumo do seu pedido no cartão:</p>

                      <div className="flex justify-between text-sm">
                        <span className="text-muted-foreground">Produtos (preço sem promo)</span>
                        <span className="font-medium">{formatCurrency(cardSubtotal)}</span>
                      </div>

                      <div className="flex justify-between text-sm">
                        <span className="text-muted-foreground">
                          Frete{selectedShipping ? ` — ${selectedShipping.name}` : ""}
                        </span>
                        <span className="font-medium">{formatCurrency(shippingCost)}</span>
                      </div>

                      {shippingSavings > 0 && (
                        <div className="flex justify-between text-sm">
                          <span className="text-emerald-700">Economia no frete</span>
                          <span className="font-medium text-emerald-700">-{formatCurrency(shippingSavings)}</span>
                        </div>
                      )}

                      {includeInsurance && (
                        <div className="flex justify-between text-sm">
                          <span className="text-muted-foreground">{insurancePlanCustomerLabel(insurancePlan, insuranceCopy)}</span>
                          <span className="font-medium">+{formatCurrency(cardInsuranceAmount)}</span>
                        </div>
                      )}

                      {cardDiscountAmount > 0 && (
                        <div className="flex justify-between text-sm">
                          <span className="text-muted-foreground">
                            Desconto{appliedCoupon?.code ? ` (${appliedCoupon.code})` : ""}
                          </span>
                          <span className="font-medium text-green-700">-{formatCurrency(cardDiscountAmount)}</span>
                        </div>
                      )}

                      <div className="border-t border-border pt-3 flex justify-between">
                        <span className="font-bold text-foreground">Total no cartão</span>
                        <span className="font-bold text-lg text-primary">{formatCurrency(cardNetTotal)}</span>
                      </div>

                      <p className="text-xs text-muted-foreground text-center">
                        * Taxa de parcelamento: +R$100,00 para até 3x
                      </p>
                    </div>

                    <Button
                      className="w-full gap-2"
                      onClick={() => setCardModalStep(kycVerified ? "installments" : "kyc_notice")}
                    >
                      <CreditCard className="w-4 h-4" />
                      Entendi, quero prosseguir no cartão
                    </Button>
                    <Button variant="ghost" className="w-full text-sm text-muted-foreground h-8" onClick={() => setShowCardModal(false)}>
                      Cancelar
                    </Button>
                  </>
                )}

                {/* Step 1: KYC Notice */}
                {cardModalStep === "kyc_notice" && (
                  <>
                    <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
                      <p className="text-sm font-bold text-amber-800 mb-2">⚠️ O que é o KYC?</p>
                      <p className="text-sm text-amber-700 leading-relaxed">
                        Para compras no cartão de crédito, exigimos a verificação de identidade (KYC) como
                        medida de segurança contra fraudes. É um processo simples e rápido.
                      </p>
                    </div>

                    <div className="space-y-3">
                      <p className="text-sm font-semibold text-foreground">Você precisará enviar:</p>
                      <div className="space-y-2">
                        {[
                          { icon: Camera, label: "Selfie segurando o RG", desc: "Foto sua com o documento visível" },
                          { icon: IdCard, label: "Frente do RG", desc: "Foto clara do seu RG ou CNH" },
                          { icon: FileText, label: "Declaração de Titular", desc: "Assinatura digital confirming a compra" },
                        ].map(({ icon: Icon, label, desc }) => (
                          <div key={label} className="flex items-center gap-3 p-3 bg-muted/40 rounded-xl">
                            <Icon className="w-5 h-5 text-primary shrink-0" />
                            <div>
                              <p className="text-sm font-medium">{label}</p>
                              <p className="text-xs text-muted-foreground">{desc}</p>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <Button
                        variant="outline"
                        className="gap-1.5 text-sm border-primary text-primary hover:bg-primary/5"
                        onClick={() => window.open(`${BASE}/kyc`, "_blank")}
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Saiba mais
                      </Button>
                      <Button className="gap-1.5" onClick={() => setCardModalStep("installments")}>
                        <CreditCard className="w-3.5 h-3.5" />
                        Continuar
                      </Button>
                    </div>
                    <Button variant="ghost" className="w-full text-sm text-muted-foreground h-8" onClick={() => setShowCardModal(false)}>
                      Cancelar
                    </Button>
                  </>
                )}

                {/* Step 2: Installments */}
                {cardModalStep === "installments" && (
                  <>
                    {kycVerified && (
                      <div className="bg-green-50 border border-green-200 rounded-xl p-4 flex items-start gap-3">
                        <CheckCircle2 className="w-5 h-5 text-green-600 mt-0.5 shrink-0" />
                        <div>
                          <p className="text-sm font-bold text-green-800">KYC já verificado para este CPF</p>
                          <p className="text-xs text-green-700 mt-0.5">Seus documentos já foram aprovados anteriormente. Você pode prosseguir diretamente sem precisar enviar nada novamente.</p>
                        </div>
                      </div>
                    )}
                    <div className="bg-blue-50 border border-blue-200 rounded-xl p-4">
                      <p className="text-sm text-blue-900 font-semibold mb-1">Condições de parcelamento:</p>
                      <ul className="text-sm text-blue-800 space-y-1">
                        <li>• Parcelamentos em até <strong>3x</strong>: acréscimo de <strong>R$ 100,00</strong> no total</li>
                        <li>• Parcelamentos a partir de <strong>4x</strong>: necessário fazer a simulação</li>
                      </ul>
                    </div>

                    <div>
                      <label className="block text-sm font-semibold text-foreground mb-3">
                        Escolha o número de parcelas:
                      </label>
                      <select
                        className="w-full h-14 px-4 rounded-xl border-2 border-border bg-white focus:border-primary focus:ring-4 focus:ring-primary/10 text-base font-medium outline-none transition-all cursor-pointer"
                        value={installments}
                        onChange={(e) => setInstallments(Number(e.target.value))}
                      >
                        {[...Array(12)].map((_, i) => {
                          const times = i + 1;
                          const label = times <= 3 ? `${times}x (+ R$ 100,00 de taxa)` : `${times}x`;
                          return <option key={times} value={times}>{label}</option>;
                        })}
                      </select>
                    </div>

                    <div className="bg-muted/40 rounded-xl p-4 text-sm text-muted-foreground text-center">
                      Os valores exatos serão apresentados pelo nosso atendimento via WhatsApp.
                    </div>

                    <div className="flex gap-3">
                      <Button variant="ghost" className="flex-1" onClick={() => setCardModalStep(kycVerified ? "card_pricing" : "kyc_notice")}>
                        ← Voltar
                      </Button>
                      <Button className="flex-1 gap-2" onClick={finalizeCardPayment}>
                        <MessageCircle className="w-4 h-4" />
                        Simular via WhatsApp
                      </Button>
                    </div>
                  </>
                )}

                {/* Step 3: KYC Link after order creation */}
                {cardModalStep === "kyc_link" && kycVerified && (
                  <>
                    <div className="bg-green-50 border border-green-200 rounded-xl p-4 text-center space-y-1">
                      <p className="text-sm font-bold text-green-800">✅ Pedido #{kycOrderRef || kycOrderId} registrado!</p>
                      <p className="text-sm text-green-700 leading-relaxed">
                        Sua identidade já foi verificada. A vendedora vai entrar em contato pelo WhatsApp para concluir sua compra.
                      </p>
                    </div>

                    <Button
                      className="w-full gap-2 bg-green-600 hover:bg-green-700"
                      onClick={() => {
                        window.open(kycWhatsAppUrl, "_blank");
                        clearCart();
                        setShowCardModal(false);
                      }}
                    >
                      <MessageCircle className="w-4 h-4" />
                      Ir ao WhatsApp
                    </Button>
                  </>
                )}

                {cardModalStep === "kyc_link" && !kycVerified && (
                  <>
                    <div className="bg-green-50 border border-green-200 rounded-xl p-4 text-center">
                      <p className="text-sm font-bold text-green-800 mb-1">✅ Pedido #{kycOrderRef || kycOrderId} criado!</p>
                      <p className="text-sm text-green-700">
                        Agora você precisa completar o KYC para que seu pedido seja processado.
                      </p>
                    </div>

                    <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
                      <p className="text-sm font-bold text-amber-800 mb-2">⚠️ KYC é obrigatório</p>
                      <p className="text-xs text-amber-700 leading-relaxed">
                        Sem o KYC concluído, seu pedido não será aprovado. Você pode fazer agora ou
                        acessar o link depois — mas precisa completar antes da aprovação.
                      </p>
                    </div>

                    <Button
                      className="w-full gap-2 bg-primary"
                      onClick={() => {
                        const base = import.meta.env.BASE_URL.replace(/\/$/, "");
                        const kycUrl = `${window.location.origin}${base}/kyc/${kycOrderId}`;
                        window.open(kycUrl, "_blank");
                      }}
                    >
                      <ShieldCheck className="w-4 h-4" />
                      Fazer KYC Agora
                    </Button>

                    <div className="text-center">
                      <p className="text-xs text-muted-foreground mb-1">Ou salve o link para fazer depois:</p>
                      <code className="text-xs bg-muted px-2 py-1 rounded break-all">
                        {`${window.location.origin}${import.meta.env.BASE_URL.replace(/\/$/, "")}/kyc/${kycOrderId}`}
                      </code>
                    </div>

                    <Button
                      variant="outline"
                      className="w-full gap-2"
                      onClick={() => {
                        window.open(kycWhatsAppUrl, "_blank");
                        clearCart();
                        setShowCardModal(false);
                      }}
                    >
                      <MessageCircle className="w-4 h-4" />
                      Ir ao WhatsApp
                    </Button>
                  </>
                )}
              </div>
            </motion.div>
          </div>
        )}

      {whatsappModalData && (
        <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setWhatsappModalData(null)}
          />
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 20 }}
            className="bg-card w-full max-w-md rounded-3xl shadow-2xl relative z-10 p-8 text-center"
          >
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-green-100 mb-4">
              <CheckCircle2 className="w-8 h-8 text-green-600" />
            </div>
            
            <h2 className="text-2xl font-bold mb-2">Pedido #{whatsappModalData.orderRef} criado!</h2>
            <p className="text-muted-foreground mb-6">
              Seu pedido foi criado com sucesso. Agora, clique no botão abaixo para solicitar a chave PIX ao vendedor.
            </p>

            <div className="space-y-3">
              <Button
                className="w-full gap-2 bg-green-600 hover:bg-green-700 text-white"
                onClick={() => {
                  setIsOpeningWhatsApp(true);
                  window.open(whatsappModalData.url, "_blank", "noopener,noreferrer");
                  setTimeout(() => {
                    setWhatsappModalData(null);
                    setIsOpeningWhatsApp(false);
                  }, 500);
                }}
                disabled={isOpeningWhatsApp}
              >
                <MessageCircle className="w-4 h-4" />
                {isOpeningWhatsApp ? "Abrindo..." : "Solicitar PIX no WhatsApp"}
              </Button>

              <Button
                variant="ghost"
                className="w-full"
                onClick={() => setWhatsappModalData(null)}
                disabled={isOpeningWhatsApp}
              >
                Fechar
              </Button>
            </div>
          </motion.div>
        </div>
      )}
      </AnimatePresence>
    </CheckoutLayout>
  );
}
