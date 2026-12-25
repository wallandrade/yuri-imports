import { mysqlTable, varchar, timestamp, boolean, index } from "drizzle-orm/mysql-core";

/**
 * Nome no fim do link do vendedor (`/{alias}`), separado do código interno (`sellers.slug`).
 * O código interno não muda: é ele que fica nos pedidos, comissões e rodízio.
 * Cada nome que o vendedor já teve continua aqui, então link antigo ainda leva ao mesmo vendedor.
 * Só um por vendedor fica `is_current`: é o que o admin copia. Sem nenhum, o link é o próprio slug.
 */
export const sellerLinkAliasesTable = mysqlTable("seller_link_aliases", {
  alias: varchar("alias", { length: 255 }).primaryKey(),
  sellerSlug: varchar("seller_slug", { length: 255 }).notNull(),
  isCurrent: boolean("is_current").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  sellerSlugIdx: index("seller_link_aliases_seller_slug_idx").on(table.sellerSlug),
}));

export type SellerLinkAlias = typeof sellerLinkAliasesTable.$inferSelect;
