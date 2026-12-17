/** Código público só entra se for um vendedor que existe. Caso contrário, o campo é ignorado. */
export function acceptedPublicSellerCode(code: unknown, activeSlugs: readonly string[]): string | null {
  const slug = String(code || "").trim().toLowerCase();
  if (!slug) return null;
  const known = activeSlugs.some((item) => String(item || "").trim().toLowerCase() === slug);
  return known ? slug : null;
}
