// Menu "Categorias" da loja (tema Farmácia Compacta).
// As categorias vêm dos produtos. O admin pode juntá-las em grupos com título
// (configuração store_category_groups). O que não estiver em grupo nenhum aparece em "Outras categorias".

export const STORE_CATEGORY_GROUPS_KEY = "store_category_groups";
export const OTHER_CATEGORIES_TITLE = "Outras categorias";

export type CategoryGroup = { title: string; categories: string[] };
/** title null = lista simples, sem cabeçalho (loja sem grupos configurados). */
export type CategoryMenuSection = { title: string | null; categories: string[] };

function keyOf(value: string): string {
  return value.trim().toLocaleLowerCase("pt-BR");
}

/** Lê o valor salvo. Qualquer coisa estranha vira lista vazia, para o menu nunca quebrar. */
export function parseCategoryGroups(raw: unknown): CategoryGroup[] {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const groups: CategoryGroup[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const title = String(record.title ?? "").trim();
    if (!title) continue;
    const categories = Array.isArray(record.categories)
      ? record.categories.filter((c): c is string => typeof c === "string").map((c) => c.trim()).filter(Boolean)
      : [];
    groups.push({ title, categories });
  }
  return groups;
}

/**
 * Monta as seções do menu só com categorias que existem na loja agora,
 * usando o nome exato da loja (é ele que vai no filtro ?categoria=).
 * Grupo sem nenhuma categoria existente não aparece.
 */
export function buildCategoryMenu(groups: CategoryGroup[], storeCategories: string[]): CategoryMenuSection[] {
  const real = new Map<string, string>();
  for (const category of storeCategories) {
    const name = String(category || "").trim();
    if (name && !real.has(keyOf(name))) real.set(keyOf(name), name);
  }
  const used = new Set<string>();
  const sections: CategoryMenuSection[] = [];
  for (const group of groups) {
    const categories: string[] = [];
    for (const wanted of group.categories) {
      const key = keyOf(wanted);
      const name = real.get(key);
      if (!name || used.has(key)) continue;
      used.add(key);
      categories.push(name);
    }
    if (categories.length > 0) sections.push({ title: group.title, categories });
  }
  const rest = [...real.entries()].filter(([key]) => !used.has(key)).map(([, name]) => name);
  if (sections.length === 0) return rest.length > 0 ? [{ title: null, categories: rest }] : [];
  if (rest.length > 0) {
    // Se o admin já criou um grupo chamado "Outras categorias", o resto entra nele (sem cabeçalho repetido).
    const other = sections.find((section) => keyOf(section.title ?? "") === keyOf(OTHER_CATEGORIES_TITLE));
    if (other) other.categories.push(...rest);
    else sections.push({ title: OTHER_CATEGORIES_TITLE, categories: rest });
  }
  return sections;
}
