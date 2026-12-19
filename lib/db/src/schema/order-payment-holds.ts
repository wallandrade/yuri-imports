import { decimal, mysqlTable, text, timestamp, varchar } from "drizzle-orm/mysql-core";

/**
 * PIX que chegou e ficou segurado por outro pedido do mesmo cliente.
 * status: held | released
 * A unicidade da pendência fica na coluna gerada open_order_id (só no SQL).
 */
export const orderPaymentHoldsTable = mysqlTable("order_payment_holds", {
  id: varchar("id", { length: 64 }).primaryKey(),
  orderId: varchar("order_id", { length: 255 }).notNull(),
  status: varchar("status", { length: 32 }).notNull(),
  source: varchar("source", { length: 32 }).notNull(),
  amount: decimal("amount", { precision: 10, scale: 2 }),
  transactionId: varchar("transaction_id", { length: 255 }),
  otherOrderId: varchar("other_order_id", { length: 255 }),
  otherOrderNumber: varchar("other_order_number", { length: 64 }),
  otherSellerName: varchar("other_seller_name", { length: 255 }),
  message: text("message"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  releasedAt: timestamp("released_at"),
  releasedBy: varchar("released_by", { length: 255 }),
});

export type OrderPaymentHold = typeof orderPaymentHoldsTable.$inferSelect;
