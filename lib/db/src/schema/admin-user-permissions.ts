import { boolean, mysqlTable, timestamp, varchar } from "drizzle-orm/mysql-core";

/**
 * Liberações extras por login do admin, dadas pelo admin principal.
 * Sem linha, ou sem a tabela, nada é liberado. Não muda o papel (admin_user_roles).
 */
export const adminUserPermissionsTable = mysqlTable("admin_user_permissions", {
  userId: varchar("user_id", { length: 255 }).primaryKey(),
  /** Editar pedido (itens, quantidade, produto do catálogo, endereço, telefone). */
  canEditOrders: boolean("can_edit_orders").notNull().default(false),
  /** Cadastrar produto novo no catálogo. Entra oculto; o admin principal confere e ativa. */
  canCreateProducts: boolean("can_create_products").notNull().default(false),
  updatedBy: varchar("updated_by", { length: 255 }),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type AdminUserPermission = typeof adminUserPermissionsTable.$inferSelect;
