import { useCallback, useEffect, useState } from "react";
import { Loader2, Lock, LockOpen } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { safeGroupInviteHref } from "@/lib/group-page";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

function authHeaders(): Record<string, string> {
  const token = sessionStorage.getItem("adminToken") || localStorage.getItem("adminToken") || "";
  return token
    ? { "Content-Type": "application/json", Authorization: `Bearer ${token}` }
    : { "Content-Type": "application/json" };
}

type GroupRow = {
  number: number;
  open: boolean;
  memberCount: number | null;
  link: string;
  manual: boolean;
};

async function putSetting(key: string, value: string): Promise<void> {
  const res = await fetch(`${BASE}/api/admin/settings/${key}`, {
    method: "PUT",
    headers: authHeaders(),
    body: JSON.stringify({ value }),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(data.message || "save_failed");
  }
}

function GroupLinkEditor({
  row,
  busy,
  onSaved,
  onAutomatic,
}: {
  row: GroupRow;
  busy: boolean;
  onSaved: (link: string) => Promise<void>;
  onAutomatic: () => Promise<void>;
}) {
  const [link, setLink] = useState(row.link);
  // Enquanto a pessoa não mexeu no campo, ele acompanha o valor salvo.
  const [edited, setEdited] = useState(false);

  useEffect(() => {
    if (!edited) setLink(row.link);
  }, [row.link, edited]);

  const trimmed = link.trim();
  const normalized = trimmed ? safeGroupInviteHref(trimmed) : null;
  const invalid = trimmed !== "" && normalized === null;
  const unchanged = normalized === row.link;

  async function save() {
    if (!normalized) return;
    try {
      await onSaved(normalized);
    } catch {
      return; // o aviso de erro já apareceu; o texto digitado fica no campo
    }
    setLink(normalized);
    setEdited(false);
  }

  return (
    <div className="space-y-1">
      <div className="flex flex-col sm:flex-row gap-2">
        <input
          type="url"
          aria-label={`Link do Grupo ${row.number}`}
          value={link}
          onChange={(event) => {
            setEdited(true);
            setLink(event.target.value);
          }}
          placeholder="https://chat.whatsapp.com/..."
          className="h-10 w-full px-3 rounded-xl border-2 border-border outline-none focus:border-primary text-sm"
          disabled={busy}
        />
        <Button type="button" onClick={() => void save()} disabled={busy || !normalized || unchanged}>
          Salvar link
        </Button>
      </div>
      {invalid && (
        <p className="text-xs text-red-600">Cole um convite do WhatsApp, como https://chat.whatsapp.com/AbCdEf123456.</p>
      )}
      <p className="text-xs text-muted-foreground">
        {row.manual ? (
          <>
            Link manual: a atualização automática não troca este link.{" "}
            <button
              type="button"
              className="font-semibold text-primary underline-offset-2 hover:underline disabled:opacity-50"
              disabled={busy}
              onClick={() => {
                setEdited(false);
                void onAutomatic();
              }}
            >
              Voltar ao automático
            </button>
          </>
        ) : (
          "Link automático: atualiza sozinho a cada 30 minutos."
        )}
      </p>
    </div>
  );
}

export default function WhatsAppGroupJoinLockCard() {
  const [rows, setRows] = useState<GroupRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<number | null>(null);
  // Sem ler as configurações, a tela não sabe quais links existem: não mostra os grupos
  // para ninguém salvar por cima de um link bom sem ver.
  const [loadFailed, setLoadFailed] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const res = await fetch(`${BASE}/api/admin/settings`, { headers: authHeaders() });
      if (!res.ok) throw new Error("load_failed");
      const data = (await res.json()) as Record<string, string>;
      setRows(
        Array.from({ length: 8 }, (_, i) => {
          const n = i + 1;
          const count = Number(String(data[`whatsapp_group_member_count_${n}`] ?? "").trim());
          return {
            number: n,
            open: String(data[`whatsapp_group_join_open_${n}`] ?? "").trim() === "1",
            memberCount: Number.isFinite(count) && count > 0 ? Math.round(count) : null,
            link: safeGroupInviteHref(data[`whatsapp_group_invite_url_${n}`]) ?? "",
            manual: String(data[`whatsapp_group_invite_manual_${n}`] ?? "").trim() === "1",
          };
        }),
      );
    } catch {
      setRows([]);
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function patch(number: number, changes: Partial<GroupRow>) {
    setRows((prev) => prev.map((r) => (r.number === number ? { ...r, ...changes } : r)));
  }

  async function toggle(row: GroupRow) {
    const next = !row.open;
    setSaving(row.number);
    try {
      await putSetting(`whatsapp_group_join_open_${row.number}`, next ? "1" : "0");
      patch(row.number, { open: next });
      toast.success(next ? `Grupo ${row.number} liberado na página.` : `Grupo ${row.number} trancado na página.`);
    } catch {
      toast.error("Não foi possível salvar. Tente de novo.");
    } finally {
      setSaving(null);
    }
  }

  async function saveLink(row: GroupRow, link: string) {
    setSaving(row.number);
    try {
      // O servidor marca o link como manual ao salvar por aqui.
      await putSetting(`whatsapp_group_invite_url_${row.number}`, link);
      patch(row.number, { link, manual: true });
      toast.success(`Link do Grupo ${row.number} salvo. A atualização automática não vai trocar.`);
    } catch (err) {
      const message = err instanceof Error && err.message !== "save_failed" ? err.message : "";
      toast.error(message || "Não foi possível salvar o link. Tente de novo.");
      throw err;
    } finally {
      setSaving(null);
    }
  }

  async function backToAutomatic(row: GroupRow) {
    setSaving(row.number);
    try {
      await putSetting(`whatsapp_group_invite_manual_${row.number}`, "0");
      patch(row.number, { manual: false });
      toast.success(`Grupo ${row.number} volta a pegar o link sozinho na próxima atualização (até 30 min).`);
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
          receber gente. A contagem de membros se atualiza sozinha a cada 30 minutos. O link também, a não ser que
          você salve um link à mão: aí ele fica como está até você tocar em “Voltar ao automático”.
        </p>
      </div>
      {loading ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" /> Carregando…
        </p>
      ) : loadFailed ? (
        <div className="space-y-2">
          <p className="text-sm text-red-600">
            Não foi possível carregar os grupos agora. Nada foi alterado. Tente de novo antes de mexer nos links.
          </p>
          <Button type="button" variant="outline" onClick={() => void load()}>
            Tentar de novo
          </Button>
        </div>
      ) : (
        <ul className="divide-y">
          {rows.map((row) => (
            <li key={row.number} className="py-3 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold">Grupo {row.number}</p>
                  <p className="text-xs text-muted-foreground">
                    {row.memberCount != null ? `${row.memberCount} membros` : "sem contagem ainda"} ·{" "}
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
              </div>
              <GroupLinkEditor
                row={row}
                busy={saving === row.number}
                onSaved={(link) => saveLink(row, link)}
                onAutomatic={() => backToAutomatic(row)}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
