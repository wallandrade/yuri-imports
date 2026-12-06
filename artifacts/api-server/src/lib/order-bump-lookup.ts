import { and, eq, inArray } from "drizzle-orm";
import { db, orderBumpsTable } from "@workspace/db";
import { mapOrderBumpPriceConfig, type OrderBumpPriceConfig } from "./order-bump-price";

/** Ofertas ativas cujo produto principal está no carrinho. Sem âncora, não consulta. */
export async function loadActiveOrderBumps(anchorProductIds: string[]): Promise<OrderBumpPriceConfig[]> {
  const ids = [...new Set(anchorProductIds.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      id: orderBumpsTable.id,
      productId: orderBumpsTable.productId,
      offerProductId: orderBumpsTable.offerProductId,
      discountType: orderBumpsTable.discountType,
      discountValue: orderBumpsTable.discountValue,
      buyQuantity: orderBumpsTable.buyQuantity,
      getQuantity: orderBumpsTable.getQuantity,
      tiers: orderBumpsTable.tiers,
      isActive: orderBumpsTable.isActive,
    })
    .from(orderBumpsTable)
    .where(and(eq(orderBumpsTable.isActive, true), inArray(orderBumpsTable.productId, ids)));
  return rows.map((row) => mapOrderBumpPriceConfig(row));
}
