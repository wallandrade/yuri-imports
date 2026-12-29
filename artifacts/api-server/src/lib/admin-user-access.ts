import { pool } from "@workspace/db";
import { adminGrantsFromRow, isSellerStaffRole, type AdminRoleName } from "./seller-staff-access";

export { adminGrantsFromRow };

export type AdminAccess = {
  role: AdminRoleName;
  active: boolean;
  schemaReady: boolean;
};

export function isMissingSchemaError(err: unknown): boolean {
  const record = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = String(record?.code || record?.cause?.code || "");
  const message = String(record?.message || record?.cause?.message || err || "");
  return code === "ER_NO_SUCH_TABLE"
    || code === "ER_BAD_FIELD_ERROR"
    || /doesn't exist/i.test(message)
    || /unknown column/i.test(message)
    || /no such table/i.test(message);
}

export function isActiveFlag(value: unknown): boolean {
  return !(value === false || value === 0 || value === "0");
}

let roleTableMissing = false;

/** Sem a tabela nova, todo mundo segue admin ativo. O login atual não quebra. */
export async function readAdminAccess(userId: string): Promise<AdminAccess> {
  if (roleTableMissing) return { role: "admin", active: true, schemaReady: false };
  try {
    const [rows] = await pool.query(
      "SELECT role, active FROM admin_user_roles WHERE user_id = ? LIMIT 1",
      [userId],
    );
    const list = Array.isArray(rows) ? rows : [];
    const row = list[0] as { role?: unknown; active?: unknown } | undefined;
    if (!row) return { role: "admin", active: true, schemaReady: true };
    return {
      role: isSellerStaffRole(row.role) ? "vendedora" : "admin",
      active: isActiveFlag(row.active),
      schemaReady: true,
    };
  } catch (err) {
    if (isMissingSchemaError(err)) {
      roleTableMissing = true;
      console.error("[admin-access] Tabela admin_user_roles ausente. O login segue como admin até a migration e o reinício da API.");
      return { role: "admin", active: true, schemaReady: false };
    }
    throw err;
  }
}

export type AdminGrants = { canEditOrders: boolean; canCreateProducts: boolean };

const NO_GRANTS: AdminGrants = { canEditOrders: false, canCreateProducts: false };

/**
 * Liberações dadas pelo admin principal a um login que não é o principal.
 * Consulta separada da do papel: se a tabela ou a coluna faltar, ou o banco falhar,
 * tudo volta false (fica bloqueado) e nunca muda o papel nem o login.
 */
export async function readAdminGrants(userId: string): Promise<AdminGrants> {
  const id = String(userId || "").trim();
  if (!id) return { ...NO_GRANTS };
  try {
    const [rows] = await pool.query(
      "SELECT can_edit_orders, can_create_products FROM admin_user_permissions WHERE user_id = ? LIMIT 1",
      [id],
    );
    const list = Array.isArray(rows) ? rows : [];
    return adminGrantsFromRow(list[0] as Record<string, unknown> | undefined);
  } catch (err) {
    if (!isMissingSchemaError(err)) {
      console.error("[admin-access] Falha ao ler as liberações do login. Fica bloqueado.");
    }
    return { ...NO_GRANTS };
  }
}
