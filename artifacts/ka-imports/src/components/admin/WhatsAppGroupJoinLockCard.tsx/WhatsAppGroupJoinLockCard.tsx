import { useCallback, useEffect, useState } from "react";
import { Loader2, Lock, LockOpen } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

function authHeaders(): Record<string, string> {
  const token = sessionStorage.getItem("adminToken") || localStorage.getItem("adminToken") || "";
  return token
    ? { "Content-Type": "application/json", Authorization: `Bearer ${token}` }
    : { "Content-Type": "application/json" };
}

type GroupRow = { number: number; open: boolean; memberCount: number | null };

export default function WhatsAppGroupJoinLockCard() {
  const [rows, setRows] = useState<GroupRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${BASE}/api/admin/settings`, { headers: authHeaders() });
      const data = (res.ok ? await res.json() : {}) as Record<string, string>;
      setRows(
        Array.from({ length: 8 }, (_, i) => {
          const n = i + 1;
          const count = Number(String(data[`whatsapp_group_member_count_${n}`] ?? "").trim());
          return {
            number: n,
            open: String(data[`whatsapp_group_join_open_${n}`] ?? "").trim() === "1",
            memberCount: Number.isFinite(count) && count > 0 ? Math.round(count) : null,
          };
        }),
      );
    } catch {
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function toggle(row: GroupRow) {
    const next = !row.open;
    setSaving(row.number);
    try {
      const res = await fetch(`${BASE}/api/admin/settings/whatsapp_group_join_open_${row.number}`, {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({ value: next ? "1" : "0" }),
      });
      if (!res.ok) throw new Error("save_failed");
      setRows((prev) => prev.map((r) => (r.number === row.number ? { ...r, open: next } : r)));
      toast.success(next ? `Grupo ${row.number} liberado na página.` : `Grupo ${row.number} trancado na página.`);
    } catch {
      toast.error("Não foi possível salvar. Tente de novo.");
    } finally {
      setSaving(null);
    }
  }

  return (
    <section className="rounded-2xl border bg-card p-5 space-y-4">
      <div>
        <h3 className="text-base font-bold">Botões da página de grupos (/grupos)</h3>
        <p className="text-sm text-muted-foreground mt-1">
          Todo grupo começa trancado: na página aparece “Trancado” e ninguém entra. Libere só os grupos que podem
          receber gente. O link e a contagem de membros continuam se atualizando sozinhos a cada 30 minutos, mesmo
          com o botão trancado.
        </p>
      </div>
      {loading ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" /> Carregando…
        </p>
      ) : (
        <ul className="divide-y">
          {rows.map((row) => (
            <li key={row.number} className="flex items-center justify-between gap-3 py-3">
              <div>
                <p className="text-sm font-semibold">Grupo {row.number}</p>
                <p className="text-xs text-muted-foreground">
                  {row.memberCount != null ? `${row.memberCount} membros` : "sem contagem ainda"} · {" "}
                  {row.open ? "botão liberado" : "botão trancado"}
                </p>
              </div>
              <Button
                type="button"
                variant={row.open ? "outline" : "default"}
                disabled={saving === row.number}
                onClick={() => void toggle(row)}
              >
                {saving === row.number ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : row.open ? (
                  <Lock className="w-4 h-4" />
                ) : (
                  <LockOpen className="w-4 h-4" />
                )}
                <span className="ml-2">{row.open ? "Trancar" : "Liberar"}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
