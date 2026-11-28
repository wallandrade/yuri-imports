import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useLocation } from "wouter";
import { Lock, Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { effectiveSiteProtected, isSitePasswordExemptPath, shouldMountStorefrontWidgets } from "@/lib/site-widget-access";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const SESSION_KEY = "ka_site_unlocked";
const PAYMENT_SESSION_KEY = "ka_payment_unlocked";

interface SiteReleaseInfo {
  message: string;
  releaseAt: string;
  serverNow: string;
}

interface IsProtectedResponse {
  site: boolean;
  payment: boolean;
  release?: SiteReleaseInfo | null;
  unavailable?: boolean;
}

const RELEASE_COUNTDOWN_CSS = `
@keyframes ka-release-flip {
  0% { transform: translateY(42%) rotateX(-68deg); opacity: 0; filter: blur(1px); }
  100% { transform: translateY(0) rotateX(0deg); opacity: 1; filter: none; }
}
.ka-release-digit {
  display: block;
  animation: ka-release-flip 0.32s cubic-bezier(0.22, 0.8, 0.3, 1);
  transform-origin: center bottom;
}
@media (prefers-reduced-motion: reduce) {
  .ka-release-digit { animation: none; }
}
`;

const releaseCardStyle: CSSProperties = {
  background: "linear-gradient(180deg, color-mix(in srgb, var(--color-primary) 24%, rgba(255,255,255,0.12)), rgba(255,255,255,0.05))",
  border: "1px solid color-mix(in srgb, var(--color-primary) 46%, rgba(255,255,255,0.32))",
  boxShadow: "inset 0 1px 0 rgba(255,255,255,0.34), 0 16px 34px rgba(0,0,0,0.28)",
  backdropFilter: "blur(16px)",
  WebkitBackdropFilter: "blur(16px)",
};

const releaseDigitStyle: CSSProperties = {
  color: "color-mix(in srgb, var(--color-primary) 20%, white)",
  textShadow: "0 0 22px color-mix(in srgb, var(--color-primary) 70%, transparent)",
};

async function fetchJsonWithTimeout<T>(url: string, init?: RequestInit, timeoutMs = 8000): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return await response.json() as T;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchProtection(): Promise<IsProtectedResponse | null> {
  try {
    return await fetchJsonWithTimeout<IsProtectedResponse>(`${BASE}/api/is-protected`, { cache: "no-store", credentials: "include" });
  } catch {
    return null;
  }
}

async function checkIsProtected(): Promise<IsProtectedResponse> {
  return await fetchProtection() ?? { site: true, payment: true, unavailable: true };
}

async function verifyPassword(type: "site" | "payment", password: string): Promise<"ok" | "no" | "unavailable"> {
  try {
    const response = await fetch(`${BASE}/api/verify-password`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, password }),
    });
    if (response.status === 429 || response.status === 503 || response.status >= 500) return "unavailable";
    const data = await response.json() as { ok?: boolean };
    return data.ok ? "ok" : "no";
  } catch {
    return "unavailable";
  }
}

function initialCountdownMs(release: SiteReleaseInfo): number {
  const releaseMs = Date.parse(release.releaseAt);
  const serverMs = Date.parse(release.serverNow);
  if (!Number.isFinite(releaseMs) || !Number.isFinite(serverMs)) return 0;
  return Math.max(0, releaseMs - serverMs);
}

function splitCountdown(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return {
    days: Math.floor(total / 86400),
    hours: Math.floor((total % 86400) / 3600),
    minutes: Math.floor((total % 3600) / 60),
    seconds: total % 60,
  };
}

function CountdownCard({ value, label }: { value: number; label: string }) {
  const text = String(value).padStart(2, "0");
  return (
    <div
      className="flex min-w-0 flex-col items-center justify-center rounded-2xl px-1.5 py-3 sm:px-3 sm:py-4"
      style={releaseCardStyle}
      aria-hidden="true"
    >
      <span
        key={text}
        className="ka-release-digit font-display text-[1.75rem] font-semibold leading-none tabular-nums min-[380px]:text-4xl sm:text-5xl"
        style={releaseDigitStyle}
      >
        {text}
      </span>
      <span className="mt-2 text-[10px] font-medium uppercase tracking-[0.14em] text-slate-300 sm:text-xs">
        {label}
      </span>
    </div>
  );
}

