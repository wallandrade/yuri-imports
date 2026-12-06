import { boolean, datetime, index, int, mysqlTable, timestamp, uniqueIndex, varchar } from "drizzle-orm/mysql-core";

/**
 * Reserva da vitrine. Não baixa Motoboy, Minas nem Santa Catarina.
 * Sem pagamento, vence em `expires_at`. Pago fica em `held_until_debit` até a baixa ou o cancelamento.
 */
export const productStockReservationsTable = mysqlTable(
  "product_stock_reservations",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    orderId: varchar("order_id", { length: 255 }).notNull(),
    productId: varchar("product_id", { length: 255 }).notNull(),
    quantity: int("quantity").notNull(),
    /** Quanto dessa reserva a baixa do depósito já cobriu. Não é uma segunda baixa. */
    settledQuantity: int("settled_quantity").notNull().default(0),
    /** Pago: continua contando mesmo depois de 1 hora, até a baixa ou o cancelamento. */
    heldUntilDebit: boolean("held_until_debit").notNull().default(false),
    expiresAt: datetime("expires_at", { mode: "date" }).notNull(),
    releasedAt: datetime("released_at", { mode: "date" }),
    releaseReason: varchar("release_reason", { length: 32 }),
    /** IP de req.ip na criação. Limite de reservas. Não é dado público. */
    clientIp: varchar("client_ip", { length: 64 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => ({
    orderProductUnique: uniqueIndex("product_stock_reservations_order_product_uq").on(table.orderId, table.productId),
    productActiveIdx: index("product_stock_reservations_product_idx").on(table.productId, table.releasedAt, table.expiresAt),
  }),
);

export type ProductStockReservation = typeof productStockReservationsTable.$inferSelect;
