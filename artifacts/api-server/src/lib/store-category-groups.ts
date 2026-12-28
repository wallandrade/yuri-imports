// Grupos do menu "Categorias" da loja (tema Farmácia Compacta).
// O admin junta as categorias que já existem nos produtos em grupos com título,
// por exemplo "Cosméticos" com Skincare e Cabelos. Guardado como JSON em site_settings.

export const STORE_CATEGORY_GROUPS_KEY = "store_category_groups";

export const STORE_CATEGORY_GROUPS_MAX_GROUPS = 20;
export const STORE_CATEGORY_GROUPS_MAX_PER_GROUP = 100;
export const STORE_CATEGORY_GROUP_TITLE_MAX = 40;
const CATEGORY_NAME_MAX = 255;
const RAW_MAX = 20000;

export type StoreCategoryGroup = { title: string; categories: string[] };

function cleanText(raw: unknown): string {
  // Tira caracteres de controle e junta espaços repetidos.
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanCategory(raw: string): string {
  // O nome tem que continuar igual ao da loja: só tira caracteres de controle e espaço nas pontas.
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

export type StoreCategoryGroupsParse =
  | { ok: true; groups: StoreCategoryGroup[] }
  | { ok: false; message: string };

/** Valida o que o admin mandou. Lista vazia = apagar a configuração. */
export function parseStoreCategoryGroups(raw: unknown): StoreCategoryGroupsParse {
  const text = String(raw ?? "").trim();
  if (!text) return { ok: true, groups: [] };
  if (text.length > RAW_MAX) return { ok: false, message: "Configuração de grupos grande demais." };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, message: "Grupos de categorias em formato inválido." };
  }
  if (!Array.isArray(data)) return { ok: false, message: "Grupos de categorias em formato inválido." };
  if (data.length > STORE_CATEGORY_GROUPS_MAX_GROUPS) {
    return { ok: false, message: `No máximo ${STORE_CATEGORY_GROUPS_MAX_GROUPS} grupos.` };
  }
  const groups: StoreCategoryGroup[] = [];
  const usedTitles = new Set<string>();
  const usedCategories = new Set<string>();
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, message: "Grupos de categorias em formato inválido." };
    }
    const record = item as Record<string, unknown>;
    const title = cleanText(record.title);
    if (!title) return { ok: false, message: "Dê um nome a cada grupo." };
    if (title.length > STORE_CATEGORY_GROUP_TITLE_MAX) {
      return { ok: false, message: `O nome do grupo pode ter até ${STORE_CATEGORY_GROUP_TITLE_MAX} letras.` };
    }
    const titleKey = title.toLocaleLowerCase("pt-BR");
    if (usedTitles.has(titleKey)) return { ok: false, message: `O grupo "${title}" aparece duas vezes.` };
    usedTitles.add(titleKey);
    const rawCategories = Array.isArray(record.categories) ? record.categories : [];
    if (rawCategories.length > STORE_CATEGORY_GROUPS_MAX_PER_GROUP) {
      return { ok: false, message: `No máximo ${STORE_CATEGORY_GROUPS_MAX_PER_GROUP} categorias por grupo.` };
    }
    const categories: string[] = [];
    for (const rawCategory of rawCategories) {
      if (typeof rawCategory !== "string") continue;
      const category = cleanCategory(rawCategory).slice(0, CATEGORY_NAME_MAX);
      if (!category) continue;
      const categoryKey = category.toLocaleLowerCase("pt-BR");
      // Cada categoria fica em um grupo só: vale o primeiro.
      if (usedCategories.has(categoryKey)) continue;
      usedCategories.add(categoryKey);
      categories.push(category);
    }
    groups.push({ title, categories });
  }
  return { ok: true, groups };
}
