import { useEffect, useState } from "react";
import { FaWhatsapp } from "react-icons/fa";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { GROUP_INVITE_SETTING_KEY, safeGroupInviteHref } from "@/lib/group-page";

const GROUP_PAGE_URL = "https://grupo.compras-yu.com";

export function GroupInviteSettingsCard({
  settings,
  loading,
  onSave,
  onDelete,
}: {
  settings: Record<string, string>;
  loading: Record<string, boolean>;
  onSave: (key: string, value: string) => unknown;
  onDelete: (key: string, options?: { quiet?: boolean }) => Promise<boolean>;
}) {
  const saved = settings[GROUP_INVITE_SETTING_KEY] || "";
  const [link, setLink] = useState(saved);

  useEffect(() => {
    setLink(saved);
  }, [saved]);

  const trimmed = link.trim();
  const valid = !trimmed || safeGroupInviteHref(trimmed) !== null;
  const busy = !!loading[GROUP_INVITE_SETTING_KEY];

  function save() {
    if (!trimmed) {
      void onDelete(GROUP_INVITE_SETTING_KEY, { quiet: true }).then((ok) => {
        if (ok) toast.success("Link do grupo removido.");
      });
      return;
    }
    const normalized = safeGroupInviteHref(trimmed);
    if (!normalized) return;
    void onSave(GROUP_INVITE_SETTING_KEY, normalized);
  }

  return (
    <div className="mb-5 bg-card border border-border/60 rounded-2xl p-4 shadow-sm space-y-3">
      <div>
        <label className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2 flex items-center gap-2">
          <FaWhatsapp className="w-4 h-4" aria-hidden="true" />
          Link do grupo do WhatsApp
        </label>
        <p className="text-sm text-muted-foreground">
          O botão da página {GROUP_PAGE_URL} leva para este convite. Se o grupo cair, cole o convite do grupo novo e salve. Em branco, a página mostra “Grupo indisponível”.
        </p>
      </div>
      <div className="flex flex-col sm:flex-row gap-2">
        <input
          type="url"
          value={link}
          onChange={(event) => setLink(event.target.value)}
          placeholder="https://chat.whatsapp.com/..."
          className="h-10 w-full px-3 rounded-xl border-2 border-border outline-none focus:border-primary text-sm"
          disabled={busy}
        />
        <Button type="button" onClick={save} disabled={busy || !valid || trimmed === saved}>
          Salvar link
        </Button>
      </div>
      {!valid && (
        <p className="text-xs text-red-600">Cole um convite do WhatsApp, como https://chat.whatsapp.com/AbCdEf123456.</p>
      )}
      {saved ? (
        <p className="text-xs text-muted-foreground">Em uso: {saved}</p>
      ) : (
        <p className="text-xs text-amber-700">Nenhum grupo salvo. A página mostra “Grupo indisponível”.</p>
      )}
    </div>
  );
}
