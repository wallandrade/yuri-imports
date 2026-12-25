import { useEffect, useState } from "react";
import { FaWhatsapp } from "react-icons/fa";
import { GROUP_SLOTS, safeGroupInviteHref } from "@/lib/group-page";
import { applyPharmaThemeColor, STORE_THEME_COLOR_KEY } from "@/lib/store-theme";

const BASE = String(import.meta.env?.BASE_URL ?? "/").replace(/\/$/, "");
const DEFAULT_STORE_NAME = "Yury Imports";
const BUTTON_COLOR = "var(--pharma-green-strong, #16a34a)";

type GroupCard = { number: number; name: string; href: string | null };

type GroupPageState =
  | { status: "loading" }
  | { status: "ready"; logo: string | null; storeName: string; groups: GroupCard[] };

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
          groups: GROUP_SLOTS.map((slot) => ({
            number: slot.number,
            name: slot.name,
            href: safeGroupInviteHref(data?.[slot.settingKey]),
          })),
        });
      });
    return () => {
      alive = false;
    };
  }, []);

  const storeName = state.status === "ready" ? state.storeName : DEFAULT_STORE_NAME;

  useEffect(() => {
    document.title = `Grupos do WhatsApp | ${storeName}`;
  }, [storeName]);

  return (
    <main className="min-h-screen bg-gradient-to-b from-emerald-50 to-white px-4 py-10">
      <div className="mx-auto w-full max-w-3xl">
        <header className="text-center space-y-4 mb-8">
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
              Escolha um grupo do WhatsApp para receber ofertas, novidades e avisos da loja.
            </p>
          </div>
        </header>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {GROUP_SLOTS.map((slot) => {
            const group = state.status === "ready" ? state.groups[slot.number - 1] : null;
            return (
              <section
                key={slot.settingKey}
                className="bg-white border border-emerald-100 rounded-3xl p-5 shadow-md flex flex-col gap-4"
              >
                <div className="flex items-center gap-3">
                  <div
                    className="w-10 h-10 shrink-0 rounded-full flex items-center justify-center"
                    style={{ backgroundColor: BUTTON_COLOR }}
                  >
                    <FaWhatsapp className="w-6 h-6 text-white" aria-hidden="true" />
                  </div>
                  <h2 className="text-lg font-bold text-slate-900">{slot.name}</h2>
                </div>
                {state.status === "loading" ? (
                  <div className="h-12 rounded-full bg-slate-100 animate-pulse" aria-label="Carregando" />
                ) : group?.href ? (
                  <a
                    href={group.href}
                    rel="noopener noreferrer"
                    className="flex w-full items-center justify-center gap-2 rounded-full px-5 py-3 text-sm font-bold text-white shadow transition-transform hover:scale-[1.02] active:scale-[0.98]"
                    style={{ backgroundColor: BUTTON_COLOR }}
                  >
                    <FaWhatsapp className="w-5 h-5" aria-hidden="true" />
                    Entrar no grupo do WhatsApp
                  </a>
                ) : (
                  <div className="rounded-full border border-slate-200 bg-slate-50 px-5 py-3 text-center text-sm font-semibold text-slate-500">
                    Indisponível
                  </div>
                )}
              </section>
            );
          })}
        </div>

        <p className="text-center mt-10 text-slate-400 text-xs">{storeName}</p>
      </div>
    </main>
  );
}