function ReleaseCountdown({
  release,
  onElapsed,
}: {
  release: SiteReleaseInfo;
  onElapsed: () => Promise<boolean>;
}) {
  const signature = `${release.releaseAt}|${release.serverNow}`;
  const [seenSignature, setSeenSignature] = useState(signature);
  const [remaining, setRemaining] = useState(() => initialCountdownMs(release));
  const asked = useRef(false);
  const retryTimer = useRef(0);
  if (seenSignature !== signature) {
    setSeenSignature(signature);
    setRemaining(initialCountdownMs(release));
  }

  useEffect(() => {
    const releaseMs = Date.parse(release.releaseAt);
    const serverMs = Date.parse(release.serverNow);
    if (!Number.isFinite(releaseMs) || !Number.isFinite(serverMs)) return;
    const wallStart = Date.now();
    const initialLeft = releaseMs - serverMs;
    asked.current = false;

    const tick = () => {
      const left = initialLeft - (Date.now() - wallStart);
      const next = Math.max(0, left);
      setRemaining((prev) => {
        if (next === 0) return prev === 0 ? prev : 0;
        if (Math.floor(prev / 1000) === Math.floor(next / 1000)) return prev;
        return next;
      });
      if (left <= 0 && !asked.current) {
        asked.current = true;
        void onElapsed().then((stillLocked) => {
          if (!stillLocked) return;
          retryTimer.current = window.setTimeout(() => {
            asked.current = false;
          }, 2000);
        });
      }
    };

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      asked.current = false;
      void onElapsed();
    };

    tick();
    const id = window.setInterval(tick, 250);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      window.clearTimeout(retryTimer.current);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [release.releaseAt, release.serverNow, onElapsed]);

  const parts = splitCountdown(remaining);
  const spoken = `${release.message}: ${parts.days} dias, ${parts.hours} horas, ${parts.minutes} minutos e ${parts.seconds} segundos`;

  return (
    <div className="mb-6" role="timer" aria-label={spoken}>
      <style>{RELEASE_COUNTDOWN_CSS}</style>
      <p className="mb-3 text-center text-base font-medium text-white sm:text-lg">{release.message}</p>
      <div className="grid grid-cols-2 gap-2.5 min-[420px]:grid-cols-4">
        <CountdownCard value={parts.days} label="Dias" />
        <CountdownCard value={parts.hours} label="Horas" />
        <CountdownCard value={parts.minutes} label="Minutos" />
        <CountdownCard value={parts.seconds} label="Segundos" />
      </div>
    </div>
  );
}

function PasswordScreen({
  title,
  subtitle,
  onVerify,
  release,
  onReleaseElapsed,
  checkFailed,
  onRetry,
}: {
  title: string;
  subtitle: string;
  onVerify: (pw: string) => Promise<"ok" | "no" | "unavailable">;
  release?: SiteReleaseInfo | null;
  onReleaseElapsed?: () => Promise<boolean>;
  checkFailed?: boolean;
  onRetry?: () => void;
}) {
  const [input, setInput] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState<"wrong" | "unavailable" | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim()) return;
    setLoading(true);
    const result = await onVerify(input);
    setLoading(false);
    if (result !== "ok") {
      setError(result === "unavailable" ? "unavailable" : "wrong");
      setInput("");
      setTimeout(() => setError(null), 2000);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center overflow-y-auto bg-gradient-to-br from-slate-900 to-slate-800 px-4 py-8">
      <div className="w-full max-w-md">
        <div className="mb-8 flex flex-col items-center">
          <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-primary/20">
            <Lock className="h-8 w-8 text-primary" />
          </div>
          <h1 className="text-2xl font-bold text-white">{title}</h1>
          <p className="mt-1 text-center text-sm text-slate-400">{subtitle}</p>
        </div>

        {checkFailed ? (
          <div className="mb-4 rounded-2xl bg-white/10 p-4 text-center">
            <p className="text-sm text-slate-200">Não foi possível confirmar se a loja está aberta.</p>
            <Button type="button" variant="outline" className="mt-3 h-10" onClick={onRetry}>
              Tentar de novo
            </Button>
          </div>
        ) : null}

        {release && onReleaseElapsed ? (
          <ReleaseCountdown release={release} onElapsed={onReleaseElapsed} />
        ) : null}

        <form onSubmit={handleSubmit} className="space-y-4 rounded-2xl bg-white/10 p-6 backdrop-blur">
          <div className="relative">
            <input
              type={showPw ? "text" : "password"}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Digite a senha de acesso"
              autoFocus
              className={`h-12 w-full rounded-xl border-2 bg-white/10 px-4 pr-12 text-white outline-none transition-colors placeholder:text-slate-400 ${
                error ? "border-red-500" : "border-white/20 focus:border-primary"
              }`}
            />
            <button
              type="button"
              onClick={() => setShowPw((v) => !v)}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
              aria-label={showPw ? "Ocultar senha" : "Mostrar senha"}
            >
              {showPw ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
            </button>
          </div>
          {error === "wrong" ? <p className="text-center text-sm text-red-400">Senha incorreta. Tente novamente.</p> : null}
          {error === "unavailable" ? <p className="text-center text-sm text-red-400">Não foi possível verificar agora. Tente de novo.</p> : null}
          <Button type="submit" className="h-12 w-full" disabled={!input.trim() || loading}>
            {loading ? "Verificando..." : "Acessar"}
          </Button>
        </form>
      </div>
    </div>
  );
}

