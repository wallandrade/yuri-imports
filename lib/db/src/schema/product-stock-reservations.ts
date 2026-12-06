import { datetime, index, int, mysqlTable, timestamp, uniqueIndex, varchar } from "drizzle-orm/mysql-core";

/**
 * Reserva da vitrine. Não baixa Motoboy, Minas nem Santa Catarina.
 * Expira por `expires_at` na consulta. `released_at` marca pago, cancelado ou limpeza.
 */
export const productStockReservationsTable = mysqlTable(
  "product_stock_reservations",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    orderId: varchar("order_id", { length: 255 }).notNull(),
    productId: varchar("product_id", { length: 255 }).notNull(),
    quantity: int("quantity").notNull(),
    expiresAt: datetime("expires_at", { mode: "date" }).notNull(),
    releasedAt: datetime("released_at", { mode: "date" }),
    releaseReason: varchar("release_reason", { length: 32 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    orderProductUnique: uniqueIndex("product_stock_reservations_order_product_uq").on(table.orderId, table.productId),
    productActiveIdx: index("product_stock_reservations_product_idx").on(table.productId, table.releasedAt, table.expiresAt),
  }),
);

export type ProductStockReservation = typeof productStockReservationsTable.$inferSelect;
