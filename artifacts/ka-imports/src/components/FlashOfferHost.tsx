import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { toast } from "sonner";
import { formatCurrency } from "@/lib/utils";
import { useCart } from "@/store/use-cart";
import {
  claimFlashOffer,
  drawFlashOffers,
  flashOfferAllowedPath,
  flashProductStub,
  productPathForOffer,
  releaseFlashReservation,
  savePendingFlashOffer,
  type FlashOffer,
} from "@/lib/flash-offer";
import { PHARMA_COMPACT_THEME, useStoreTheme } from "@/lib/store-theme";

function formatRemaining(expiresAt: string, now: number): string {
  const left = Math.max(0, new Date(expiresAt).getTime() - now);
  const totalSeconds = Math.floor(left / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function FlashOfferHost() {
  const pharma = useStoreTheme() === PHARMA_COMPACT_THEME;
  const [location, setLocation] = useLocation();
  const addItem = useCart((state) => state.addItem);
  const removeItem = useCart((state) => state.removeItem);
  const items = useCart((state) => state.items);
  const [offers, setOffers] = useState<FlashOffer[]>([]);
  const [offerIndex, setOfferIndex] = useState(0);
  const [claiming, setClaiming] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const flashReservationIds = useRef<string[]>([]);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const allowed = flashOfferAllowedPath(location);
  const flashLine = items.find((item) => item.flashOffer && item.flashExpiresAt && item.flashReservationId);

  useEffect(() => {
    if (!allowed) {
      setOffers([]);
      setOfferIndex(0);
      return;
    }
    const timer = window.setTimeout(() => {
      void drawFlashOffers()
        .then((next) => {
          if (next.length > 0) {
            setOffers(next);
            setOfferIndex(0);
          }
        })
        .catch(() => undefined);
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [location, allowed]);

  useEffect(() => {
    const current = items
      .map((item) => item.flashReservationId)
      .filter((id): id is string => Boolean(id));
    const previous = flashReservationIds.current;
    for (const id of previous) {
      if (!current.includes(id)) void releaseFlashReservation(id);
    }
    flashReservationIds.current = current;
  }, [items]);

  useEffect(() => {
    if (!flashLine?.flashExpiresAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [flashLine?.flashExpiresAt]);

  useEffect(() => {
    if (!flashLine?.flashExpiresAt) return;
    const left = new Date(flashLine.flashExpiresAt).getTime() - Date.now();
    const timer = window.setTimeout(() => {
      removeItem(flashLine.lineKey || flashLine.id);
    }, Math.max(0, left));
    return () => window.clearTimeout(timer);
  }, [flashLine?.flashExpiresAt, flashLine?.lineKey, flashLine?.id, removeItem]);

  const offer = offers[offerIndex] ?? offers[0] ?? null;
  const carousel = offers.length > 1;

  function closeOffers() {
    setOffers([]);
    setOfferIndex(0);
  }

  function goToOffer(next: number) {
    const count = offers.length;
    const target = count < 2 ? 0 : ((next % count) + count) % count;
    setOfferIndex(target);
    const el = scrollerRef.current;
    if (el) el.scrollTo({ left: target * el.clientWidth, behavior: "smooth" });
  }

  function stepOffer(direction: -1 | 1) {
    goToOffer(offerIndex + direction);
  }

  async function acceptOffer() {
    if (!offer || claiming) return;
    if (offer.hasVariants) {
      savePendingFlashOffer(offer);
      closeOffers();
      setLocation(productPathForOffer(location, offer.productId));
      return;
    }
    setClaiming(true);
    const claimed = await claimFlashOffer(offer.campaignId, offer.productId);
    setClaiming(false);
    if (!claimed.ok) {
      toast.error(claimed.message);
      setOffers((current) => current.filter((item) => item.campaignId !== offer.campaignId));
      setOfferIndex(0);
      return;
    }
    addItem(flashProductStub(offer), {
      quantity: 1,
      unitPrice: claimed.reservation.flashPrice,
      flash: {
        reservationId: claimed.reservation.id,
        expiresAt: claimed.reservation.expiresAt,
        catalogPrice: offer.chargedPrice,
      },
    });
    setOffers((current) => current.filter((item) => item.campaignId !== offer.campaignId));
    setOfferIndex(0);
  }

  const showModal = Boolean(offer) && allowed;
  const remaining = flashLine?.flashExpiresAt ? formatRemaining(flashLine.flashExpiresAt, now) : "";

  // Cores do tema: verde da loja (pharma) ou laranja (padrão). "strong" é o tom
  // usado em fundo de botão e no preço grande; "ink" em texto pequeno.
  const accent = pharma
    ? { strong: "var(--pharma-green-strong)", ink: "var(--pharma-green-ink)", dot: "var(--pharma-green)", dotIdle: "#d4d4d4" }
    : { strong: "#ea580c", ink: "#c2410c", dot: "#ff6a00", dotIdle: "#d4d4d4" };

  useEffect(() => {
    if (!showModal) return;
    const root = document.documentElement;
    const previousRoot = root.style.overflow;
    const previousBody = document.body.style.overflow;
    root.style.overflow = "hidden";
    document.body.style.overflow = "hidden";
    returnFocusRef.current = document.activeElement as HTMLElement | null;
    window.requestAnimationFrame(() => primaryRef.current?.focus({ preventScroll: true }));
    return () => {
      root.style.overflow = previousRoot;
      document.body.style.overflow = previousBody;
      returnFocusRef.current?.focus?.({ preventScroll: true });
    };
  }, [showModal]);

  useEffect(() => {
    if (!showModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (claiming) return;
        event.preventDefault();
        closeOffers();
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>("button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])"),
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showModal, claiming]);

  // Quando a lista muda (oferta aceita ou removida), alinha o carrossel sem animação.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTo({ left: offerIndex * el.clientWidth });
  }, [offers.length]);

  function syncIndexFromScroll() {
    const el = scrollerRef.current;
    if (!el || offers.length === 0) return;
    const width = el.clientWidth || 1;
    const next = Math.min(offers.length - 1, Math.max(0, Math.round(el.scrollLeft / width)));
    setOfferIndex((current) => (current === next ? current : next));
  }

  return (
    <>
      {showModal && offer ? (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center overflow-hidden bg-black/55"
          style={{
            height: "100dvh",
            maxHeight: "100svh",
            paddingTop: "max(0.75rem, env(safe-area-inset-top))",
            paddingRight: "max(0.75rem, env(safe-area-inset-right))",
            paddingBottom: "max(0.75rem, env(safe-area-inset-bottom))",
            paddingLeft: "max(0.75rem, env(safe-area-inset-left))",
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget && !claiming) closeOffers();
          }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="flash-offer-title"
            aria-describedby="flash-offer-desc"
            className="flex max-h-full min-h-0 w-full max-w-[23.5rem] flex-col overflow-hidden rounded-[1.75rem] bg-white shadow-2xl sm:max-w-[28rem]"
          >
            <div className="shrink-0 px-2 pt-2">
              <div className="grid grid-cols-[2.75rem_minmax(0,1fr)_2.75rem] items-start">
                <span aria-hidden="true" />
                <div className="px-1 pt-2 text-center">
                  <p className="text-[11px] font-bold uppercase tracking-[0.08em] sm:text-xs" style={{ color: accent.ink }}>
                    Promoção relâmpago{carousel ? ` · ${offerIndex + 1} de ${offers.length}` : ""}
                  </p>
                  <h2 id="flash-offer-title" className="mt-0.5 text-[1.375rem] font-extrabold leading-tight tracking-tight text-neutral-950 sm:text-[1.6rem]">
                    Essa oferta é sua
                  </h2>
                </div>
                <button
                  type="button"
                  aria-label="Fechar"
                  disabled={claiming}
                  onClick={closeOffers}
                  className="flex h-11 w-11 items-center justify-center rounded-full bg-neutral-100 text-neutral-800 transition-colors hover:bg-neutral-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-900 disabled:opacity-40"
                >
                  <X className="h-5 w-5" strokeWidth={2.25} />
                </button>
              </div>
              <p id="flash-offer-desc" className="mx-auto mt-1 max-w-[18rem] px-2 pb-2 text-center text-[13px] leading-snug text-neutral-600 sm:max-w-[20rem] sm:text-sm">
                Aparece uma vez. Se aceitar, tem 1 hora para pagar no PIX ou no WhatsApp.
              </p>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 sm:px-5">
              <div className="relative">
                <div
                  ref={scrollerRef}
                  onScroll={syncIndexFromScroll}
                  className="flex min-w-0 snap-x snap-mandatory overflow-x-auto touch-pan-x [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  {offers.map((item, index) => (
                    <div
                      key={item.campaignId}
                      className="w-full shrink-0 snap-center"
                      aria-hidden={index === offerIndex ? undefined : true}
                    >
                      <div className="rounded-2xl border border-neutral-200 bg-neutral-50 px-2 pb-3 pt-2">
                        <div className="flex h-60 max-h-[36dvh] items-center justify-center overflow-hidden rounded-xl bg-white sm:h-72">
                          {item.image ? (
                            <img src={item.image} alt="" className="h-full w-full object-contain" />
                          ) : (
                            <div className="h-full w-full rounded-xl bg-neutral-100" />
                          )}
                        </div>
                        <p className="mt-2 line-clamp-2 px-1 text-center text-[15px] font-semibold leading-snug text-neutral-900 sm:text-base">{item.name}</p>
                        <p className="mt-1 text-center text-[13px] leading-none text-neutral-500 line-through">{formatCurrency(item.chargedPrice)}</p>
                        <p className="mt-1.5 text-center text-[1.85rem] font-extrabold leading-none sm:text-[2.1rem]" style={{ color: accent.strong }}>
                          {formatCurrency(item.flashPrice)}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
                {carousel ? (
                  <>
                    <button
                      type="button"
                      aria-label="Oferta anterior"
                      disabled={claiming}
                      onClick={() => stepOffer(-1)}
                      className="absolute left-1.5 top-[calc(0.5rem+min(7.5rem,18dvh))] z-10 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white shadow-md ring-1 ring-black/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-900 disabled:opacity-40 sm:top-[calc(0.5rem+min(9rem,18dvh))]"
                      style={{ color: accent.strong }}
                    >
                      <ChevronLeft className="h-5 w-5" strokeWidth={2.5} />
                    </button>
                    <button
                      type="button"
                      aria-label="Próxima oferta"
                      disabled={claiming}
                      onClick={() => stepOffer(1)}
                      className="absolute right-1.5 top-[calc(0.5rem+min(7.5rem,18dvh))] z-10 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white shadow-md ring-1 ring-black/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-900 disabled:opacity-40 sm:top-[calc(0.5rem+min(9rem,18dvh))]"
                      style={{ color: accent.strong }}
                    >
                      <ChevronRight className="h-5 w-5" strokeWidth={2.5} />
                    </button>
                  </>
                ) : null}
              </div>
              {carousel ? (
                <div className="flex items-center justify-center pt-1">
                  {offers.map((item, index) => (
                    <button
                      key={`${item.campaignId}-dot`}
                      type="button"
                      aria-label={`Oferta ${index + 1} de ${offers.length}`}
                      aria-current={index === offerIndex ? "true" : undefined}
                      onClick={() => goToOffer(index)}
                      className="flex h-9 w-7 items-center justify-center rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-neutral-900"
                    >
                      <span
                        className={`h-2 rounded-full transition-all ${index === offerIndex ? "w-5" : "w-2"}`}
                        style={{ backgroundColor: index === offerIndex ? accent.dot : accent.dotIdle }}
                      />
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <div className="shrink-0 px-3.5 pb-2 pt-2 sm:px-5 sm:pb-3">
              <button
                ref={primaryRef}
                type="button"
                disabled={claiming}
                onClick={() => void acceptOffer()}
                className="h-12 w-full rounded-full text-[19px] font-bold text-white transition-opacity hover:opacity-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-900 disabled:opacity-60 sm:h-14"
                style={{ backgroundColor: accent.strong }}
              >
                {claiming ? "Reservando..." : "Quero essa oferta"}
              </button>
              <button
                type="button"
                disabled={claiming}
                onClick={closeOffers}
                className="mt-1 h-11 w-full rounded-full text-[15px] font-medium text-neutral-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-neutral-900"
              >
                Agora não
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {flashLine && remaining ? (
        <div className="fixed bottom-4 left-1/2 z-[70] -translate-x-1/2 rounded-full bg-neutral-900 px-4 py-2 text-sm font-semibold text-white shadow-lg">
          Oferta relâmpago · {remaining}
        </div>
      ) : null}
    </>
  );
}
