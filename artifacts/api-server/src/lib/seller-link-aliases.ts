import { db, sellersTable, sellerLinkAliasesTable } from "@workspace/db";
import { and, eq, inArray } from "drizzle-orm";
import { checkSellerLinkName } from "./seller-link-slug";

/**
 * O código interno do vendedor (`sellers.slug`) nunca muda.
 * O nome no fim do link é um apelido em `seller_link_aliases`. Todo nome antigo continua levando ao mesmo vendedor.
 * Pedido, cobrança e comissão sempre guardam o código interno.
 */

function clean(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

/** Código ou nome de link → código interno. Só entra quem existe em `sellers`. */
export async function resolveSellerSlugs(codes: readonly unknown[]): Promise<Map<string, string>> {
  const unique = [...new Set(codes.map(clean).filter(Boolean))];
  const out = new Map<string, string>();
  if (unique.length === 0) return out;

  const direct = await db
    .select({ slug: sellersTable.slug })
    .from(sellersTable)
    .where(inArray(sellersTable.slug, unique));
  for (const row of direct) out.set(clean(row.slug), clean(row.slug));

  const missing = unique.filter((code) => !out.has(code));
  if (missing.length === 0) return out;

  let aliases: Array<{ alias: string; sellerSlug: string }> = [];
  try {
    aliases = await db
      .select({ alias: sellerLinkAliasesTable.alias, sellerSlug: sellerLinkAliasesTable.sellerSlug })
      .from(sellerLinkAliasesTable)
      .where(inArray(sellerLinkAliasesTable.alias, missing));
  } catch {
    // Tabela ainda não criada: só o código interno vale.
    return out;
  }
  if (aliases.length === 0) return out;

  const targets = [...new Set(aliases.map((row) => clean(row.sellerSlug)))];
  const existing = await db
    .select({ slug: sellersTable.slug })
    .from(sellersTable)
    .where(inArray(sellersTable.slug, targets));
  const alive = new Set(existing.map((row) => clean(row.slug)));
  for (const row of aliases) {
    const target = clean(row.sellerSlug);
    if (alive.has(target)) out.set(clean(row.alias), target);
  }
  return out;
}

export async function resolveSellerSlug(code: unknown): Promise<string | null> {
  const key = clean(code);
  if (!key) return null;
  const map = await resolveSellerSlugs([key]);
  return map.get(key) ?? null;
}

/** Código interno → nome atual do link. Vendedor sem nome trocado não aparece. */
export async function currentSellerLinkNames(): Promise<Map<string, string>> {
  try {
    const rows = await db
      .select({ alias: sellerLinkAliasesTable.alias, sellerSlug: sellerLinkAliasesTable.sellerSlug })
      .from(sellerLinkAliasesTable)
      .where(eq(sellerLinkAliasesTable.isCurrent, true));
    return new Map(rows.map((row) => [clean(row.sellerSlug), clean(row.alias)]));
  } catch {
    return new Map();
  }
}

/** Algum vendedor já usa esse nome, como código ou como link (atual ou antigo)? */
export async function sellerLinkNameTaken(name: string): Promise<boolean> {
  return (await resolveSellerSlug(name)) != null;
}

export type RenameSellerLinkResult =
  | { ok: true; slug: string; linkSlug: string | null }
  | { ok: false; error: "NOT_FOUND" | "SLUG_TAKEN" | "INVALID_LINK_NAME" | "RESERVED_LINK_NAME" };

/**
 * Troca o nome no fim do link. O nome antigo fica guardado e continua funcionando.
 * Voltar para o código interno só desliga o nome atual.
 */
export async function renameSellerLink(slugInput: unknown, rawName: unknown): Promise<RenameSellerLinkResult> {
  const slug = clean(slugInput);
  if (!slug) return { ok: false, error: "NOT_FOUND" };
  const checked = checkSellerLinkName(rawName);
  if (!checked.ok) return checked;
  const name = checked.name;

  try {
    return await db.transaction(async (tx): Promise<RenameSellerLinkResult> => {
      const [seller] = await tx
        .select({ slug: sellersTable.slug })
        .from(sellersTable)
        .where(eq(sellersTable.slug, slug))
        .limit(1);
      if (!seller) return { ok: false, error: "NOT_FOUND" };

      if (name === slug) {
        await tx
          .update(sellerLinkAliasesTable)
          .set({ isCurrent: false, updatedAt: new Date() })
          .where(eq(sellerLinkAliasesTable.sellerSlug, slug));
        return { ok: true, slug, linkSlug: null };
      }

      const [otherSeller] = await tx
        .select({ slug: sellersTable.slug })
        .from(sellersTable)
        .where(eq(sellersTable.slug, name))
        .limit(1);
      if (otherSeller) return { ok: false, error: "SLUG_TAKEN" };

      const [aliasRow] = await tx
        .select({ sellerSlug: sellerLinkAliasesTable.sellerSlug })
        .from(sellerLinkAliasesTable)
        .where(eq(sellerLinkAliasesTable.alias, name))
        .for("update")
        .limit(1);
      if (aliasRow && clean(aliasRow.sellerSlug) !== slug) return { ok: false, error: "SLUG_TAKEN" };

      await tx
        .update(sellerLinkAliasesTable)
        .set({ isCurrent: false, updatedAt: new Date() })
        .where(eq(sellerLinkAliasesTable.sellerSlug, slug));

      if (aliasRow) {
        await tx
          .update(sellerLinkAliasesTable)
          .set({ isCurrent: true, updatedAt: new Date() })
          .where(and(eq(sellerLinkAliasesTable.alias, name), eq(sellerLinkAliasesTable.sellerSlug, slug)));
      } else {
        await tx.insert(sellerLinkAliasesTable).values({
          alias: name,
          sellerSlug: slug,
          isCurrent: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }
      return { ok: true, slug, linkSlug: name };
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("Duplicate") || message.includes("ER_DUP_ENTRY")) return { ok: false, error: "SLUG_TAKEN" };
    throw err;
  }
}

/** Ao apagar o vendedor, os nomes de link dele ficam livres. */
export async function deleteSellerLinkNames(slugInput: unknown): Promise<void> {
  const slug = clean(slugInput);
  if (!slug) return;
  try {
    await db.delete(sellerLinkAliasesTable).where(eq(sellerLinkAliasesTable.sellerSlug, slug));
  } catch {
    // Tabela ainda não criada: nada para apagar.
  }
}
