import { customChargesTable, db, ordersTable } from "@workspace/db";
import { and, eq, ne } from "drizzle-orm";
import { affectedRowsOf } from "./pix-settlement";
import { differenceChargeMayPropagate, planDifferenceChargeApply, planSettledChargeMetadata } from "./order-edit-surplus-policy";

export type DifferenceChargeApplyResult = {
  found: boolean;
  duplicate: boolean;
  applied: boolean;
  /** Transição real para paga nesta chamada. Dispara charge_paid depois do commit. */
  chargeBecamePaid: boolean;
  /** O comprovante desta chamada ficou gravado na cobrança. */
  proofSaved: boolean;
  orderId: string | null;
  paidAmount: number | null;
  status: string | null;
  editDifferenceOpen: boolean;
  previousOrderStatus: string | null;
  clientName: string | null;
  orderTotal: string | number | null;
};

const NOT_APPLIED: DifferenceChargeApplyResult = {
  found: false,
  duplicate: false,
  applied: false,
  chargeBecamePaid: false,
  proofSaved: false,
  orderId: null,
  paidAmount: null,
  status: null,
  editDifferenceOpen: false,
  previousOrderStatus: null,
  clientName: null,
  orderTotal: null,
};

function metadataColumns(plan: ReturnType<typeof planSettledChargeMetadata>): {
  proofUrl?: string;
  proofUrls?: string | null;
  transactionId?: string;
} {
  const columns: { proofUrl?: string; proofUrls?: string | null; transactionId?: string } = {};
  if (plan.proofUrl) {
    columns.proofUrl = plan.proofUrl;
    columns.proofUrls = plan.proofUrls;
  }
  if (plan.transactionId) columns.transactionId = plan.transactionId;
  return columns;
}

function moneyFromOrder(order: typeof ordersTable.$inferSelect) {
  return {
    status: order.status,
    total: order.total != null ? Number(order.total) : null,
    paidAmount: order.paidAmount != null ? Number(order.paidAmount) : null,
    storeCreditUsed: order.storeCreditUsed != null ? Number(order.storeCreditUsed) : null,
    storeCreditFromEdit: order.storeCreditFromEdit != null ? Number(order.storeCreditFromEdit) : null,
    storeCreditWithheldFromEdit: order.storeCreditWithheldFromEdit != null ? Number(order.storeCreditWithheldFromEdit) : null,
    subtotal: order.subtotal != null ? Number(order.subtotal) : null,
    shippingCost: order.shippingCost != null ? Number(order.shippingCost) : null,
    insuranceAmount: order.insuranceAmount != null ? Number(order.insuranceAmount) : null,
    discountAmount: order.discountAmount != null ? Number(order.discountAmount) : null,
    editDifferenceOpen: order.editDifferenceOpen,
  };
}

/** Marca a cobrança paga e soma no pedido uma vez, com as duas linhas travadas. */
export async function applyConfirmedDifferenceCharge(input: {
  chargeId: string;
  gatewayAmount?: number | null;
  incomingTransactionId?: string | null;
  proofUrl?: string | null;
  proofUrls?: string | null;
}): Promise<DifferenceChargeApplyResult> {
  return db.transaction(async (tx) => {
    const [charge] = await tx
      .select()
      .from(customChargesTable)
      .where(eq(customChargesTable.id, input.chargeId))
      .for("update")
      .limit(1);
    if (!charge) return NOT_APPLIED;
    const metadata = planSettledChargeMetadata({
      existingTransactionId: charge.transactionId,
      incomingTransactionId: input.incomingTransactionId,
      proofUrl: input.proofUrl,
      proofUrls: input.proofUrls,
    });
    if (metadata.transactionConflict) {
      console.warn("[DifferenceCharge] transactionId existente mantido", {
        chargeId: charge.id,
        existingTransactionId: charge.transactionId,
        incomingTransactionId: input.incomingTransactionId,
      });
    }
    const columns = metadataColumns(metadata);
    const saveMetadata = async () => {
      if (Object.keys(columns).length === 0) return false;
      const wrote = await tx.update(customChargesTable).set({
        ...columns,
        updatedAt: new Date(),
      }).where(eq(customChargesTable.id, charge.id));
      return affectedRowsOf(wrote) === 1;
    };
    if (!differenceChargeMayPropagate({ status: charge.status, alreadyApplied: charge.orderBalanceApplied })) {
      const wrote = await saveMetadata();
      return {
        ...NOT_APPLIED,
        found: true,
        duplicate: true,
        proofSaved: Boolean(metadata.proofUrl) && wrote,
        orderId: charge.orderId,
      };
    }
    const claimed = await tx.update(customChargesTable).set({
      status: "paid",
      orderBalanceApplied: true,
      ...columns,
      updatedAt: new Date(),
    }).where(and(
      eq(customChargesTable.id, charge.id),
      ne(customChargesTable.status, "paid"),
      eq(customChargesTable.orderBalanceApplied, false),
    ));
    if (affectedRowsOf(claimed) !== 1) {
      const wrote = await saveMetadata();
      return {
        ...NOT_APPLIED,
        found: true,
        duplicate: true,
        proofSaved: Boolean(metadata.proofUrl) && wrote,
        orderId: charge.orderId,
      };
    }
    if (!charge.orderId) {
      return {
        ...NOT_APPLIED,
        found: true,
        chargeBecamePaid: true,
        proofSaved: Boolean(metadata.proofUrl),
        orderId: null,
      };
    }
    const [order] = await tx
      .select()
      .from(ordersTable)
      .where(eq(ordersTable.id, charge.orderId))
      .for("update")
      .limit(1);
    if (!order) {
      return {
        ...NOT_APPLIED,
        found: true,
        chargeBecamePaid: true,
        proofSaved: Boolean(metadata.proofUrl),
        orderId: charge.orderId,
      };
    }
    const plan = planDifferenceChargeApply({
      alreadyApplied: false,
      chargeAmount: Number(charge.amount ?? 0),
      gatewayAmount: input.gatewayAmount,
      order: moneyFromOrder(order),
    });
    await tx.update(ordersTable).set({
      status: plan.status,
      paidAmount: plan.paidAmount.toFixed(2),
      editDifferenceOpen: plan.editDifferenceOpen,
      updatedAt: new Date(),
    }).where(eq(ordersTable.id, order.id));
    return {
      found: true,
      duplicate: false,
      applied: true,
      chargeBecamePaid: true,
      proofSaved: Boolean(metadata.proofUrl),
      orderId: order.id,
      paidAmount: plan.paidAmount,
      status: plan.status,
      editDifferenceOpen: plan.editDifferenceOpen,
      previousOrderStatus: order.status,
      clientName: order.clientName,
      orderTotal: order.total,
    };
  });
}
