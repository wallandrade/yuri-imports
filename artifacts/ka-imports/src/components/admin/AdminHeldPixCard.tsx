import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { formatCurrency } from "@/lib/utils";
import { heldPixGroupView, kaProofStatementLine } from "@/lib/held-pix-card";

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
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4">
      <p className="text-xs font-semibold uppercase tracking-wide text-amber-800">PIX segurado</p>
      {loading ? (
        <p className="mt-2 text-sm text-amber-900 flex items-center gap-1.5">
          <Loader2 className="w-4 h-4 animate-spin" /> Carregando
        </p>
      ) : (
        <div className="mt-2 space-y-2">
          {items.map((item) => item.store === "ka" ? (
            <article key={item.orderId} className="rounded-lg border border-amber-200 bg-white p-3 space-y-1">
              <p className="text-sm font-semibold">
                Pedido Ka #{label(item.orderNumber, "?")} · {item.clientName || "Cliente"}
              </p>
              {kaProofStatementLine(item.statementStatus) ? (
                <p className="text-sm font-medium text-amber-900">{kaProofStatementLine(item.statementStatus)}</p>
              ) : null}
              <p className="text-sm text-amber-900 whitespace-pre-line">{item.message || "Comprovante no grupo interno."}</p>
              <p className="text-xs text-muted-foreground">
                Pedido da Ka: o pagamento se confirma no painel da Ka. Aqui você só fecha o aviso.
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                disabled={busy === item.orderId}
                onClick={() => { void dismissKa(item); }}
              >
                {busy === item.orderId ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                Fechar aviso
              </Button>
            </article>
          ) : heldPixGroupView(item) ? (
            <ProofGroupHoldArticle
              key={item.orderId}
              item={item}
              busy={busy === item.orderId}
              onConfirm={(successMessage) => { void release(item, successMessage); }}
            />
          ) : (
            <article key={item.orderId} className="rounded-lg border border-amber-200 bg-white p-3 space-y-1">
              <p className="text-sm font-semibold">
                Pedido #{label(item.orderNumber, item.orderId)} · {item.clientName || "Cliente"}
              </p>
              <p className="text-sm">
                Valor recebido: {item.amount ? formatCurrency(Number(item.amount)) : "—"}
                {item.transactionId ? ` · transação ${item.transactionId}` : ""}
              </p>
              <p className="text-sm text-amber-900">
                Outro pedido #{label(item.otherOrderNumber, item.otherOrderId || "—")} da vendedora {item.otherSellerName || "—"}.
                Este continua pendente até você liberar.
              </p>
              <Button
                type="button"
                size="sm"
                className="min-h-11"
                disabled={busy === item.orderId}
                onClick={() => { void release(item); }}
              >
                {busy === item.orderId ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                Liberar como segundo pedido
              </Button>
            </article>
          ))}
        </div>
      )}
    </div>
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
  return (
    <article
      className={`rounded-lg border bg-white p-3 space-y-1 ${warn ? "border-red-300" : "border-amber-200"}`}
    >
      <p className="text-sm font-semibold">
        Pedido #{label(item.orderNumber, item.orderId)} · {item.clientName || "Cliente"}
      </p>
      <p className={`text-sm font-medium ${warn ? "text-red-700" : "text-amber-900"}`}>{view.headline}</p>
      {item.orderTotal ? (
        <p className="text-sm">Valor do pedido: {formatCurrency(Number(item.orderTotal))}</p>
      ) : null}
      {view.senderName ? (
        <p className="text-xs text-muted-foreground">Enviado no grupo por {view.senderName}.</p>
      ) : null}
      <p className="text-xs text-muted-foreground">{view.hint}</p>
      <Button
        type="button"
        size="sm"
        variant={warn ? "outline" : "default"}
        className="min-h-11"
        disabled={busy}
        onClick={() => onConfirm(view.successToast)}
      >
        {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
        {view.buttonLabel}
      </Button>
    </article>
  );
}
