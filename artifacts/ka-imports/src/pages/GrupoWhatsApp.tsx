import { useEffect, useState } from "react";
import { FaWhatsapp } from "react-icons/fa";
import { GROUP_INVITE_SETTING_KEY, safeGroupInviteHref } from "@/lib/group-page";
import { applyPharmaThemeColor, STORE_THEME_COLOR_KEY } from "@/lib/store-theme";

const BASE = String(import.meta.env?.BASE_URL ?? "/").replace(/\/$/, "");
const DEFAULT_STORE_NAME = "Yury Imports";
const BUTTON_COLOR = "var(--pharma-green-strong, #16a34a)";

type GroupPageState =
  | { status: "loading" }
  | { status: "ready"; logo: string | null; storeName: string; inviteHref: string | null };

export default function GrupoWhatsApp() {
  const [state, setState] = useState<GroupPageState>({ status: "loading" });

  useEffect(() => {
    let alive = true;
    fetch(`${BASE}/api/settings`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : {}))
      .catch(() => ({}))
      .then((data: Record<string, string>) => {
        if (!alive) return;
        applyPharmaThemeColor(data?.[STORE_THEME_COLOR_KEY]);
        setState({
          status: "ready",
          logo: String(data?.logo ?? "").trim() || null,
          storeName: String(data?.site_name ?? "").trim() || DEFAULT_STORE_NAME,
          inviteHref: safeGroupInviteHref(data?.[GROUP_INVITE_SETTING_KEY]),
        });
      });
    return () => {
      alive = false;
    };
  }, []);

  const storeName = state.status === "ready" ? state.storeName : DEFAULT_STORE_NAME;

  useEffect(() => {
    document.title = `Grupo do WhatsApp | ${storeName}`;
  }, [storeName]);

  return (
    <main className="min-h-screen bg-gradient-to-b from-emerald-50 to-white flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-md">
        <div className="bg-white border border-emerald-100 rounded-3xl p-8 shadow-xl text-center space-y-6">
          <div className="flex justify-center">
            {state.status === "ready" && state.logo ? (
              <img src={state.logo} alt={storeName} className="h-20 max-w-[220px] w-auto object-contain" />
            ) : (
              <div
                className="w-20 h-20 rounded-full flex items-center justify-center shadow-lg"
                style={{ backgroundColor: BUTTON_COLOR }}
              >
                <FaWhatsapp className="w-11 h-11 text-white" aria-hidden="true" />
              </div>
            )}
          </div>

          <div className="space-y-2">
            <h1 className="text-2xl font-bold text-slate-900">{storeName}</h1>
            <p className="text-slate-600 text-sm leading-relaxed">
              Entre no nosso grupo do WhatsApp para receber ofertas, novidades e avisos da loja.
            </p>
          </div>

          {state.status === "loading" ? (
            <div className="h-14 rounded-full bg-slate-100 animate-pulse" aria-label="Carregando" />
          ) : state.inviteHref ? (
            <a
              href={state.inviteHref}
              rel="noopener noreferrer"
              className="flex w-full items-center justify-center gap-3 rounded-full px-6 py-4 text-base font-bold text-white shadow-lg transition-transform hover:scale-[1.02] active:scale-[0.98]"
              style={{ backgroundColor: BUTTON_COLOR }}
            >
              <FaWhatsapp className="w-6 h-6" aria-hidden="true" />
              Entrar no grupo do WhatsApp
            </a>
          ) : (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-4 text-sm text-amber-900">
              <p className="font-semibold">Grupo indisponível no momento</p>
              <p className="mt-1">Estamos preparando um novo grupo. Volte aqui daqui a pouco.</p>
            </div>
          )}
        </div>

        <p className="text-center mt-8 text-slate-400 text-xs">{storeName}</p>
      </div>
    </main>
  );
}
