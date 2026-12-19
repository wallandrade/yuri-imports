import { Button } from "@/components/ui/button";
import { formatCurrency } from "@/lib/utils";
import {
  approveChoice,
  conflictOrderLabel,
  conflictSellerName,
  type PaymentConflict,
} from "@/lib/duplicate-payment-warning";

export type CompareOrder = {
  orderNumber?: string | number | null;
  orderId: string;
  clientName?: string | null;
  total?: string | number | null;
  sellerName?: string | null;
  confirmedBy?: string | null;
};

function money(value: string | number | null | undefined): string {
  if (value == null || value === "") return "—";
  const number = Number(value);
  return Number.isFinite(number) ? formatCurrency(number) : String(value);
}

function Column({
  title,
  orderNumber,
  seller,
  client,
  total,
  detail,
}: {
  title: string;
  orderNumber: string;
  seller: string;
  client: string;
  total: string;
  detail: string;
}) {
  return (
    <div className="min-w-0 flex-1 rounded-xl border border-border bg-white p-3 space-y-1">
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</p>
      <p className="text-base font-bold">Pedido {orderNumber}</p>
      <p className="text-sm">Vendedora: {seller}</p>
      <p className="text-sm">Cliente: {client}</p>
      <p className="text-sm">Total: {total}</p>
      <p className="text-sm text-muted-foreground">{detail}</p>
    </div>
  );
}

/**
 * Os dois pedidos lado a lado. O admin aprova só um.
 * Se o outro já está pago, este fica segurado até ele liberar como segundo pedido.
 */
export function DuplicatePaymentCompare({
  current,
  conflicts,
  busy,
  onClose,
  onApproveOnly,
  onRelease,
}: {
  current: CompareOrder;
  conflicts: PaymentConflict[];
  busy: boolean;
  onClose: () => void;
  onApproveOnly: () => void;
  onRelease: () => void;
}) {
  const choice = approveChoice(conflicts);
  const other = conflicts[0];
  if (!other || choice === "plain") return null;
  const extra = conflicts.length - 1;
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-3 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="Pedidos do mesmo cliente"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl rounded-2xl border border-border bg-amber-50 p-4 shadow-xl space-y-3"
        onClick={(event) => event.stopPropagation()}
      >
        <div>
          <p className="text-base font-bold text-amber-950">Mesmo cliente em dois pedidos</p>
          <p className="text-sm text-amber-900">
            {choice === "hold_or_release"
              ? "O outro pedido já está pago. Este fica aguardando. A comissão continua com quem foi pago primeiro."
              : "Aprovar marca só este pedido como pago. O outro continua aguardando."}
          </p>
        </div>
        <div className="flex flex-col gap-3 sm:flex-row">
          <Column
            title="Este pedido"
            orderNumber={String(current.orderNumber ?? current.orderId)}
            seller={current.sellerName || current.confirmedBy || "vendedora"}
            client={current.clientName || "Cliente"}
            total={money(current.total)}
            detail="Pré-confirmação em análise"
          />
          <Column
            title="Outro pedido"
            orderNumber={conflictOrderLabel(other)}
            seller={conflictSellerName(other)}
            client={other.clientName || current.clientName || "Cliente"}
            total={money(other.total)}
            detail={other.state === "paid" ? "Já está pago" : "Pré-confirmado, ainda não pago"}
          />
        </div>
        {extra > 0 ? (
          <p className="text-xs text-amber-900">E mais {extra} pedido(s) do mesmo cliente.</p>
        ) : null}
        <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={onClose}>
            {choice === "hold_or_release" ? "Manter aguardando" : "Deixar os dois aguardando"}
          </Button>
          {choice === "hold_or_release" ? (
            <Button type="button" className="min-h-11" disabled={busy} onClick={onRelease}>
              É um segundo pedido de verdade
            </Button>
          ) : (
            <Button type="button" className="min-h-11" disabled={busy} onClick={onApproveOnly}>
              Aprovar só este
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
