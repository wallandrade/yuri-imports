export type CatalogSelection = {
  all: boolean;
  names: string[];
};

export function catalogSelectionAll(): CatalogSelection {
  return { all: true, names: [] };
}

/** Completo liga tudo. Um card liga ou desliga aquela categoria. Sem nenhuma, volta para Completo. */
export function catalogToggleCategory(current: CatalogSelection, name: string, allNames: string[]): CatalogSelection {
  if (current.all) return { all: false, names: [name] };
  const next = current.names.includes(name)
    ? current.names.filter((item) => item !== name)
    : [...current.names, name];
  if (next.length === 0) return catalogSelectionAll();
  if (allNames.length > 0 && allNames.every((item) => next.includes(item))) return catalogSelectionAll();
  return { all: false, names: next };
}

export function catalogCategoryOn(selection: CatalogSelection, name: string): boolean {
  return selection.all || selection.names.includes(name);
}

export function catalogSelectedNames(selection: CatalogSelection, allNames: string[]): string[] {
  if (selection.all) return allNames;
  return allNames.filter((name) => selection.names.includes(name));
}
