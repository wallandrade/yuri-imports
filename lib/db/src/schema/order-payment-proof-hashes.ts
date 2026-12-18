import { mysqlTable, timestamp, varchar } from "drizzle-orm/mysql-core";

/**
 * SHA-256 do arquivo do comprovante, por pedido.
 * A mesma imagem em outro pedido bloqueia a segunda confirmação.
 * A migration é idempotente e não altera orders.
 */
export const orderPaymentProofHashesTable = mysqlTable("order_payment_proof_hashes", {
  id: varchar("id", { length: 64 }).primaryKey(),
  orderId: varchar("order_id", { length: 255 }).notNull(),
  sha256: varchar("sha256", { length: 64 }).notNull(),
  source: varchar("source", { length: 32 }).notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type OrderPaymentProofHash = typeof orderPaymentProofHashesTable.$inferSelect;
