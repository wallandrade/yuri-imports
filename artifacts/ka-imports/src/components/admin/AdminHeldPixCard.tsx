import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Info, Loader2, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn, formatCurrency } from "@/lib/utils";
import { heldPixGroupView, holdDateRows, kaProofStatementLine, splitHoldMessage } from "@/lib/held-pix-card";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type HeldPixItem = {
  orderId: string;
  /** "ka" = comprovante de pedido da Ka no grupo interno: aqui só se fecha o aviso. */
  store?: "yuri" | "ka";
  orderNumber?: string | number | null;
  clientName?: string | null;
  sellerName?: string | null;
  amount?: string | null;
  transactionId?: string | null;
  otherOrderNumber?: string | null;
  otherOrderId?: string | null;
  otherSellerName?: string | null;
  message?: string | null;
  /** "pix" = 2º pedido do mesmo cliente; "whatsapp_group" = comprovante do grupo interno. */
  source?: string | null;
  orderStatus?: string | null;
  orderTotal?: string | null;
  /** Conferência com extrato do comprovante do grupo: "matched", "needs_review" ou null. */
  statementStatus?: string | null;
  /** Quando o pedido foi feito (ISO). */
  orderCreatedAt?: string | null;
  /** Dia do Pix na linha do extrato que confirmou ("AAAA-MM-DD", dia do banco). */
  statementPostedDate?: string | null;
  /** Hora dessa linha ("HH:MM"), quando o extrato traz hora. */
  statementPostedTime?: string | null;
  /** Quando o aviso foi criado (ISO). */
  createdAt?: string | null;
};

function label(value: string | number | null | undefined, fallback: string): string {
  const text = String(value ?? "").trim();
  return text || fallback;
}

export function AdminHeldPixCard({
  headers,
  onUnauthorized,
  reloadToken = 0,
}: {
  headers: () => Record<string, string>;
  onUnauthorized: () => void;
  reloadToken?: number;
}) {
  const [items, setItems] = useState<HeldPixItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${BASE}/api/admin/orders/payment-holds`, { headers: headers() });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      if (!res.ok) return;
      const data = await res.json() as { items?: HeldPixItem[] };
      setItems(data.items || []);
    } catch {
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [headers, onUnauthorized]);

  useEffect(() => {
    void load();
  }, [load, reloadToken]);

  const release = async (item: HeldPixItem, successMessage = "PIX liberado. O pedido ficou pago.") => {
    setBusy(item.orderId);
    try {
      const res = await fetch(`${BASE}/api/admin/orders/${item.orderId}/status`, {
        method: "PATCH",
        headers: headers(),
        body: JSON.stringify({ status: "paid", releaseLegitimate: true }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({})) as { message?: string };
      if (!res.ok) {
        toast.error(data.message || "Não foi possível liberar o PIX.");
        return;
      }
      toast.success(successMessage);
      await load();
    } catch {
      toast.error("Não foi possível liberar o PIX.");
    } finally {
      setBusy(null);
    }
  };

  const dismissKa = async (item: HeldPixItem) => {
    setBusy(item.orderId);
    try {
      const res = await fetch(`${BASE}/api/admin/orders/payment-holds/ka/dismiss`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ orderRef: item.orderId }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({})) as { message?: string };
      if (!res.ok) {
        toast.error(data.message || "Não foi possível fechar o aviso.");
        return;
      }
      toast.success("Aviso da Ka fechado. Nada foi marcado como pago.");
      await load();
    } catch {
      toast.error("Não foi possível fechar o aviso.");
    } finally {
      setBusy(null);
    }
  };

  if (!loading && items.length === 0) return null;

  return (
    <section className="rounded-2xl border border-amber-200 bg-amber-50/70 p-3 sm:p-4">
      <div className="flex items-center justify-between gap-2 px-1">
        <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-amber-900">
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-amber-100 text-amber-800">
            <ShieldAlert className="h-4 w-4" aria-hidden="true" />
          </span>
          PIX segurado
        </p>
        {!loading ? (
          <span className="rounded-full bg-amber-200/80 px-2 py-0.5 text-[11px] font-bold text-amber-900">
            {items.length}
          </span>
        ) : null}
      </div>
      {loading ? (
        <p className="mt-3 px-1 text-sm text-amber-900 flex items-center gap-1.5">
          <Loader2 className="w-4 h-4 animate-spin" /> Carregando
        </p>
      ) : (
        <div className="mt-3 space-y-3">
          {items.map((item) => item.store === "ka" ? (
            <KaHoldArticle
              key={item.orderId}
              item={item}
              busy={busy === item.orderId}
              onDismiss={() => { void dismissKa(item); }}
            />
          ) : heldPixGroupView(item) ? (
            <ProofGroupHoldArticle
              key={item.orderId}
              item={item}
              busy={busy === item.orderId}
              onConfirm={(successMessage) => { void release(item, successMessage); }}
            />
          ) : (
            <HoldShell
              key={item.orderId}
              tone="warn"
              badge="2º pedido do cliente"
              title={<HoldTitle prefix={`Pedido #${label(item.orderNumber, item.orderId)}`} name={item.clientName || "Cliente"} />}
            >
              <HoldDetails
                rows={[
                  { label: "Valor recebido", value: item.amount ? formatCurrency(Number(item.amount)) : "—" },
                  ...holdDateRows(item),
                  ...(item.transactionId ? [{ label: "transação", value: item.transactionId, mono: true }] : []),
                ]}
              />
              <p className="text-sm leading-relaxed text-slate-700">
                Outro pedido #{label(item.otherOrderNumber, item.otherOrderId || "—")} da vendedora {item.otherSellerName || "—"}.
                Este continua pendente até você liberar.
              </p>
              <HoldActions>
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11 w-full sm:w-auto"
                  disabled={busy === item.orderId}
                  onClick={() => { void release(item); }}
                >
                  {busy === item.orderId ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                  Liberar como segundo pedido
                </Button>
              </HoldActions>
            </HoldShell>
          ))}
        </div>
      )}
    </section>
  );
}

