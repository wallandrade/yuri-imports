import { mysqlTable, varchar, timestamp } from "drizzle-orm/mysql-core";

/**
 * Link curto (Bitly) de cada link de vendedor, pela URL longa inteira.
 * Se o nome do link mudar, a URL longa muda e um link curto novo é criado. O antigo continua valendo.
 */
export const sellerShortLinksTable = mysqlTable("seller_short_links", {
  longUrl: varchar("long_url", { length: 512 }).primaryKey(),
  shortUrl: varchar("short_url", { length: 255 }).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type SellerShortLink = typeof sellerShortLinksTable.$inferSelect;