const SiteWidgetAccessContext = createContext(false);

/** True só quando a vitrine está aberta (ou a rota é isenta). Widgets globais leem isto. */
export function useStorefrontWidgetsAllowed(): boolean {
  return useContext(SiteWidgetAccessContext);
}

export function SitePasswordGate({ children }: { children: ReactNode }) {
  const [location] = useLocation();

  const isExemptPath = isSitePasswordExemptPath(location);

  const [unlocked, setUnlocked] = useState(false);
  const [decision, setDecision] = useState<{
    location: string;
    site: boolean;
    failed: boolean;
    release: SiteReleaseInfo | null;
  } | null>(null);

  const protected_ = effectiveSiteProtected({
    location,
    exempt: isExemptPath,
    unlocked,
    decision,
  });
  const decisionHere = decision?.location === location ? decision : null;
  const checkFailed = Boolean(decisionHere?.failed);
  const release = decisionHere?.site ? decisionHere.release : null;

  const applyProtection = useCallback((forLocation: string, data: IsProtectedResponse | null) => {
    if (!data || data.unavailable) {
      setDecision((current) => ({
        location: forLocation,
        site: true,
        failed: true,
        release: current?.location === forLocation ? current.release : null,
      }));
      return true;
    }
    setDecision({
      location: forLocation,
      site: data.site,
      failed: false,
      release: data.site && data.release ? data.release : null,
    });
    return data.site;
  }, []);

  const handleReleaseElapsed = useCallback(async () => {
    const data = await fetchProtection();
    return applyProtection(location, data);
  }, [applyProtection, location]);

  useEffect(() => {
    if (isExemptPath || unlocked) return;
    let cancelled = false;
    fetchProtection().then((data) => {
      if (cancelled) return;
      applyProtection(location, data);
    });
    return () => { cancelled = true; };
  }, [isExemptPath, unlocked, applyProtection, location]);

  const widgetsAllowed = shouldMountStorefrontWidgets({
    location,
    sessionUnlocked: unlocked,
    siteProtected: protected_,
  });

  let body: ReactNode;
  if (unlocked || isExemptPath || protected_ === false) {
    body = children;
  } else if (protected_ === null) {
    body = (
      <div className="flex min-h-dvh items-center justify-center bg-slate-900 text-slate-300">
        <p className="text-sm">Carregando…</p>
      </div>
    );
  } else {
    body = (
      <PasswordScreen
        title="Acesso Restrito"
        subtitle="Esta loja está com acesso por senha. Insira a senha para continuar."
        release={release}
        checkFailed={checkFailed}
        onRetry={() => { void handleReleaseElapsed(); }}
        onReleaseElapsed={handleReleaseElapsed}
        onVerify={async (pw) => {
          const result = await verifyPassword("site", pw);
          if (result === "ok") {
            try { sessionStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
            setUnlocked(true);
          }
          if (result === "unavailable") {
            setDecision((current) => ({
              location,
              site: true,
              failed: true,
              release: current?.location === location ? current.release : null,
            }));
          }
          return result;
        }}
      />
    );
  }

  return (
    <SiteWidgetAccessContext.Provider value={widgetsAllowed}>
      {body}
    </SiteWidgetAccessContext.Provider>
  );
}

export function PaymentPasswordGate({ children }: { children: ReactNode }) {
  const [unlocked, setUnlocked] = useState(false);
  const [state, setState] = useState<"loading" | "open" | "locked" | "failed">("loading");

  const reload = useCallback(async () => {
    setState("loading");
    const data = await checkIsProtected();
    if (data.unavailable) {
      setState("failed");
      return;
    }
    setState(data.payment ? "locked" : "open");
  }, []);

  useEffect(() => {
    if (unlocked) {
      setState("open");
      return;
    }
    let cancelled = false;
    checkIsProtected().then((data) => {
      if (cancelled) return;
      if (data.unavailable) {
        setState("failed");
        return;
      }
      setState(data.payment ? "locked" : "open");
    });
    return () => { cancelled = true; };
  }, [unlocked]);

  if (unlocked || state === "open") return <>{children}</>;

  if (state === "loading") {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-slate-900 text-slate-300">
        <p className="text-sm">Carregando…</p>
      </div>
    );
  }

  return (
    <PasswordScreen
      title="Link de Pagamento"
      subtitle="Digite a senha para acessar a página de pagamento."
      checkFailed={state === "failed"}
      onRetry={() => { void reload(); }}
      onVerify={async (pw) => {
        const result = await verifyPassword("payment", pw);
        if (result === "ok") {
          try { sessionStorage.removeItem(PAYMENT_SESSION_KEY); } catch { /* ignore */ }
          setUnlocked(true);
        }
        if (result === "unavailable") setState("failed");
        return result;
      }}
    />
  );
}