type HoldTone = "danger" | "warn" | "success" | "info";

const TONE_CLASSES: Record<HoldTone, { accent: string; badge: string; text: string }> = {
  danger: { accent: "bg-red-500", badge: "bg-red-50 text-red-700 ring-red-200", text: "text-red-700" },
  warn: { accent: "bg-amber-400", badge: "bg-amber-50 text-amber-800 ring-amber-200", text: "text-amber-900" },
  success: { accent: "bg-emerald-500", badge: "bg-emerald-50 text-emerald-800 ring-emerald-200", text: "text-emerald-800" },
  info: { accent: "bg-sky-400", badge: "bg-sky-50 text-sky-800 ring-sky-200", text: "text-sky-900" },
};

/** Moldura comum: faixa de cor, selo de status e título. Só visual. */
function HoldShell({
  tone,
  badge,
  title,
  children,
}: {
  tone: HoldTone;
  badge: string;
  title: ReactNode;
  children: ReactNode;
}) {
  const classes = TONE_CLASSES[tone];
  return (
    <article className="flex overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
      <span className={cn("w-1 shrink-0", classes.accent)} aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-3 p-3 sm:p-4">
        <div className="space-y-1.5">
          <span className={cn("inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ring-1 ring-inset", classes.badge)}>
            {badge}
          </span>
          {title}
        </div>
        {children}
      </div>
    </article>
  );
}

function HoldTitle({ prefix, name }: { prefix: string; name: string }) {
  return (
    <p className="text-[15px] leading-snug text-slate-900">
      <span className="font-semibold">{prefix}</span>
      <span className="text-slate-400"> · </span>
      <span className="font-medium text-slate-700 break-words">{name}</span>
    </p>
  );
}

function HoldHighlight({ tone, children }: { tone: HoldTone; children: ReactNode }) {
  return <p className={cn("text-sm font-semibold leading-snug", TONE_CLASSES[tone].text)}>{children}</p>;
}

type DetailRow = { label: string; value: ReactNode; mono?: boolean };

