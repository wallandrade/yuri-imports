import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Loader2, RefreshCw, Wallet } from "lucide-react";
import { toast } from "sonner";
import { formatCurrency, formatDateBR } from "@/lib/utils";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type Props = {
  authHeaders: () => HeadersInit;
  onUnauthorized: () => void;
  onGoToOrder?: (orderId: string, orderCreatedAt?: string | null) => void;
};

type ReconStatus = "conferido" | "divergente" | "pendente" | "duplicado" | "parcial";

type LineView = {
  payerName: string | null;
  amountCents: number;
  postedDate: string;
  postedTime: string | null;
  source: "banco_mcp" | "group" | "ofx";
};

type ReconItem = {
  orderId: string;
  orderNumber: number | null;
  clientName: string;
  totalCents: number;
  createdAt: string;
  paymentStatus: string;
  isPixChave: boolean;
  status: ReconStatus;
  reason: string;
  line: LineView | null;
};

type Unidentified = LineView & { lineId: string };

type ReconResponse = {
  fromYmd: string;
  toYmd: string;
  items: ReconItem[];
  unidentified: Unidentified[];
  totals: {
    ordersCents: number;
    conferidoCents: number;
    pendenteCents: number;
    revisarCents: number;
    unidentifiedCents: number;
    counts: Record<ReconStatus, number> & { total: number; unidentified: number };
  };
  coverage: { lastPixDate: string | null; lastPixTime: string | null; lastStoredAt: string | null };
  linesTruncated: boolean;
  message?: string;
};

type Filter = "todos" | "pagos" | "pendentes" | "revisar" | "nao_identificados";

const STATUS_LABEL: Record<ReconStatus, string> = {
  conferido: "Conferido",
  divergente: "Divergente",
  pendente: "Pendente",
  duplicado: "Duplicado",
  parcial: "Pagamento parcial",
};

// Cores com contraste bom em fundo branco (texto 700).
const STATUS_TEXT: Record<ReconStatus, string> = {
  conferido: "text-emerald-700",
  divergente: "text-amber-700",
  pendente: "text-red-700",
  duplicado: "text-purple-700",
  parcial: "text-orange-700",
};

const STATUS_DOT: Record<ReconStatus, string> = {
  conferido: "bg-emerald-600",
  divergente: "bg-amber-500",
  pendente: "bg-red-600",
  duplicado: "bg-purple-600",
  parcial: "bg-orange-500",
};

const PAID_STATUSES = new Set(["paid", "completed"]);

function spToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function formatYmd(ymd: string | null | undefined): string {
  if (!ymd) return "—";
  const [y, m, d] = ymd.split("-");
  if (!y || !m || !d) return ymd;
  return `${d}/${m}/${y}`;
}

function money(cents: number): string {
  return formatCurrency(cents / 100);
}

function sourceLabel(source: LineView["source"]): string {
  if (source === "banco_mcp") return "Inter (Banco MCP)";
  if (source === "group") return "Extrato do grupo";
  return "OFX";
}

function lineText(line: LineView): string {
  const when = `${formatYmd(line.postedDate)}${line.postedTime ? ` ${line.postedTime}` : ""}`;
  return `Pix ${money(line.amountCents)} de ${line.payerName || "sem nome"} · ${when} · ${sourceLabel(line.source)}`;
}

function matchesFilter(item: ReconItem, filter: Filter): boolean {
  if (filter === "todos") return true;
  if (filter === "pagos") return item.status === "conferido";
  if (filter === "pendentes") return item.status === "pendente";
  if (filter === "revisar") return item.status === "divergente" || item.status === "duplicado" || item.status === "parcial";
  return false;
}

