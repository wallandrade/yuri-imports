import { useEffect, useState } from "react";
import { FaWhatsapp } from "react-icons/fa";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { GROUP_SLOTS, safeGroupInviteHref, type GroupSlot } from "@/lib/group-page";

const GROUP_PAGE_URL = "compras-yu.com/grupos";

type SaveFn = (key: string, value: string) => unknown;
type DeleteFn = (key: string, options?: { quiet?: boolean }) => Promise<boolean>;

function GroupInviteRow({
  slot,
  saved,
  busy,
  onSave,
  onDelete,
}: {
  slot: GroupSlot;
  saved: string;
  busy: boolean;
  onSave: SaveFn;
  onDelete: DeleteFn;
}) {
  const [link, setLink] = useState(saved);
  // Enquanto a pessoa não mexeu no campo, ele acompanha o valor salvo.
  // Depois que ela digita, nada que chegue do servidor (nem uma resposta atrasada) apaga o texto dela.
  const [edited, setEdited] = useState(false);

  useEffect(() => {
    if (!edited) setLink(saved);
  }, [saved, edited]);

  const trimmed = link.trim();
  const valid = !trimmed || safeGroupInviteHref(trimmed) !== null;

  function save() {
    if (!trimmed) {
      void onDelete(slot.settingKey, { quiet: true }).then((ok) => {
        if (!ok) return;
        toast.success(`Link do ${slot.name} removido.`);
      });
      return;
    }
    const normalized = safeGroupInviteHref(trimmed);
    if (!normalized) return;
    setLink(normalized);
    void onSave(slot.settingKey, normalized);
  }

  return (
    <div className="space-y-1">
      <label className="block text-xs font-medium" htmlFor={`group-invite-${slot.number}`}>
        {slot.name}
        {!saved && <span className="ml-2 text-amber-700">(indisponível)</span>}
      </label>
      <div className="flex flex-col sm:flex-row gap-2">
        <input
          id={`group-invite-${slot.number}`}
          type="url"
          value={link}
          onChange={(event) => {
            setEdited(true);
            setLink(event.target.value);
          }}
          placeholder="https://chat.whatsapp.com/..."
          className="h-10 w-full px-3 rounded-xl border-2 border-border outline-none focus:border-primary text-sm"
          disabled={busy}
        />
        <Button type="button" onClick={save} disabled={busy || !valid || trimmed === saved}>
          Salvar
        </Button>
      </div>
      {!valid && (
        <p className="text-xs text-red-600">Cole um convite do WhatsApp, como https://chat.whatsapp.com/AbCdEf123456.</p>
      )}
    </div>
  );
}

export function GroupInviteSettingsCard({
  settings,
  loading,
  onSave,
  onDelete,
}: {
  settings: Record<string, string>;
  loading: Record<string, boolean>;
  onSave: SaveFn;
  onDelete: DeleteFn;
}) {
  return (
    <div className="mb-5 bg-card border border-border/60 rounded-2xl p-4 shadow-sm space-y-3">
      <div>
        <label className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2 flex items-center gap-2">
          <FaWhatsapp className="w-4 h-4" aria-hidden="true" />
          Grupos do WhatsApp
        </label>
        <p className="text-sm text-muted-foreground">
          A página {GROUP_PAGE_URL} mostra um card para cada grupo, do Grupo 1 ao Grupo 8. Se um grupo cair, cole o convite do grupo novo no lugar e salve. Em branco, o card aparece como “Indisponível”.
        </p>
      </div>
      {GROUP_SLOTS.map((slot) => (
        <GroupInviteRow
          key={slot.settingKey}
          slot={slot}
          saved={settings[slot.settingKey] || ""}
          busy={!!loading[slot.settingKey]}
          onSave={onSave}
          onDelete={onDelete}
        />
      ))}
    </div>
  );
}