/** Dados técnicos em linhas com rótulo, pra bater o olho. */
function HoldDetails({ rows }: { rows: DetailRow[] }) {
  if (rows.length === 0) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1.5 rounded-lg border border-slate-100 bg-slate-50 px-3 py-2.5 text-xs">
      {rows.map((row) => (
        <div key={row.label} className="contents">
          <dt className="font-medium uppercase tracking-wide text-[10px] text-slate-500">{row.label}</dt>
          <dd className={cn("min-w-0 break-all text-slate-800", row.mono ? "font-mono text-[12px]" : "text-[13px] font-medium")}>
            {row.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function HoldNote({ children }: { children: ReactNode }) {
  return (
    <p className="flex gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs leading-relaxed text-slate-600">
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

function HoldActions({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center">{children}</div>;
}

/** Corpo da mensagem do servidor: frase + dados técnicos, ou inteira se fugir do formato. */
function HoldMessage({ message }: { message: string }) {
  const parts = splitHoldMessage(message);
  if (!parts) {
    return <p className="text-sm leading-relaxed text-slate-700 whitespace-pre-line">{message}</p>;
  }
  return (
    <>
      <p className="text-sm leading-relaxed text-slate-700 whitespace-pre-line">{parts.text}</p>
      <HoldDetails
        rows={[
          { label: "Hash", value: parts.hash, mono: true },
          {
            label: "Remetente",
            value: (
              <>
                {parts.senderName}{" "}
                <span className="font-mono text-[12px] font-normal text-slate-500">({parts.senderPhone})</span>
              </>
            ),
          },
          { label: "Mensagem", value: parts.messageId, mono: true },
        ]}
      />
    </>
  );
}

function kaTone(item: HeldPixItem): { tone: HoldTone; badge: string } {
  const status = String(item.statementStatus ?? "").trim();
  if (/^Comprovante duplicado/i.test(String(item.message ?? "").trim())) return { tone: "danger", badge: "Comprovante repetido" };
  if (status === "matched") return { tone: "success", badge: "Extrato confirmou" };
  if (status === "needs_review") return { tone: "warn", badge: "Extrato não confirmou" };
  return { tone: "info", badge: "Comprovante da Ka" };
}

/** Pedido da Ka no grupo interno: aqui só se fecha o aviso. */
function KaHoldArticle({
  item,
  busy,
  onDismiss,
}: {
  item: HeldPixItem;
  busy: boolean;
  onDismiss: () => void;
}) {
  const { tone, badge } = kaTone(item);
  const statementLine = kaProofStatementLine(item.statementStatus);
  const dateRows = holdDateRows(item);
  return (
    <HoldShell
      tone={tone}
      badge={badge}
      title={<HoldTitle prefix={`Pedido Ka #${label(item.orderNumber, "?")}`} name={item.clientName || "Cliente"} />}
    >
      {statementLine ? <HoldHighlight tone={tone}>{statementLine}</HoldHighlight> : null}
      <HoldDetails rows={dateRows} />
      <HoldMessage message={item.message || "Comprovante no grupo interno."} />
      <HoldNote>Pedido da Ka: o pagamento se confirma no painel da Ka. Aqui você só fecha o aviso.</HoldNote>
      <HoldActions>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 w-full sm:w-auto border-slate-300 text-slate-800 hover:bg-slate-50 hover:border-slate-400"
          disabled={busy}
          onClick={onDismiss}
        >
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
          Fechar aviso
        </Button>
      </HoldActions>
    </HoldShell>
  );
}

/**
 * Comprovante mandado no grupo interno do WhatsApp. O sistema não lê a foto,
 * então não há valor recebido: o card mostra o total do pedido pra conferir
 * no extrato. O botão faz o mesmo que o do 2º pedido (marca pago).
 */
function ProofGroupHoldArticle({
  item,
  busy,
  onConfirm,
}: {
  item: HeldPixItem;
  busy: boolean;
  onConfirm: (successMessage: string) => void;
}) {
  const view = heldPixGroupView(item);
  if (!view) return null;
  const warn = view.kind !== "group_pending";
  const statement = String(item.statementStatus ?? "").trim();
  const tone: HoldTone = warn ? "danger" : statement === "matched" ? "success" : "warn";
  const detailRows: DetailRow[] = [
    ...(item.orderTotal ? [{ label: "Valor do pedido", value: formatCurrency(Number(item.orderTotal)) }] : []),
    ...holdDateRows(item),
    ...(view.senderName ? [{ label: "Enviado no grupo por", value: view.senderName }] : []),
  ];
  const badge = view.kind === "group_duplicate"
    ? "Comprovante repetido"
    : view.kind === "group_not_awaiting"
      ? "Pedido não aguarda pagamento"
      : statement === "matched"
        ? "Extrato confirmou"
        : statement === "needs_review"
          ? "Extrato não confirmou"
          : "Aguardando conferência";
  return (
    <HoldShell
      tone={tone}
      badge={badge}
      title={<HoldTitle prefix={`Pedido #${label(item.orderNumber, item.orderId)}`} name={item.clientName || "Cliente"} />}
    >
      <HoldHighlight tone={tone}>{view.headline}</HoldHighlight>
      <HoldDetails rows={detailRows} />
      <HoldNote>{view.hint}</HoldNote>
      <HoldActions>
        <Button
          type="button"
          size="sm"
          variant={warn ? "outline" : "default"}
          className={cn(
            "min-h-11 w-full sm:w-auto",
            warn ? "border-red-300 text-red-700 hover:bg-red-50 hover:border-red-400" : "",
          )}
          disabled={busy}
          onClick={() => onConfirm(view.successToast)}
        >
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
          {view.buttonLabel}
        </Button>
      </HoldActions>
    </HoldShell>
  );
}