export default function AdminPixReconciliationPanel({ authHeaders, onUnauthorized, onGoToOrder }: Props) {
  const today = useMemo(() => spToday(), []);
  const [fromYmd, setFromYmd] = useState(() => addDaysYmd(spToday(), -6));
  const [toYmd, setToYmd] = useState(() => spToday());
  const [filter, setFilter] = useState<Filter>("todos");
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<ReconResponse | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(
        `${BASE}/api/admin/pix-reconciliation?from=${encodeURIComponent(fromYmd)}&to=${encodeURIComponent(toYmd)}`,
        { headers: authHeaders() },
      );
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const body = (await res.json()) as ReconResponse;
      if (!res.ok) {
        toast.error(body.message || "Erro ao carregar a conciliação PIX.");
        return;
      }
      setData(body);
    } catch {
      toast.error("Erro ao carregar a conciliação PIX.");
    } finally {
      setLoading(false);
    }
  }, [authHeaders, onUnauthorized, fromYmd, toYmd]);

  useEffect(() => {
    void load();
  }, [load]);

  const setPreset = (days: number) => {
    const to = spToday();
    setToYmd(to);
    setFromYmd(addDaysYmd(to, -(days - 1)));
  };

  const counts = data?.totals.counts;
  const chips: Array<{ key: Filter; label: string; count: number }> = [
    { key: "todos", label: "Todos", count: counts?.total ?? 0 },
    { key: "pagos", label: "Pagos", count: counts?.conferido ?? 0 },
    { key: "pendentes", label: "Pendentes", count: counts?.pendente ?? 0 },
    { key: "revisar", label: "Revisar", count: (counts?.divergente ?? 0) + (counts?.duplicado ?? 0) + (counts?.parcial ?? 0) },
    { key: "nao_identificados", label: "Não identificados", count: counts?.unidentified ?? 0 },
  ];

  const visibleItems = (data?.items ?? []).filter((item) => matchesFilter(item, filter));

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-border bg-white p-5 shadow-sm space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-primary/10 text-foreground flex items-center justify-center">
              <Wallet className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-foreground">Conciliação PIX</h2>
              <p className="text-sm text-muted-foreground">
                Cada pedido de Pix no Inter com o que o extrato mostra. Só mostra: marcar como pago continua no pedido.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3 rounded-xl border border-border px-3 py-2">
            <div className="rounded-lg bg-orange-50 px-2.5 py-1.5 text-sm font-bold text-orange-700">inter</div>
            <div>
              <p className="text-sm font-semibold text-foreground leading-tight">Banco Inter PF</p>
              <p className="text-xs text-muted-foreground">Conta principal</p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs text-muted-foreground">
            De
            <input
              type="date"
              value={fromYmd}
              max={toYmd}
              onChange={(e) => e.target.value && setFromYmd(e.target.value)}
              className="mt-1 block rounded-xl border border-border bg-white px-3 py-2 text-sm text-foreground"
            />
          </label>
          <label className="text-xs text-muted-foreground">
            Até
            <input
              type="date"
              value={toYmd}
              min={fromYmd}
              max={today}
              onChange={(e) => e.target.value && setToYmd(e.target.value)}
              className="mt-1 block rounded-xl border border-border bg-white px-3 py-2 text-sm text-foreground"
            />
          </label>
          {[
            { days: 1, label: "Hoje" },
            { days: 7, label: "7 dias" },
            { days: 30, label: "30 dias" },
          ].map((preset) => (
            <Button
              key={preset.days}
              type="button"
              variant="outline"
              size="sm"
              className="text-foreground"
              onClick={() => setPreset(preset.days)}
            >
              {preset.label}
            </Button>
          ))}
          <Button type="button" variant="outline" size="sm" className="gap-2 text-foreground" disabled={loading} onClick={() => void load()}>
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            Atualizar
          </Button>
        </div>

        {data && (
          <p className="text-xs text-muted-foreground">
            {data.coverage.lastPixDate
              ? `Último Pix lido no extrato: ${formatYmd(data.coverage.lastPixDate)}${data.coverage.lastPixTime ? ` às ${data.coverage.lastPixTime}` : ""}. Pix mais novo que isso ainda aparece como pendente.`
              : "Nenhum Pix lido no extrato ainda."}
            {data.linesTruncated ? " Período com muitos Pix: só os mais novos entraram." : ""}
          </p>
        )}

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <SummaryCard label="Total dos pedidos" cents={data?.totals.ordersCents ?? 0} count={counts?.total ?? 0} tone="text-foreground" />
          <SummaryCard label="Conferidos" cents={data?.totals.conferidoCents ?? 0} count={counts?.conferido ?? 0} tone="text-emerald-700" />
          <SummaryCard label="Pendentes" cents={data?.totals.pendenteCents ?? 0} count={counts?.pendente ?? 0} tone="text-red-700" />
          <SummaryCard
            label="Divergentes"
            cents={data?.totals.revisarCents ?? 0}
            count={(counts?.divergente ?? 0) + (counts?.duplicado ?? 0) + (counts?.parcial ?? 0)}
            tone="text-amber-700"
          />
        </div>
      </div>

      <div className="rounded-2xl border border-border bg-white p-5 shadow-sm">
        <div className="flex gap-1 overflow-x-auto pb-3 [scrollbar-width:none]" role="tablist" aria-label="Filtro da conciliação">
          {chips.map((chip) => {
            const active = filter === chip.key;
            return (
              <button
                key={chip.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(chip.key)}
                className={`shrink-0 rounded-full px-3.5 py-1.5 text-sm whitespace-nowrap transition-colors ${active ? "bg-primary text-primary-foreground font-semibold" : "text-foreground/75 hover:bg-muted hover:text-foreground"}`}
              >
                {chip.label} <span className="opacity-70">{chip.count}</span>
              </button>
            );
          })}
        </div>

        {loading && !data ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground py-8 justify-center">
            <Loader2 className="w-4 h-4 animate-spin" />
            Carregando…
          </div>
        ) : filter === "nao_identificados" ? (
          <UnidentifiedList rows={data?.unidentified ?? []} totalCents={data?.totals.unidentifiedCents ?? 0} />
        ) : visibleItems.length === 0 ? (
          <p className="text-sm text-muted-foreground py-8 text-center">Nenhum pedido aqui no período.</p>
        ) : (
          <ul className="divide-y divide-border">
            {visibleItems.map((item) => (
              <li key={item.orderId} className="flex items-start justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="font-semibold text-foreground truncate">{item.clientName || "Sem nome"}</p>
                  <p className="text-sm text-muted-foreground">
                    <button
                      type="button"
                      className="font-semibold text-foreground underline-offset-2 hover:underline"
                      onClick={() => onGoToOrder?.(item.orderId, item.createdAt)}
                    >
                      #{item.orderNumber ?? item.orderId.slice(0, 8)}
                    </button>
                    {" · "}
                    {money(item.totalCents)}
                    {" · "}
                    {formatDateBR(item.createdAt)}
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">{item.reason}</p>
                  {item.line && <p className="text-xs text-muted-foreground mt-0.5">{lineText(item.line)}</p>}
                </div>
                <div className="shrink-0 text-right">
                  <span className={`inline-flex items-center gap-1.5 text-sm font-semibold ${STATUS_TEXT[item.status]}`}>
                    <span className={`w-2 h-2 rounded-full ${STATUS_DOT[item.status]}`} aria-hidden />
                    {STATUS_LABEL[item.status]}
                  </span>
                  <p className="text-[11px] text-muted-foreground mt-1">
                    {PAID_STATUSES.has(item.paymentStatus) ? "Pedido pago" : "Pedido não pago"}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function SummaryCard({ label, cents, count, tone }: { label: string; cents: number; count: number; tone: string }) {
  return (
    <div className="rounded-xl border border-border bg-muted/30 p-4">
      <p className="text-xs font-semibold text-muted-foreground">{label}</p>
      <p className={`text-xl sm:text-2xl font-bold mt-1 ${tone}`}>{money(cents)}</p>
      <p className="text-xs text-muted-foreground mt-0.5">{count} pedido(s)</p>
    </div>
  );
}

function UnidentifiedList({ rows, totalCents }: { rows: Unidentified[]; totalCents: number }) {
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground py-8 text-center">Nenhum Pix sem pedido no período.</p>;
  }
  return (
    <div>
      <p className="text-xs text-muted-foreground pb-2">
        Pix que caíram no Inter sem pedido da loja ligado ({money(totalCents)}). Ficam de fora os de centavos ímpares e os de
        valor de pedido da Ka, que são da Ka. Pode ter Pix pessoal no meio.
      </p>
      <ul className="divide-y divide-border">
        {rows.map((row) => (
          <li key={row.lineId} className="flex items-start justify-between gap-3 py-3">
            <div className="min-w-0">
              <p className="font-semibold text-foreground truncate">{row.payerName || "Sem nome no extrato"}</p>
              <p className="text-sm text-muted-foreground">
                {formatYmd(row.postedDate)}
                {row.postedTime ? ` ${row.postedTime}` : ""} · {sourceLabel(row.source)}
              </p>
            </div>
            <div className="shrink-0 text-right">
              <p className="font-semibold text-foreground">{money(row.amountCents)}</p>
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-blue-700">
                <span className="w-2 h-2 rounded-full bg-blue-600" aria-hidden />
                Não identificado
              </span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
