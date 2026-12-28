import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Loader2, Plus, Save, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { OTHER_CATEGORIES_TITLE, parseCategoryGroups, STORE_CATEGORY_GROUPS_KEY, type CategoryGroup } from "@/lib/category-menu";

type SaveFn = (key: string, value: string, options?: { quiet?: boolean }) => Promise<boolean>;

const MAX_GROUPS = 20;
const TITLE_MAX = 40;

function keyOf(value: string): string {
  return value.trim().toLocaleLowerCase("pt-BR");
}

/**
 * Admin > Identidade Visual: junta as categorias dos produtos em grupos com título
 * para o menu "Categorias" da loja (tema Farmácia Compacta).
 */
export function CategoryGroupsSettingsCard({
  settings,
  loading,
  categories,
  onSave,
}: {
  settings: Record<string, string>;
  loading: Record<string, boolean>;
  /** Categorias que existem nos produtos hoje. */
  categories: string[];
  onSave: SaveFn;
}) {
  const saved = settings[STORE_CATEGORY_GROUPS_KEY] ?? "";
  const [groups, setGroups] = useState<CategoryGroup[]>(() => parseCategoryGroups(saved));
  // Enquanto não mexeu, acompanha o valor salvo; depois, nada do servidor apaga o que está editando.
  const [edited, setEdited] = useState(false);
  const busy = !!loading[STORE_CATEGORY_GROUPS_KEY];

  useEffect(() => {
    if (!edited) setGroups(parseCategoryGroups(saved));
  }, [saved, edited]);

  const storeCategories = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const raw of categories) {
      const name = String(raw || "").trim();
      if (!name || seen.has(keyOf(name))) continue;
      seen.add(keyOf(name));
      list.push(name);
    }
    return list.sort((a, b) => a.localeCompare(b, "pt-BR"));
  }, [categories]);

  // Em qual grupo cada categoria está (uma categoria fica em um grupo só).
  const owner = useMemo(() => {
    const map = new Map<string, number>();
    groups.forEach((group, index) => {
      for (const category of group.categories) {
        if (!map.has(keyOf(category))) map.set(keyOf(category), index);
      }
    });
    return map;
  }, [groups]);

  const ungrouped = storeCategories.filter((category) => !owner.has(keyOf(category)));

  function change(next: CategoryGroup[]) {
    setEdited(true);
    setGroups(next);
  }

  function setTitle(index: number, title: string) {
    change(groups.map((group, i) => (i === index ? { ...group, title: title.slice(0, TITLE_MAX) } : group)));
  }

  function toggleCategory(index: number, category: string) {
    const key = keyOf(category);
    const inThis = groups[index]?.categories.some((c) => keyOf(c) === key);
    change(
      groups.map((group, i) => {
        const without = group.categories.filter((c) => keyOf(c) !== key);
        if (i !== index) return { ...group, categories: without };
        return { ...group, categories: inThis ? without : [...without, category] };
      }),
    );
  }

  function move(index: number, delta: number) {
    const target = index + delta;
    if (target < 0 || target >= groups.length) return;
    const next = [...groups];
    [next[index], next[target]] = [next[target], next[index]];
    change(next);
  }

  function addGroup() {
    if (groups.length >= MAX_GROUPS) return;
    change([...groups, { title: "", categories: [] }]);
  }

  function removeGroup(index: number) {
    change(groups.filter((_, i) => i !== index));
  }

  async function save() {
    const cleaned = groups.map((group) => ({ title: group.title.trim(), categories: group.categories }));
    if (cleaned.some((group) => !group.title)) {
      toast.error("Dê um nome a cada grupo.");
      return;
    }
    const titles = new Set<string>();
    for (const group of cleaned) {
      if (titles.has(keyOf(group.title))) {
        toast.error(`O grupo "${group.title}" aparece duas vezes.`);
        return;
      }
      titles.add(keyOf(group.title));
    }
    const ok = await onSave(STORE_CATEGORY_GROUPS_KEY, cleaned.length > 0 ? JSON.stringify(cleaned) : "");
    if (ok) setEdited(false);
  }

  return (
    <div className="mb-5 bg-card border border-border/60 rounded-2xl p-4 shadow-sm">
      <label className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
        Grupos do menu Categorias
      </label>
      <p className="text-sm text-muted-foreground mb-3">
        No tema Farmácia Compacta, o botão Categorias abre um menu. Junte as categorias dos produtos em grupos com título
        (por exemplo, um grupo com duas ou três categorias parecidas). O que ficar sem grupo aparece em "{OTHER_CATEGORIES_TITLE}".
        Sem nenhum grupo, o menu mostra a lista simples, como antes.
      </p>

      {storeCategories.length === 0 && (
        <p className="mb-3 text-sm text-amber-700">Nenhuma categoria encontrada nos produtos ainda.</p>
      )}

      <div className="space-y-3">
        {groups.map((group, index) => (
          <div key={index} className="rounded-xl border border-border p-3">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={group.title}
                onChange={(e) => setTitle(index, e.target.value)}
                placeholder="Nome do grupo"
                maxLength={TITLE_MAX}
                aria-label={`Nome do grupo ${index + 1}`}
                className="h-10 min-w-0 flex-1 px-3 rounded-xl border-2 border-border outline-none focus:border-primary text-sm"
                disabled={busy}
              />
              <Button type="button" variant="outline" size="icon" className="h-10 w-10 shrink-0" aria-label="Subir grupo" disabled={busy || index === 0} onClick={() => move(index, -1)}>
                <ArrowUp className="w-4 h-4" />
              </Button>
              <Button type="button" variant="outline" size="icon" className="h-10 w-10 shrink-0" aria-label="Descer grupo" disabled={busy || index === groups.length - 1} onClick={() => move(index, 1)}>
                <ArrowDown className="w-4 h-4" />
              </Button>
              <Button type="button" variant="outline" size="icon" className="h-10 w-10 shrink-0" aria-label="Remover grupo" disabled={busy} onClick={() => removeGroup(index)}>
                <Trash2 className="w-4 h-4" />
              </Button>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {storeCategories.map((category) => {
                const where = owner.get(keyOf(category));
                const selected = where === index;
                const elsewhere = where !== undefined && where !== index;
                return (
                  <button
                    key={category}
                    type="button"
                    disabled={busy}
                    onClick={() => toggleCategory(index, category)}
                    title={elsewhere ? `Está em "${groups[where!]?.title || "outro grupo"}". Tocar move para este.` : undefined}
                    className={`rounded-full border px-3 py-1 text-xs font-medium ${selected ? "border-primary bg-primary text-primary-foreground" : elsewhere ? "border-border bg-muted text-muted-foreground line-through" : "border-border bg-card"}`}
                  >
                    {category}
                  </button>
                );
              })}
            </div>
            {group.categories.some((c) => !storeCategories.some((s) => keyOf(s) === keyOf(c))) && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <span>Sem produto hoje (não aparece na loja):</span>
                {group.categories
                  .filter((c) => !storeCategories.some((s) => keyOf(s) === keyOf(c)))
                  .map((category) => (
                    <button
                      key={category}
                      type="button"
                      disabled={busy}
                      onClick={() => toggleCategory(index, category)}
                      className="rounded-full border border-dashed border-border px-2.5 py-0.5"
                      aria-label={`Tirar ${category} do grupo`}
                    >
                      {category} ✕
                    </button>
                  ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {groups.length > 0 && ungrouped.length > 0 && (
        <p className="mt-3 text-xs text-muted-foreground">
          Vão para "{OTHER_CATEGORIES_TITLE}": {ungrouped.join(", ")}
        </p>
      )}

      <div className="mt-3 flex flex-col sm:flex-row gap-2">
        <Button type="button" variant="outline" disabled={busy || groups.length >= MAX_GROUPS} onClick={addGroup} className="gap-2">
          <Plus className="w-4 h-4" />
          Novo grupo
        </Button>
        <Button type="button" disabled={busy || !edited} onClick={() => void save()} className="gap-2">
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Salvar grupos
        </Button>
      </div>
    </div>
  );
}
