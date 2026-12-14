import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isOpenShippingListOrder } from "./order-shipments-logic";
import { remainingOrderPayable } from "./order-store-credit-policy";
import {
  amountStillToCollect,
  computeOrderEditSurplus,
  coverageInputFromOrderRow,
  coveredOrderAmount,
  effectivePrepaidAmount,
  listPaymentProofs,
  manualPaidAuditDetail,
  nextStatusAfterOrderEdit,
  paidAmountForConfirmedPix,
  pendingNetEditSettlement,
  walletRefundBlocksEdit,
  appendPaymentProof,
  applySerializedEdits,
  chargeEventsToBroadcast,
  cappedIncomingAmount,
  chargeStatusLeavePaidBlocked,
  legacyChargeCallbackMayApply,
  differenceChargeMayPropagate,
  editRaisesCoveredPrice,
  manualChargeMayMarkPaid,
  planDifferenceChargeApply,
  planSettledChargeMetadata,
  pendingSurplusTarget,
  nextSurplusCreditFreeze,
  limitedLineDiscountsForEdit,
  orderEditLineDiscountSource,
  planSurplusPayout,
  repeatPaidConfirmIsNoop,
  resolveOrderEditContactWrite,
  resolveOrderEditDiscount,
  surplusCreditTarget,
  surplusPayoutReturnPatch,
  openEditBalance,
  orderEditCoverageAdjustment,
  planOrderEditSurplusDisposition,
  planOrderEditSettlement,
  shopeeRouteReturnedAmount,
  planSellerOrderItemEdit,
  proofConfirmedPaidAmount,
  proofUploadKeepsOpenDifference,
  recognizedOrderReceipt,
  recomputeLockedOrderEdit,
  reconcileManualPaidAmount,
  roundOrderMoney,
  shippingBlockedByOpenDifference,
  storeCreditMayClearEditDifference,
  shouldFillMissingPaidAmount,
  statusAfterDifferencePix,
} from "./order-edit-surplus-policy";
import { buildDre, orderCountsInFinancialBooks } from "./financial-dre";

test("reducao 440 pago vs 350 total vira 90 de carteira", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 350,
    paidAmount: 440,
    storeCreditFromEdit: 0,
  }), 90);
});

test("nao credita de novo o que ja foi para a carteira", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 350,
    paidAmount: 440,
    storeCreditFromEdit: 90,
  }), 0);
});

test("segunda reducao credita so o delta", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 300,
    paidAmount: 440,
    storeCreditFromEdit: 90,
  }), 50);
});

test("sem paidAmount nao gera carteira", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 200,
    paidAmount: null,
  }), 0);
});

test("prepaid efetivo desconta o que ja foi a carteira", () => {
  assert.equal(effectivePrepaidAmount(440, 90), 350);
});

test("prepaid efetivo tambem desconta saldo retido na loja", () => {
  assert.equal(effectivePrepaidAmount(440, 0, 90), 350);
  assert.equal(effectivePrepaidAmount(440, 40, 50), 350);
});

test("saldo retido na loja nao volta a virar carteira", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 350,
    paidAmount: 440,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 90,
  }), 0);
});

test("nova reducao depois do retido credita so o delta", () => {
  assert.equal(computeOrderEditSurplus({
    newTotal: 300,
    paidAmount: 440,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 90,
  }), 50);
});

test("total acima do prepaid efetivo pede PIX de diferenca", () => {
  assert.equal(nextStatusAfterOrderEdit({
    currentStatus: "paid",
    newTotal: 400,
    paidAmount: 440,
    storeCreditFromEdit: 90,
    isPaidStatus: true,
    previousTotal: 350,
  }), "awaiting_payment");
});

test("saldo retido na loja nao pede PIX de novo", () => {
  assert.equal(nextStatusAfterOrderEdit({
    currentStatus: "paid",
    newTotal: 350,
    paidAmount: 440,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 90,
    isPaidStatus: true,
    previousTotal: 440,
  }), "paid");
});

test("total igual ou abaixo do prepaid efetivo volta a pago", () => {
  assert.equal(nextStatusAfterOrderEdit({
    currentStatus: "awaiting_payment",
    newTotal: 350,
    paidAmount: 440,
    storeCreditFromEdit: 90,
    isPaidStatus: true,
    previousTotal: 440,
  }), "paid");
});

test("pedido pago sem paidAmount grava o total atual como pago", () => {
  assert.equal(shouldFillMissingPaidAmount({ paidAmount: null, isPaidStatus: true }), true);
  assert.equal(shouldFillMissingPaidAmount({ paidAmount: 440, isPaidStatus: true }), false);
  assert.equal(shouldFillMissingPaidAmount({ paidAmount: null, isPaidStatus: false }), false);
});

test("pedido de 100 só com crédito editado para 150 fica em aberto e o financeiro conta 100", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "paid",
    previousTotal: 100,
    newTotal: 150,
    paidAmount: null,
    storeCreditUsed: 100,
    proofUrls: TWO_PROOFS,
  });
  assert.equal(plan.status, "awaiting_payment");
  assert.deepEqual(plan.proofUrls, TWO_PROOFS);
  assert.equal(openEditBalance({
    status: plan.status,
    total: 150,
    paidAmount: null,
    storeCreditUsed: 100,
    editDifferenceOpen: true,
  }), 50);
  assert.equal(recognizedOrderReceipt({
    status: plan.status,
    total: 150,
    paidAmount: null,
    storeCreditUsed: 100,
  }), 100);
  assert.equal(isOpenShippingListOrder({
    status: plan.status,
    enviado: false,
    total: 150,
    paidAmount: null,
    storeCreditUsed: 100,
    editDifferenceOpen: true,
    reshipmentStatus: "reenvio_pronto_para_envio",
  }), false);
});

test("pedido pago antigo sem paidAmount continua quitado", () => {
  assert.equal(shouldFillMissingPaidAmount({ paidAmount: null, isPaidStatus: true }), true);
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "paid",
    previousTotal: 200,
    newTotal: 200,
    paidAmount: null,
  });
  assert.equal(plan.status, "paid");
  assert.equal(openEditBalance({
    editDifferenceOpen: false, status: "paid", total: 200, paidAmount: null }), 0);
  assert.equal(recognizedOrderReceipt({ status: "paid", total: 200, paidAmount: null }), 200);
  assert.equal(isOpenShippingListOrder({
    editDifferenceOpen: false,
    status: "paid",
    enviado: false,
    total: 200,
    paidAmount: null,
  }), true);
});

test("pedido de 100 quitado só com crédito não vira paidAmount nem devolve saldo", () => {
  assert.equal(shouldFillMissingPaidAmount({
    paidAmount: null,
    isPaidStatus: true,
    storeCreditUsed: 100,
  }), false);
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "paid",
    previousTotal: 100,
    newTotal: 100,
    paidAmount: null,
    storeCreditUsed: 100,
  });
  assert.equal(plan.status, "paid");
  const same = planOrderEditSurplusDisposition({
    newTotal: 100,
    paidAmount: null,
    storeCreditUsed: 100,
  });
  assert.equal(same.covered, 100);
  assert.equal(same.walletCredit, 0);
  assert.equal(same.nextStoreCreditUsed, 100);
});

test("pedido misto de PIX e crédito não cria saldo e a caixa segura a redução", () => {
  const same = planOrderEditSurplusDisposition({
    newTotal: 100,
    paidAmount: 70,
    storeCreditUsed: 30,
  });
  assert.equal(same.covered, 100);
  assert.equal(same.walletCredit, 0);
  const open = planOrderEditSurplusDisposition({
    newTotal: 80,
    paidAmount: 70,
    storeCreditUsed: 30,
  });
  assert.equal(open.walletCredit, 0);
  assert.equal(open.pendingIncrease, 20);
  assert.equal(open.nextStoreCreditUsed, 30);
  const kept = planOrderEditSurplusDisposition({
    newTotal: 80,
    paidAmount: 70,
    storeCreditUsed: 30,
    skipWallet: true,
  });
  assert.equal(kept.walletCredit, 0);
  assert.equal(kept.pendingIncrease, 20);
  const keptPix = planOrderEditSurplusDisposition({
    newTotal: 50,
    paidAmount: 70,
    storeCreditUsed: 30,
    skipWallet: true,
  });
  assert.equal(keptPix.walletCredit, 0);
  assert.equal(keptPix.pendingIncrease, 50);
  assert.equal(keptPix.withheldIncrease, 0);
});

const TWO_PROOFS = [
  "data:image/jpeg;base64,comprovante-um",
  "data:image/png;base64,comprovante-dois",
];

test("vendedor limitado remove produto e mantém os comprovantes e o concluído", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "completed",
    previousTotal: 200,
    newTotal: 140,
    paidAmount: 200,
    proofUrl: TWO_PROOFS[1],
    proofUrls: TWO_PROOFS,
  });
  assert.equal(plan.allowed, true);
  assert.equal(plan.status, "completed");
  assert.deepEqual(plan.proofUrls, TWO_PROOFS);
  assert.equal(plan.proofUrl, TWO_PROOFS[1]);
  assert.equal(plan.mustResubmitProofs, false);
});

test("vendedor limitado adiciona produto, guarda os comprovantes e segura a diferença", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "paid",
    previousTotal: 100,
    newTotal: 150,
    paidAmount: 100,
    proofUrl: TWO_PROOFS[1],
    proofUrls: TWO_PROOFS,
  });
  assert.equal(plan.allowed, true);
  assert.equal(plan.status, "awaiting_payment");
  assert.deepEqual(plan.proofUrls, TWO_PROOFS);
  assert.equal(plan.mustResubmitProofs, false);
  assert.equal(listPaymentProofs(plan.proofUrl, plan.proofUrls).length, 2);
  assert.equal(openEditBalance({ status: "awaiting_payment", total: 150, paidAmount: 100, editDifferenceOpen: true }), 50);
  assert.equal(recognizedOrderReceipt({ total: 150, paidAmount: 100 }), 100);
  assert.equal(isOpenShippingListOrder({
    editDifferenceOpen: false,
    status: plan.status,
    enviado: false,
    total: 150,
    paidAmount: 100,
  }), false);
});

test("concluído com diferença não volta para a fila de envio", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "completed",
    previousTotal: 100,
    newTotal: 150,
    paidAmount: 100,
    proofUrls: TWO_PROOFS,
  });
  assert.equal(plan.status, "completed");
  assert.equal(plan.mustResubmitProofs, false);
  assert.equal(isOpenShippingListOrder({
    status: "completed",
    enviado: false,
    total: 150,
    paidAmount: 100,
    editDifferenceOpen: true,
  }), false);
});

test("sem comprovante, total acima do pago ainda pede a diferença", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "paid",
    previousTotal: 200,
    newTotal: 260,
    paidAmount: 200,
    proofUrls: [],
  });
  assert.equal(plan.status, "awaiting_payment");
  assert.deepEqual(plan.proofUrls, []);
  assert.equal(plan.mustResubmitProofs, false);
});

test("PIX já pago não perde a confirmação quando o item sai e o total ainda cabe", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "paid",
    previousTotal: 200,
    newTotal: 150,
    paidAmount: 200,
    proofUrls: TWO_PROOFS,
  });
  assert.equal(plan.status, "paid");
  assert.equal(plan.mustResubmitProofs, false);
  assert.deepEqual(plan.proofUrls, TWO_PROOFS);
});

test("vendedora continua sem editar o pedido", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "vendedora", isPrimary: false },
    currentStatus: "pending",
    previousTotal: 80,
    newTotal: 40,
    paidAmount: null,
    proofUrls: TWO_PROOFS,
  });
  assert.equal(plan.allowed, false);
  assert.equal(plan.status, "pending");
  assert.deepEqual(plan.proofUrls, TWO_PROOFS);
  assert.equal(plan.mustResubmitProofs, false);
});

test("comprovante antigo em texto simples continua na lista", () => {
  assert.deepEqual(
    listPaymentProofs("data:image/png;base64,novo", "data:image/jpeg;base64,legado"),
    ["data:image/png;base64,novo", "data:image/jpeg;base64,legado"],
  );
});

test("DRE não conta a diferença em aberto como receita recebida", () => {
  const dre = buildDre({
    fees: { feePercent: 0, feeFixed: 0, feeMin: 0 },
    sellerRates: [],
    charges: [],
    expenses: [],
    orders: [{
      subtotal: 150,
      shippingCost: 0,
      insuranceAmount: 0,
      discountAmount: 0,
      total: 150,
      paidAmount: 100,
      paymentMethod: "pix",
      products: [{ id: "p", quantity: 1, costPrice: 40 }],
    }],
  });
  assert.equal(dre.netRevenue, 100);
  assert.notEqual(dre.netRevenue, 150);
});

test("PIX de 70 sobre crédito de 30 cobre 100 e a edição não devolve o crédito inteiro", () => {
  assert.equal(paidAmountForConfirmedPix({ orderTotal: 70, existingPaidAmount: null }), "70.00");
  assert.equal(paidAmountForConfirmedPix({ gatewayAmount: 70, orderTotal: 100, existingPaidAmount: null }), "70.00");
  assert.equal(paidAmountForConfirmedPix({ orderTotal: 70, existingPaidAmount: 70 }), null);
  const paid = {
    paidAmount: 70,
    storeCreditUsed: 30,
    subtotal: 100,
    total: 70,
    status: "paid",
  };
  assert.equal(coveredOrderAmount(paid), 100);
  assert.equal(amountStillToCollect(paid), 0);
  assert.equal(recognizedOrderReceipt(paid), 100);
  assert.equal(computeOrderEditSurplus({ ...paid, newTotal: 100 }), 0);
  assert.equal(computeOrderEditSurplus({ ...paid, newTotal: 90 }), 10);
});

test("falha na carteira não deixa total 0 com o crédito antigo", () => {
  assert.equal(walletRefundBlocksEdit({ expectedCredit: 20, skipped: "no_account", credited: 0 }), true);
  assert.equal(walletRefundBlocksEdit({ expectedCredit: 20, skipped: "credit_error", credited: 0 }), true);
  assert.equal(walletRefundBlocksEdit({ expectedCredit: 0, skipped: "no_account", credited: 0 }), false);
  const blocked = pendingNetEditSettlement({
    merchandiseTotal: 30,
    paidAmount: null,
    storeCreditUsed: 50,
    subtotal: 100,
    total: 50,
    status: "pending",
  });
  assert.equal(blocked?.amountToCollect, 0);
  assert.equal(blocked?.storedTotal, 30);
});

test("PIX pendente com saldo editado troca o PIX e não soma outra cobrança", () => {
  const same = pendingNetEditSettlement({
    merchandiseTotal: 100,
    status: "pending",
    paidAmount: null,
    storeCreditUsed: 30,
    subtotal: 100,
    total: 70,
  });
  assert.equal(same?.storedTotal, 70);
  assert.equal(same?.replacesPendingPix, false);
  assert.equal(same?.amountToCollect, 70);
  const raised = pendingNetEditSettlement({
    merchandiseTotal: 120,
    status: "pending",
    paidAmount: null,
    storeCreditUsed: 30,
    subtotal: 100,
    total: 70,
  });
  assert.equal(raised?.storedTotal, 90);
  assert.equal(raised?.replacesPendingPix, true);
  assert.equal(raised?.amountToCollect, 90);
  assert.equal(raised?.status, "pending");
});

test("o DRE não inclui awaiting_payment só porque usou crédito", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const route = readFileSync(path.join(here, "../routes/financial-dre.ts"), "utf8");
  assert.equal(route.includes("storeCreditUsed"), false);
  assert.match(route, /editDifferenceOpen/);
  assert.equal(orderCountsInFinancialBooks({
    status: "awaiting_payment",
    editDifferenceOpen: false,
  }), false);
  assert.equal(recognizedOrderReceipt({
    status: "awaiting_payment",
    total: 150,
    paidAmount: null,
    storeCreditUsed: 100,
    subtotal: 150,
  }), 100);
});

test("a rota de edição usa o plano e não grava status nem comprovante vindos do body", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const route = readFileSync(path.join(here, "../routes/orders.ts"), "utf8");
  const start = route.indexOf('router.patch("/admin/orders/:id/edit"');
  const end = route.indexOf('router.post("/admin/orders/:id/difference-charge"');
  const edit = route.slice(start, end);
  assert.equal(edit.includes("planSellerOrderItemEdit"), true);
  assert.equal(edit.includes("paymentProofsDropped"), false);
  assert.equal(edit.includes("body.status"), false);
  assert.equal(edit.includes("body.paidAmount"), false);
  assert.equal(edit.includes("body.proofUrl"), false);
  assert.equal(edit.includes("body.proofUrls"), false);
  const updates = edit.slice(edit.indexOf("const updates:"), edit.indexOf("if (convertedShippingType)"));
  assert.equal(updates.includes("proofUrl"), false);
  assert.equal(updates.includes("proofUrls"), false);
  assert.equal(updates.includes("paidAmount"), false);
});

test("edição depois do abate de 50 não reabre o pedido de 150", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "paid",
    previousTotal: 150,
    newTotal: 150,
    paidAmount: 100,
    storeCreditUsed: 50,
    proofUrls: TWO_PROOFS,
  });
  assert.equal(plan.status, "paid");
  assert.equal(plan.mustResubmitProofs, false);
  assert.deepEqual(plan.proofUrls, TWO_PROOFS);
  assert.equal(openEditBalance({
    editDifferenceOpen: false, total: 150, paidAmount: 100, storeCreditUsed: 50 }), 0);
});

test("baixar o total para 120 devolve 30 do crédito e o PIX de 100 fica", () => {
  const adjustment = orderEditCoverageAdjustment({
    newTotal: 120,
    paidAmount: 100,
    storeCreditUsed: 50,
  });
  assert.equal(adjustment.creditReturned, 30);
  assert.equal(adjustment.paidSurplus, 0);
  assert.equal(adjustment.nextStoreCreditUsed, 20);
  assert.equal(planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "paid",
    previousTotal: 150,
    newTotal: 120,
    paidAmount: 100,
    storeCreditUsed: 50,
  }).status, "paid");
});

test("concluído com total ainda coberto não volta para pago", () => {
  assert.equal(nextStatusAfterOrderEdit({
    currentStatus: "completed",
    newTotal: 140,
    paidAmount: 200,
    isPaidStatus: true,
    previousTotal: 200,
  }), "completed");
});

test("pedido pago legado sem paidAmount devolve a sobra uma vez", () => {
  const start = { status: "paid", total: 440, paidAmount: null, storeCreditUsed: 0, editDifferenceOpen: false };
  const twice = applySerializedEdits({ start, merchandiseTotal: 350, times: 2 });
  assert.equal(twice.credited, 0);
  assert.equal(twice.pending, 90);
  assert.equal(twice.storeCreditFromEdit, 0);
  assert.equal(twice.paidAmount, 440);
  const kept = applySerializedEdits({ start, merchandiseTotal: 350, times: 2, skipWallet: true });
  assert.equal(kept.credited, 0);
  assert.equal(kept.pending, 90);
  assert.equal(kept.storeCreditFromEdit, 0);
  assert.equal(kept.paidAmount, 440);
});

test("comprovante com diferença aberta não marca pago e sem diferença segue a main", () => {
  const open = { status: "awaiting_payment", total: 1000, paidAmount: 200, subtotal: 1000, editDifferenceOpen: true };
  assert.equal(proofUploadKeepsOpenDifference(open), true);
  assert.equal(proofConfirmedPaidAmount(open), null);
  const firstProof = { status: "awaiting_payment", total: 180, paidAmount: null, subtotal: 180, editDifferenceOpen: false };
  assert.equal(openEditBalance(firstProof), 0);
  assert.equal(proofUploadKeepsOpenDifference(firstProof), false);
  assert.equal(proofConfirmedPaidAmount(firstProof), 180);
  const settled = { status: "paid", total: 200, paidAmount: 200, subtotal: 200, editDifferenceOpen: false };
  assert.equal(proofUploadKeepsOpenDifference(settled), false);
  assert.equal(proofConfirmedPaidAmount(settled), 200);
  const legacy = { status: "paid", total: 200, paidAmount: null, editDifferenceOpen: false };
  assert.equal(proofUploadKeepsOpenDifference(legacy), false);
  assert.equal(proofConfirmedPaidAmount(legacy), 200);
});

test("pedido sem diferença de edição segue o fluxo da main", () => {
  const waiting = { status: "awaiting_payment", total: 180, paidAmount: null, subtotal: 180, editDifferenceOpen: false };
  assert.equal(openEditBalance(waiting), 0);
  assert.equal(proofUploadKeepsOpenDifference(waiting), false);
  assert.equal(proofConfirmedPaidAmount(waiting), 180);
  const marked = reconcileManualPaidAmount({ isPrimary: false, order: waiting });
  assert.equal(marked.blocked, false);
  assert.equal(marked.paidAmount, 180);
  assert.equal(openEditBalance({
    editDifferenceOpen: false, status: "paid", total: 200, paidAmount: 50, subtotal: 200 }), 0);
  assert.equal(paidAmountForConfirmedPix({ gatewayAmount: 180, orderTotal: 180, existingPaidAmount: null }), "180.00");
  assert.equal(paidAmountForConfirmedPix({ gatewayAmount: 99999, orderTotal: 180, existingPaidAmount: null }), "180.00");
  assert.equal(cappedIncomingAmount({ gatewayAmount: 99999, ceiling: 50 }), 50);
  assert.equal(cappedIncomingAmount({ gatewayAmount: null, ceiling: 50 }), 50);
  assert.equal(cappedIncomingAmount({ gatewayAmount: 30, ceiling: 50 }), 30);
  const inflated = planDifferenceChargeApply({
    alreadyApplied: false,
    chargeAmount: 50,
    gatewayAmount: 99999,
    order: { status: "awaiting_payment", total: 150, paidAmount: 100, subtotal: 150, editDifferenceOpen: true },
  });
  assert.equal(inflated.addedAmount, 50);
  assert.equal(inflated.paidAmount, 150);
  assert.equal(legacyChargeCallbackMayApply({ tokenValid: false, chargeStatus: "awaiting_payment", hasOrder: false }), false);
  assert.equal(legacyChargeCallbackMayApply({ tokenValid: true, chargeStatus: "paid", hasOrder: false }), false);
  assert.equal(legacyChargeCallbackMayApply({ tokenValid: true, chargeStatus: "awaiting_payment", hasOrder: true, orderStatus: "paid" }), false);
  assert.equal(legacyChargeCallbackMayApply({ tokenValid: true, chargeStatus: "awaiting_payment", hasOrder: true, orderStatus: "awaiting_payment" }), true);
  assert.equal(recognizedOrderReceipt({ status: "paid", total: 180, paidAmount: 180, subtotal: 180 }), 180);
  assert.equal(isOpenShippingListOrder({
    editDifferenceOpen: false, status: "paid", enviado: false, total: 180, paidAmount: 180 }), true);
  assert.equal(editRaisesCoveredPrice({
    previous: waiting,
    merchandiseTotal: 200,
  }), false);
  assert.equal(editRaisesCoveredPrice({
    previous: { status: "pending", total: 70, paidAmount: null, storeCreditUsed: 30, subtotal: 100, editDifferenceOpen: false },
    merchandiseTotal: 120,
  }), false);
  assert.equal(editRaisesCoveredPrice({
    previous: { status: "paid", total: 200, paidAmount: 50, subtotal: 200, editDifferenceOpen: false },
    merchandiseTotal: 250,
  }), false);
  const covered = statusAfterDifferencePix({
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    editDifferenceOpen: true,
    subtotal: 150,
  }, 50);
  assert.equal(covered.status, "paid");
  assert.equal(covered.editDifferenceOpen, false);
});

test("PIX parcial e cartão não travam o envio", () => {
  assert.equal(openEditBalance({
    editDifferenceOpen: false, status: "paid", total: 200, paidAmount: 50, subtotal: 200 }), 0);
  assert.equal(openEditBalance({
    editDifferenceOpen: false, status: "pending", total: 200, paidAmount: 50, subtotal: 200 }), 0);
  assert.equal(openEditBalance({ status: "completed", total: 150, paidAmount: 100, subtotal: 150, editDifferenceOpen: true }), 50);
  assert.equal(recognizedOrderReceipt({ status: "completed", total: 150, paidAmount: 100, subtotal: 150 }), 100);
});

test("cobrança de diferença soma uma vez e o limitado não marca paga", () => {
  const order = {
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    subtotal: 150,
    editDifferenceOpen: true,
  };
  assert.equal(manualChargeMayMarkPaid(false), false);
  assert.equal(manualChargeMayMarkPaid(true), true);
  assert.equal(chargeStatusLeavePaidBlocked("paid", "pending"), true);
  assert.equal(chargeStatusLeavePaidBlocked("awaiting_payment", "paid"), false);
  const first = planDifferenceChargeApply({ alreadyApplied: false, chargeAmount: 50, order });
  assert.equal(first.applied, true);
  assert.equal(first.paidAmount, 150);
  assert.equal(first.editDifferenceOpen, false);
  const second = planDifferenceChargeApply({
    alreadyApplied: true,
    chargeAmount: 50,
    order: { ...order, paidAmount: first.paidAmount, status: first.status, editDifferenceOpen: false },
  });
  assert.equal(second.applied, false);
  assert.equal(second.paidAmount, 150);
  const repeatedCallback = planDifferenceChargeApply({
    alreadyApplied: true,
    chargeAmount: 50,
    gatewayAmount: 50,
    order: { ...order, paidAmount: 150, status: "paid", editDifferenceOpen: false },
  });
  assert.equal(repeatedCallback.applied, false);
  assert.equal(repeatedCallback.addedAmount, 0);
  assert.equal(differenceChargeMayPropagate({ status: "paid", alreadyApplied: false }), false);
  assert.equal(differenceChargeMayPropagate({ status: "awaiting_payment", alreadyApplied: false }), true);
  assert.deepEqual(chargeEventsToBroadcast({ becamePaid: true, becameCancelled: false }), ["charge_paid"]);
  assert.deepEqual(chargeEventsToBroadcast({ becamePaid: false, becameCancelled: true }), ["charge_status_updated"]);
  assert.deepEqual(chargeEventsToBroadcast({ becamePaid: false, becameCancelled: false }), []);
  const applySource = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "difference-charge-apply.ts"), "utf8");
  assert.match(applySource, /ne\(customChargesTable\.status, "paid"\)/);
  assert.match(applySource, /affectedRowsOf\(claimed\) !== 1/);
  const settled = applySource.slice(
    applySource.indexOf("if (!differenceChargeMayPropagate"),
    applySource.indexOf("if (input.onlyIfAwaitingPayment)"),
  );
  assert.match(settled, /saveMetadata\(\)/);
  assert.equal(settled.includes("ordersTable"), false);
  assert.equal(settled.includes("paidAmount"), false);
});

test("comprovante e PIX em cobrança já paga gravam o arquivo e não somam", () => {
  const paid = { status: "paid", total: 150, paidAmount: 150, subtotal: 150, editDifferenceOpen: false };
  const proof = planSettledChargeMetadata({
    existingTransactionId: "pix-1",
    proofUrl: "data:image/png;base64,novo",
    proofUrls: '["data:image/png;base64,novo"]',
  });
  assert.equal(proof.proofUrl, "data:image/png;base64,novo");
  assert.equal(proof.transactionId, null);
  assert.equal(proof.transactionConflict, false);
  assert.equal(differenceChargeMayPropagate({ status: "paid", alreadyApplied: true }), false);
  const money = planDifferenceChargeApply({ alreadyApplied: true, chargeAmount: 50, order: paid });
  assert.equal(money.applied, false);
  assert.equal(money.addedAmount, 0);
  assert.equal(money.paidAmount, 150);
  const firstPix = planSettledChargeMetadata({ existingTransactionId: null, incomingTransactionId: "pix-9" });
  assert.equal(firstPix.transactionId, "pix-9");
  assert.equal(firstPix.proofUrl, null);
  assert.equal(firstPix.transactionConflict, false);
  const samePix = planSettledChargeMetadata({ existingTransactionId: "pix-9", incomingTransactionId: "pix-9" });
  assert.equal(samePix.transactionId, null);
  assert.equal(samePix.transactionConflict, false);
  const otherPix = planSettledChargeMetadata({ existingTransactionId: "pix-9", incomingTransactionId: "pix-outro" });
  assert.equal(otherPix.transactionId, null);
  assert.equal(otherPix.transactionConflict, true);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const applySource = readFileSync(path.join(here, "difference-charge-apply.ts"), "utf8");
  assert.match(applySource, /transactionId existente mantido/);
  const chargeLock = applySource.indexOf('.for("update")');
  assert.ok(chargeLock >= 0 && applySource.indexOf("appendPaymentProof(", chargeLock) > chargeLock);
  const charges = readFileSync(path.join(here, "../routes/custom-charges.ts"), "utf8");
  const proofStart = charges.indexOf('router.patch("/admin/custom-charges/:id/proof"');
  const proofEnd = charges.indexOf('router.patch("/admin/custom-charges/:id/observation"');
  const proofRoute = charges.slice(proofStart, proofEnd);
  const limited = proofRoute.slice(proofRoute.indexOf("if (!isPrimary)"), proofRoute.indexOf("applyConfirmedDifferenceCharge"));
  assert.match(limited, /proofUrl: proofData/);
  assert.match(limited, /propagated: false/);
  assert.equal(limited.includes("paidAmount"), false);
  assert.equal(limited.includes("applyConfirmedDifferenceCharge"), false);
  assert.match(proofRoute, /PROOF_NOT_SAVED/);
  assert.match(proofRoute, /applied\.proofSaved/);
  assert.match(limited, /appendChargeProof/);
  assert.equal(proofRoute.includes("JSON.parse"), false);
  const orders = readFileSync(path.join(here, "../routes/orders.ts"), "utf8");
  const orderProof = orders.slice(
    orders.indexOf('router.patch("/admin/orders/:id/proof"'),
    orders.indexOf('router.patch("/admin/orders/:id/edit"'),
  );
  assert.ok(orderProof.indexOf("lockOrderForWallet") < orderProof.indexOf("appendPaymentProof"));
  assert.equal(orderProof.includes("JSON.parse"), false);
  const webhooks = readFileSync(path.join(here, "../routes/webhooks.ts"), "utf8");
  const generic = webhooks.slice(
    webhooks.indexOf("incomingTransactionId: transactionId"),
    webhooks.indexOf("incomingTransactionId: incomingTx"),
  );
  assert.ok(generic.indexOf("if (applied.applied") < generic.indexOf("ensureOrderCommission"));
  const direct = webhooks.slice(webhooks.indexOf("incomingTransactionId: incomingTx"));
  assert.ok(direct.indexOf("if (applied.duplicate || !applied.applied)") < direct.indexOf("ensureOrderCommission"));
});

test("admin principal envia a sobra uma vez e o limitado não passa da regra", () => {
  const first = planSurplusPayout({ pending: 90 });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.amount, 90);
  assert.equal(first.pendingAfter, 0);
  assert.equal(planSurplusPayout({ pending: first.pendingAfter }).ok, false);
  assert.equal(planSurplusPayout({ pending: 90, amount: 200 }).ok, false);
  assert.equal(manualChargeMayMarkPaid(false), false);
});

test("crédito Shopee já devolvido não entra de novo na edição para baixo", () => {
  const order = {
    status: "paid",
    total: 100,
    paidAmount: 100,
    subtotal: 100,
    editDifferenceOpen: false,
    shopeeRouteReturned: 100,
  };
  const withCredit = planOrderEditSurplusDisposition({ ...order, newTotal: 70 });
  assert.equal(withCredit.walletCredit, 0);
  assert.equal(withCredit.pendingIncrease, 0);
  const without = planOrderEditSurplusDisposition({ ...order, shopeeRouteReturned: 0, newTotal: 70 });
  assert.equal(without.walletCredit, 0);
  assert.equal(without.pendingIncrease, 30);
  assert.equal(shopeeRouteReturnedAmount({ shopeeWalletCreditedAt: null, total: 100, paidAmount: 100 }), 0);
  assert.equal(shopeeRouteReturnedAmount({ shopeeWalletCreditedAt: "2026-12-14", shopeeReturnedAmount: 100, total: 40, paidAmount: 100 }), 100);
  assert.equal(shopeeRouteReturnedAmount({
    shopeeSurplusQueuedAt: "2026-12-14",
    shopeeReturnedAmount: 100,
    total: 40,
    paidAmount: 100,
  }), 100);
  assert.equal(pendingSurplusTarget({
    status: "paid",
    paidAmount: 100,
    shopeeRouteReturned: 100,
    price: 40,
  }), 0);
  const sent = surplusPayoutReturnPatch({
    mode: "send",
    amount: 30,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
  });
  assert.equal(sent.storeCreditFromEdit, 30);
  assert.equal(pendingSurplusTarget({
    status: "paid",
    paidAmount: 100,
    storeCreditFromEdit: sent.storeCreditFromEdit,
    price: 50,
  }), 20);
  const afterSend = planOrderEditSurplusDisposition({
    status: "paid",
    total: 100,
    paidAmount: 100,
    subtotal: 100,
    storeCreditFromEdit: 30,
    surplusPendingReturn: 0,
    newTotal: 50,
    editDifferenceOpen: false,
  });
  assert.equal(afterSend.pendingIncrease, 20);
  assert.equal(afterSend.walletCredit, 0);
  const afterEdit = planOrderEditSurplusDisposition({
    status: "paid",
    total: 40,
    paidAmount: 100,
    subtotal: 40,
    shopeeRouteReturned: 100,
    editDifferenceOpen: false,
    newTotal: 40,
  });
  assert.equal(afterEdit.pendingIncrease, 0);
  assert.equal(afterEdit.walletCredit, 0);
  const twice = applySerializedEdits({
    start: {
      status: "paid",
      total: 40,
      paidAmount: 100,
      subtotal: 40,
      editDifferenceOpen: false,
      shopeeWalletCreditedAt: "2026-12-14",
      shopeeSurplusQueuedAt: "2026-12-14",
      shopeeReturnedAmount: 100,
      surplusPendingReturn: 0,
    },
    merchandiseTotal: 40,
    times: 2,
  });
  assert.equal(twice.pending, 0);
  assert.equal(twice.credited, 0);
});

test("dois envios concorrentes na mesma cobrança guardam os dois arquivos", async () => {
  const antigo = "data:image/png;base64,antigo";
  const um = "data:image/png;base64,um";
  const dois = "data:image/png;base64,dois";
  let row = { proofUrl: antigo, proofUrls: JSON.stringify([antigo]) };
  let tail = Promise.resolve();
  const save = (file: string) => {
    const job = tail.then(async () => {
      const merged = appendPaymentProof(row, file);
      row = { proofUrl: merged.proofUrl || file, proofUrls: JSON.stringify(merged.proofUrls) };
      return merged.proofUrls;
    });
    tail = job.then(() => undefined, () => undefined);
    return job;
  };
  await Promise.all([save(um), save(dois)]);
  const saved = appendPaymentProof(row, null).proofUrls;
  assert.deepEqual(saved, [antigo, um, dois]);
});

test("admin principal confirma diferença de 50 e a repetição não soma", () => {
  const order = {
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    subtotal: 150,
    editDifferenceOpen: true as const,
  };
  const first = reconcileManualPaidAmount({ isPrimary: true, order });
  assert.equal(first.blocked, false);
  assert.equal(first.confirmedDifference, 50);
  assert.equal(first.paidAmount, 150);
  assert.equal(first.editDifferenceOpen, false);
  assert.equal(amountStillToCollect({ ...order, paidAmount: first.paidAmount, editDifferenceOpen: false }) <= 0.01, true);
  assert.equal(manualPaidAuditDetail({
    confirmedDifference: first.confirmedDifference,
    who: "caju",
    fromStatus: "awaiting_payment",
    toStatus: "paid",
  }), "Confirmou diferença de R$ 50.00 por caju. De awaiting_payment para paid");
  const second = reconcileManualPaidAmount({
    isPrimary: true,
    order: { ...order, status: "paid", paidAmount: first.paidAmount, editDifferenceOpen: false },
  });
  assert.equal(second.paidAmount, 150);
  assert.equal(second.confirmedDifference, 0);
  assert.equal(second.editDifferenceOpen, false);
  assert.equal(proofConfirmedPaidAmount({
    ...order,
    status: "paid",
    paidAmount: first.paidAmount,
    editDifferenceOpen: false,
  }), 150);
  assert.equal(manualPaidAuditDetail({
    confirmedDifference: 0,
    who: "caju",
    fromStatus: "paid",
    toStatus: "paid",
  }), null);
  assert.equal(reconcileManualPaidAmount({ isPrimary: false, order }).blocked, true);
});

test("vendedor limitado de 200 para 1000 não zera a diferença", () => {
  const plan = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "paid",
    previousTotal: 200,
    newTotal: 1000,
    paidAmount: 200,
  });
  assert.equal(plan.status, "awaiting_payment");
  assert.equal(editRaisesCoveredPrice({
    previous: { status: "paid", total: 200, paidAmount: 200, editDifferenceOpen: false },
    merchandiseTotal: 1000,
  }), true);
  const order = { status: plan.status, total: 1000, paidAmount: 200, subtotal: 1000, editDifferenceOpen: true };
  assert.equal(reconcileManualPaidAmount({ isPrimary: false, order }).blocked, true);
  assert.equal(proofConfirmedPaidAmount(order), null);
  const primary = reconcileManualPaidAmount({ isPrimary: true, order });
  assert.equal(primary.blocked, false);
  assert.equal(primary.paidAmount, 1000);
  assert.equal(primary.confirmedDifference, 800);
  assert.equal(primary.editDifferenceOpen, false);
  assert.equal(coveredOrderAmount({ ...order, paidAmount: primary.paidAmount, editDifferenceOpen: false }) >= 1000, true);
  const again = reconcileManualPaidAmount({
    isPrimary: true,
    order: { ...order, status: "paid", paidAmount: primary.paidAmount, editDifferenceOpen: false },
  });
  assert.equal(again.paidAmount, 1000);
  assert.equal(again.confirmedDifference, 0);
  assert.equal(proofConfirmedPaidAmount({
    ...order,
    status: "paid",
    paidAmount: primary.paidAmount,
    editDifferenceOpen: false,
  }), 1000);
  assert.equal(reconcileManualPaidAmount({
    isPrimary: false,
    order: { status: "pending", total: 200, paidAmount: null, editDifferenceOpen: false },
  }).paidAmount, 200);
});

test("marcar pago de novo sem diferença não reescreve paidAmount", () => {
  const settled = {
    status: "completed" as const,
    total: 100,
    paidAmount: 70,
    storeCreditUsed: 30,
    subtotal: 100,
    editDifferenceOpen: false,
  };
  const primary = reconcileManualPaidAmount({ isPrimary: true, order: settled });
  const limited = reconcileManualPaidAmount({ isPrimary: false, order: settled });
  assert.equal(primary.blocked, false);
  assert.equal(primary.paidAmount, 70);
  assert.equal(primary.confirmedDifference, 0);
  assert.equal(limited.blocked, false);
  assert.equal(limited.paidAmount, 70);
  assert.equal(repeatPaidConfirmIsNoop({ status: "completed", confirmedDifference: 0 }), true);
  assert.equal(repeatPaidConfirmIsNoop({ status: "completed", confirmedDifference: 30 }), false);
  const open = {
    status: "completed" as const,
    total: 100,
    paidAmount: 70,
    subtotal: 100,
    editDifferenceOpen: true,
  };
  assert.equal(reconcileManualPaidAmount({ isPrimary: false, order: open }).blocked, true);
  const confirmed = reconcileManualPaidAmount({ isPrimary: true, order: open });
  assert.equal(confirmed.blocked, false);
  assert.equal(confirmed.paidAmount, 100);
  assert.equal(confirmed.confirmedDifference, 30);
});

test("concluir com sobra pendente e Shopee não infla a cobertura nem apaga a diferença à toa", () => {
  const order = coverageInputFromOrderRow({
    status: "paid",
    total: 150,
    subtotal: 150,
    paidAmount: 150,
    editDifferenceOpen: true,
    surplusPendingReturn: 40,
    shopeeReturnedAmount: 30,
    shopeeWalletCreditedAt: "2026-12-14",
  });
  assert.equal(order.surplusPendingReturn, 40);
  assert.equal(order.shopeeRouteReturned, 30);
  assert.equal(openEditBalance(order), 70);
  const primary = reconcileManualPaidAmount({ isPrimary: true, order });
  assert.equal(primary.blocked, false);
  assert.equal(primary.confirmedDifference, 70);
  assert.equal(primary.paidAmount, 220);
  assert.equal(primary.editDifferenceOpen, false);
  const blind = reconcileManualPaidAmount({
    isPrimary: true,
    order: coverageInputFromOrderRow({
      status: "paid",
      total: 150,
      subtotal: 150,
      paidAmount: 150,
      editDifferenceOpen: true,
    }),
  });
  assert.equal(blind.confirmedDifference, 0);
  assert.equal(blind.paidAmount, 150);
});

test("pedido quitado com Shopee não abre abate e o DRE não muda", () => {
  const row = {
    status: "paid" as const,
    total: 200,
    subtotal: 200,
    paidAmount: 200,
    editDifferenceOpen: false,
    shopeeReturnedAmount: 200,
    shopeeWalletCreditedAt: "2026-12-14",
  };
  const previous = recognizedOrderReceipt({
    status: "paid",
    total: 200,
    subtotal: 200,
    paidAmount: 200,
    editDifferenceOpen: false,
  });
  assert.equal(recognizedOrderReceipt(row), previous);
  assert.equal(previous, 200);
  const books = coverageInputFromOrderRow({ ...row, surplusPendingReturn: 80 });
  assert.equal(books.shopeeRouteReturned, 0);
  assert.equal(books.surplusPendingReturn, 0);
  assert.equal(remainingOrderPayable(books), 0);
  assert.equal(shippingBlockedByOpenDifference(row), false);
  assert.equal(isOpenShippingListOrder({
    status: "paid",
    enviado: false,
    total: 200,
    paidAmount: 200,
    editDifferenceOpen: false,
    shopeeReturnedAmount: 200,
  }), true);
});

test("marcador ligado com sobra trava o envio e o abate não quita se faltar", () => {
  const row = {
    status: "paid" as const,
    total: 100,
    subtotal: 100,
    paidAmount: 100,
    editDifferenceOpen: true,
    surplusPendingReturn: 30,
  };
  const cover = coverageInputFromOrderRow(row);
  assert.equal(openEditBalance(cover), 30);
  assert.equal(remainingOrderPayable(cover), 30);
  assert.equal(shippingBlockedByOpenDifference(row), true);
  assert.equal(isOpenShippingListOrder({
    status: "paid",
    enviado: false,
    total: 100,
    paidAmount: 100,
    editDifferenceOpen: true,
    surplusPendingReturn: 30,
  }), false);
  assert.equal(storeCreditMayClearEditDifference({
    before: row,
    nextStoreCreditUsed: 10,
    nextPaidAmount: 100,
    nextTotal: 100,
    nextStatus: "paid",
  }), false);
  assert.equal(storeCreditMayClearEditDifference({
    before: row,
    nextStoreCreditUsed: 30,
    nextPaidAmount: 100,
    nextTotal: 100,
    nextStatus: "paid",
  }), true);
});

test("PIX da diferença usa a cobertura e não deixa a trava presa", () => {
  const coveredByWallet = statusAfterDifferencePix({
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    storeCreditUsed: 50,
    subtotal: 150,
  }, 0);
  assert.equal(coveredByWallet.status, "paid");
  assert.equal(coveredByWallet.paidAmount, 100);
  const returned = statusAfterDifferencePix({
    status: "awaiting_payment",
    total: 150,
    paidAmount: 100,
    storeCreditFromEdit: 40,
    subtotal: 150,
  }, 50);
  assert.equal(returned.paidAmount, 150);
  assert.equal(returned.status, "awaiting_payment");
});

function paidHundred(overrides: Record<string, unknown> = {}) {
  return {
    status: "paid",
    total: 100,
    paidAmount: 100,
    subtotal: 100,
    storeCreditUsed: 0,
    storeCreditFromEdit: 0,
    storeCreditWithheldFromEdit: 0,
    surplusPendingReturn: 0,
    editDifferenceOpen: false as boolean | number | string | null,
    ...overrides,
  };
}

test("100 para 70 deixa sobra pendente e não credita a carteira", () => {
  const down = recomputeLockedOrderEdit({
    merchandiseTotal: 70,
    skipWallet: false,
    actor: { role: "admin", isPrimary: true },
    row: paidHundred(),
  });
  assert.equal(down.surplus.pendingAfter, 30);
  assert.equal(down.surplus.walletCredit, 0);
  assert.equal(down.editDifferenceOpen, false);
  assert.equal(down.status, "paid");
  assert.equal(down.storeCreditFromEdit, 0);
});

test("100 para 70 para 100 consome a sobra e volta a pago sem marcador", () => {
  const back = recomputeLockedOrderEdit({
    merchandiseTotal: 100,
    skipWallet: false,
    actor: { role: "admin", isPrimary: true },
    row: paidHundred({ total: 70, subtotal: 70, surplusPendingReturn: 30 }),
  });
  assert.equal(back.surplus.pendingAfter, 0);
  assert.equal(back.surplus.pendingConsumed, 30);
  assert.equal(back.surplus.openDifference, 0);
  assert.equal(back.editDifferenceOpen, false);
  assert.equal(back.status, "paid");
  assert.equal(back.surplus.walletCredit, 0);
  assert.equal(shippingBlockedByOpenDifference({
    ...paidHundred({ total: 100, subtotal: 100 }),
    editDifferenceOpen: back.editDifferenceOpen,
    surplusPendingReturn: back.surplus.pendingAfter,
  }), false);
});

test("100 para 70 para 130 consome a sobra e cobra só 30", () => {
  const up = recomputeLockedOrderEdit({
    merchandiseTotal: 130,
    skipWallet: false,
    actor: { role: "admin", isPrimary: true },
    row: paidHundred({ total: 70, subtotal: 70, surplusPendingReturn: 30 }),
  });
  assert.equal(up.surplus.pendingAfter, 0);
  assert.equal(up.surplus.pendingConsumed, 30);
  assert.equal(up.surplus.openDifference, 30);
  assert.equal(up.editDifferenceOpen, true);
  assert.equal(up.status, "awaiting_payment");
  assert.equal(up.surplus.walletCredit, 0);
});

test("100 para 130 abre diferença de 30 sem sobra", () => {
  const up = planOrderEditSettlement({
    newTotal: 130,
    currentStatus: "paid",
    isPaidStatus: true,
    previousTotal: 100,
    editDifferenceOpen: false,
    paidAmount: 100,
    total: 100,
    subtotal: 100,
    surplusPendingReturn: 0,
  });
  assert.equal(up.pendingAfter, 0);
  assert.equal(up.pendingConsumed, 0);
  assert.equal(up.openDifference, 30);
  assert.equal(up.editDifferenceOpen, true);
  assert.equal(up.status, "awaiting_payment");
  assert.equal(up.walletCredit, 0);
});

test("sobra já devolvida pelo admin principal não é reconsumida", () => {
  const back = recomputeLockedOrderEdit({
    merchandiseTotal: 100,
    skipWallet: false,
    actor: { role: "admin", isPrimary: true },
    row: paidHundred({
      total: 70,
      subtotal: 70,
      surplusPendingReturn: 0,
      storeCreditFromEdit: 30,
    }),
  });
  assert.equal(back.surplus.pendingConsumed, 0);
  assert.equal(back.surplus.pendingAfter, 0);
  assert.equal(back.storeCreditFromEdit, 30);
  assert.equal(back.surplus.openDifference, 30);
  assert.equal(back.editDifferenceOpen, true);
  const outside = recomputeLockedOrderEdit({
    merchandiseTotal: 100,
    skipWallet: false,
    actor: { role: "admin", isPrimary: true },
    row: paidHundred({
      total: 70,
      subtotal: 70,
      surplusPendingReturn: 0,
      storeCreditWithheldFromEdit: 30,
    }),
  });
  assert.equal(outside.surplus.pendingConsumed, 0);
  assert.equal(outside.storeCreditWithheldFromEdit, 30);
  assert.equal(outside.surplus.openDifference, 30);
});

test("checkout com carteira e PIX em aberto fica fora do resumo, do DRE e do histórico", () => {
  const checkout = {
    status: "awaiting_payment",
    total: 100,
    subtotal: 100,
    paidAmount: 0,
    storeCreditUsed: 30,
    editDifferenceOpen: false,
  };
  assert.equal(orderCountsInFinancialBooks(checkout), false);
  const edited = {
    status: "awaiting_payment",
    total: 130,
    subtotal: 130,
    paidAmount: 100,
    storeCreditUsed: 0,
    editDifferenceOpen: true,
  };
  assert.equal(orderCountsInFinancialBooks(edited), true);
  assert.equal(recognizedOrderReceipt(edited), 100);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../routes");
  const summary = readFileSync(path.resolve(root, "financial-summary.ts"), "utf8");
  const dre = readFileSync(path.resolve(root, "financial-dre.ts"), "utf8");
  for (const source of [summary, dre]) {
    assert.equal(source.includes("cast(${ordersTable.paidAmount}"), false);
    assert.match(source, /eq\(ordersTable\.status, "awaiting_payment"\)/);
    assert.match(source, /eq\(ordersTable\.editDifferenceOpen, true\)/);
  }
  assert.equal(summary.split("eq(ordersTable.editDifferenceOpen, true)").length - 1, 2);
});

test("duas edições 440 para 350 creditam 90 uma vez", async () => {
  const twice = applySerializedEdits({
    start: { status: "paid", total: 440, paidAmount: 440, storeCreditFromEdit: 0, storeCreditUsed: 0, subtotal: 440, editDifferenceOpen: false },
    merchandiseTotal: 350,
    times: 2,
  });
  assert.equal(twice.credited, 0);
  assert.equal(twice.pending, 90);
  assert.equal(twice.storeCreditFromEdit, 0);
  assert.equal(twice.total, 350);

  let row = { status: "paid", total: 440, paidAmount: 440, storeCreditFromEdit: 0, storeCreditUsed: 0, subtotal: 440, editDifferenceOpen: false as boolean | number | string | null, surplusPendingReturn: 0 };
  let locked = false;
  const waiters: Array<() => void> = [];
  async function withLock<T>(fn: () => Promise<T>): Promise<T> {
    while (locked) await new Promise<void>((resolve) => { waiters.push(resolve); });
    locked = true;
    try {
      return await fn();
    } finally {
      locked = false;
      const next = waiters.shift();
      next?.();
    }
  }
  async function edit() {
    return withLock(async () => {
      await Promise.resolve();
      const fresh = recomputeLockedOrderEdit({
        merchandiseTotal: 350,
        skipWallet: false,
        actor: { role: "admin", isPrimary: true },
        row,
      });
      row = {
        ...row,
        total: fresh.storedTotal,
        status: fresh.status,
        surplusPendingReturn: roundOrderMoney(roundOrderMoney(row.surplusPendingReturn) + fresh.surplus.pendingIncrease),
        storeCreditUsed: fresh.surplus.nextStoreCreditUsed,
      };
      return fresh.surplus.pendingIncrease;
    });
  }
  const [first, second] = await Promise.all([edit(), edit()]);
  assert.equal(roundOrderMoney(first + second), 90);
  assert.equal(roundOrderMoney(row.surplusPendingReturn), 90);
  assert.equal(row.storeCreditFromEdit, 0);
});

test("linha repetida não herda o desconto da primeira", () => {
  const stored = [
    { id: "a", lineDiscount: 10, selectedVariants: [{ groupName: "Dose", option: "5mg" }] },
    { id: "a", lineDiscount: 0, selectedVariants: [{ groupName: "Dose", option: "10mg" }] },
    { id: "b", lineDiscount: 4 },
  ];
  const sameLines = limitedLineDiscountsForEdit(stored, [
    { id: "a", selectedVariants: [{ groupName: "Dose", option: "5mg" }] },
    { id: "a", selectedVariants: [{ groupName: "Dose", option: "10mg" }] },
    { id: "b" },
  ]);
  assert.deepEqual(sameLines, [10, 0, 4]);
  const twins = limitedLineDiscountsForEdit(
    [{ id: "a", lineDiscount: 10 }, { id: "a", lineDiscount: 0 }],
    [{ id: "a" }, { id: "a" }],
  );
  assert.deepEqual(twins, [10, 0]);
  const copied = limitedLineDiscountsForEdit(stored, [
    { id: "a", selectedVariants: [{ groupName: "Dose", option: "5mg" }] },
    { id: "a", selectedVariants: [{ groupName: "Dose", option: "5mg" }] },
  ]);
  assert.deepEqual(copied, [0, 0]);
  const removed = limitedLineDiscountsForEdit(
    [{ id: "a", lineDiscount: 10 }, { id: "a", lineDiscount: 0 }],
    [{ id: "a" }],
  );
  assert.deepEqual(removed, [0]);
});

test("vendedor limitado não muda desconto, e-mail nem CPF, e a sobra não segue o corpo", () => {
  assert.equal(resolveOrderEditDiscount({
    isPrimary: false,
    bodyDiscountPresent: true,
    bodyDiscount: 80,
    storedDiscount: 0,
  }), 0);
  const contact = resolveOrderEditContactWrite({
    isPrimary: false,
    bodyEmailPresent: true,
    bodyDocumentPresent: true,
    bodyEmail: "vendedor@loja.com",
    bodyDocument: "98765432100",
    storedEmail: "cliente@loja.com",
    storedDocument: "12345678901",
  });
  assert.equal(contact.writeEmail, undefined);
  assert.equal(contact.writeDocument, undefined);
  assert.equal(contact.creditEmail, "cliente@loja.com");
  assert.equal(contact.creditDocument, "12345678901");
  assert.equal(orderEditLineDiscountSource({
    isPrimary: false,
    bodyLineDiscount: 50,
    storedLineDiscount: 0,
  }), 0);
  const freeze = nextSurplusCreditFreeze({
    pendingBefore: 0,
    pendingAfter: 90,
    frozen: { userId: null, email: null, document: null },
    stored: { userId: null, email: contact.creditEmail, document: contact.creditDocument },
  });
  assert.equal(freeze?.email, "cliente@loja.com");
  assert.equal(freeze?.document, "12345678901");
  const payout = surplusCreditTarget({
    frozen: freeze!,
    stored: { userId: null, email: "vendedor@loja.com", document: "98765432100" },
  });
  assert.equal(payout.email, "cliente@loja.com");
  assert.equal(payout.document, "12345678901");
  assert.equal(planOrderEditSurplusDisposition({
    newTotal: 350,
    paidAmount: 440,
    storeCreditFromEdit: 0,
    skipWallet: false,
  }).walletCredit, 0);
});

test("admin principal altera desconto e cadastro, e a sobra continua no cliente gravado", () => {
  assert.equal(resolveOrderEditDiscount({
    isPrimary: true,
    bodyDiscountPresent: true,
    bodyDiscount: 10,
    storedDiscount: 0,
  }), 10);
  const contact = resolveOrderEditContactWrite({
    isPrimary: true,
    bodyEmailPresent: true,
    bodyDocumentPresent: true,
    bodyEmail: "novo@loja.com",
    bodyDocument: "11122233344",
    storedEmail: "cliente@loja.com",
    storedDocument: "12345678901",
  });
  assert.equal(contact.writeEmail, "novo@loja.com");
  assert.equal(contact.writeDocument, "11122233344");
  assert.equal(contact.creditEmail, "cliente@loja.com");
  const freeze = nextSurplusCreditFreeze({
    pendingBefore: 0,
    pendingAfter: 40,
    frozen: { userId: null, email: null, document: null },
    stored: { userId: "conta-cliente", email: contact.creditEmail, document: contact.creditDocument },
  });
  assert.equal(freeze?.userId, "conta-cliente");
  assert.equal(freeze?.email, "cliente@loja.com");
  const later = surplusCreditTarget({
    frozen: freeze!,
    stored: { userId: null, email: contact.writeEmail, document: contact.writeDocument },
  });
  assert.equal(later.email, "cliente@loja.com");
  assert.equal(later.userId, "conta-cliente");
  const alreadyPending = nextSurplusCreditFreeze({
    pendingBefore: 40,
    pendingAfter: 40,
    frozen: { userId: null, email: null, document: null },
    stored: { userId: null, email: "cliente@loja.com", document: "12345678901" },
  });
  assert.equal(alreadyPending?.email, "cliente@loja.com");
  assert.equal(nextSurplusCreditFreeze({
    pendingBefore: 40,
    pendingAfter: 40,
    frozen: { userId: null, email: "cliente@loja.com", document: null },
    stored: { userId: null, email: "novo@loja.com", document: null },
  }), null);
  assert.equal(surplusCreditTarget({
    frozen: { userId: null, email: "cliente@loja.com", document: null },
    stored: { userId: null, email: "novo@loja.com", document: null },
  }).email, "cliente@loja.com");
  const cleared = nextSurplusCreditFreeze({
    pendingBefore: 40,
    pendingAfter: 0,
    frozen: freeze!,
    stored: { userId: "conta-cliente", email: "cliente@loja.com", document: "12345678901" },
  });
  assert.deepEqual(cleared, { userId: null, email: null, document: null });
});

test("rotas de envio recusam diferença aberta e o webhook da transportadora não", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../routes");
  const orders = readFileSync(path.join(root, "orders.ts"), "utf8");
  const envio = readFileSync(path.join(root, "envioecom.ts"), "utf8");
  const superfrete = readFileSync(path.join(root, "superfrete.ts"), "utf8");
  const webhooks = readFileSync(path.join(root, "webhooks.ts"), "utf8");
  function slice(source: string, start: string, end: string) {
    const from = source.indexOf(start);
    assert.ok(from >= 0, start);
    const until = source.indexOf(end, from + start.length);
    return source.slice(from, until > from ? until : undefined);
  }
  for (const start of [
    'router.put("/admin/orders/:id/shipments"',
    'router.patch("/admin/orders/:id/manual-tracking"',
    'router.patch("/admin/orders/:id/tracking-code"',
  ]) {
    assert.match(slice(orders, start, "\nrouter."), /shippingBlockedByOpenDifference/);
  }
  const statusRoute = slice(orders, 'router.patch("/admin/orders/:id/status"', "\nrouter.");
  assert.match(statusRoute, /reconcileManualPaidAmount/);
  assert.match(statusRoute, /coverageInputFromOrderRow\(locked\)/);
  assert.match(orders, /remainingOrderPayable\(coverageInputFromOrderRow\(order\)\)/);
  assert.match(orders, /storeCreditOutcomeAfterDebit/);
  assert.match(slice(orders, "apply-store-credit", 'router.patch("/admin/orders/:id/status"'), /next\.fullyCovered && !wasAlreadyPaid/);
  assert.match(statusRoute, /surplusPendingReturn: ordersTable.surplusPendingReturn/);
  assert.match(statusRoute, /shopeeReturnedAmount: ordersTable.shopeeReturnedAmount/);
  assert.match(statusRoute, /editDifferenceOpen: ordersTable.editDifferenceOpen/);
  assert.match(statusRoute, /lockOrderForWallet/);
  assert.match(statusRoute, /manualPaidAuditDetail/);
  assert.match(statusRoute, /notInArray\(ordersTable\.status, \["paid", "completed"\]\)/);
  assert.match(statusRoute, /eq\(ordersTable\.status, locked\.status\)/);
  const firstPaid = statusRoute.slice(statusRoute.indexOf("const cardFields"), statusRoute.indexOf("paidToCompleted && !markerOn"));
  assert.match(firstPaid, /cardInstallmentsActual/);
  assert.match(firstPaid, /cardInstallmentValue/);
  assert.match(firstPaid, /cardTotalActual/);
  assert.match(firstPaid, /\.\.\.cardFields/);
  const limitedComplete = statusRoute.indexOf("paidToCompleted && markerOn && !isPrimaryAdmin");
  const fastComplete = statusRoute.indexOf("paidToCompleted && !markerOn");
  const settleComplete = statusRoute.indexOf("paidToCompleted && markerOn && isPrimaryAdmin");
  assert.ok(limitedComplete >= 0 && limitedComplete < fastComplete && fastComplete < settleComplete);
  const paidToCompleted = statusRoute.slice(fastComplete, settleComplete);
  assert.match(paidToCompleted, /eq\(ordersTable\.status, "paid"\)/);
  assert.match(paidToCompleted, /status: "completed"/);
  assert.match(paidToCompleted, /\.\.\.cardFields/);
  assert.equal(paidToCompleted.includes("paidAmount"), false);
  assert.match(paidToCompleted, /effects = false/);
  assert.equal(paidToCompleted.includes("incrementCouponUse"), false);
  assert.equal(paidToCompleted.includes("ensureOrderCommission"), false);
  assert.equal(paidToCompleted.includes("consumePromoStockForPaidOrder"), false);
  const settle = statusRoute.slice(settleComplete, statusRoute.indexOf("openDue && isPrimaryAdmin"));
  assert.match(settle, /status: "completed"/);
  assert.match(settle, /editDifferenceOpen: false/);
  assert.match(settle, /paidAmount/);
  assert.match(settle, /\.\.\.cardFields/);
  assert.match(settle, /eq\(ordersTable\.status, "paid"\)/);
  assert.match(settle, /effects = false/);
  assert.equal(settle.includes("incrementCouponUse"), false);
  assert.equal(settle.includes("consumePromoStockForPaidOrder"), false);
  assert.match(statusRoute, /A diferença continua aberta/);
  assert.match(statusRoute, /paidCommit\.effects/);
  assert.match(statusRoute, /mysqlAffectedRows\(updateResult\)/);
  const paidEffects = statusRoute.slice(statusRoute.indexOf("paidCommit = decided"));
  assert.ok(paidEffects.indexOf("incrementCouponUse") > 0);
  assert.ok(paidEffects.indexOf("consumePromoStockForPaidOrder") > 0);
  assert.ok(paidEffects.indexOf("queueOrderPaidWhatsapp") > 0);
  assert.match(paidEffects, /paidCommit\.wasAlreadyPaid/);
  assert.match(paidEffects, /paidCommit\?\.couponCode/);
  const proofRoute = slice(orders, 'router.patch("/admin/orders/:id/proof"', "\nrouter.");
  assert.match(proofRoute, /proofConfirmedPaidAmount/);
  assert.match(proofRoute, /proofUploadKeepsOpenDifference/);
  assert.match(proofRoute, /editDifferenceOpen: ordersTable.editDifferenceOpen/);
  assert.match(proofRoute, /lockOrderForWallet/);
  const charges = readFileSync(path.join(root, "custom-charges.ts"), "utf8");
  const statusCharge = slice(charges, 'router.patch("/admin/custom-charges/:id/status"', "\nrouter.");
  assert.match(statusCharge, /manualChargeMayMarkPaid/);
  assert.match(statusCharge, /chargeStatusLeavePaidBlocked/);
  assert.match(statusCharge, /applyConfirmedDifferenceCharge/);
  assert.match(statusCharge, /ne\(customChargesTable\.status, "paid"\)/);
  assert.match(statusCharge, /409/);
  const callback = slice(charges, 'router.post("/custom-charges/callback/:token/:chargeId"', "\nrouter.");
  assert.ok(callback.indexOf("hasValidWebhookSecret") < callback.indexOf("applyConfirmedDifferenceCharge"));
  assert.ok(callback.indexOf("hasValidDirectToken") < callback.indexOf("applyConfirmedDifferenceCharge"));
  assert.match(callback, /status\(401\)/);
  assert.match(callback, /gatewayAmount: null/);
  assert.equal(callback.includes("body.amount"), false);
  assert.match(callback, /onlyIfAwaitingPayment: true/);
  assert.equal(callback.slice(0, callback.indexOf("applyConfirmedDifferenceCharge")).includes("ordersTable"), false);
  assert.match(callback, /O status do pedido não é lido nesta rota/);
  const applySource = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "difference-charge-apply.ts"), "utf8");
  const lockedApply = applySource.slice(applySource.indexOf("onlyIfAwaitingPayment"));
  assert.ok(lockedApply.indexOf('.for("update")') < lockedApply.indexOf("legacyChargeCallbackMayApply"));
  assert.equal(lockedApply.includes("orderStatus: null"), false);
  assert.match(lockedApply, /orderStatus: order\.status/);
  assert.match(lockedApply, /eq\(ordersTable\.status, "awaiting_payment"\)/);
  assert.match(orders, /surplus-return/);
  assert.match(orders, /planSurplusPayout/);
  assert.match(orders, /PRIMARY_REQUIRED/);
  const surplusReturn = slice(orders, 'router.post("/admin/orders/:id/surplus-return"', "\nrouter.");
  assert.equal(surplusReturn.includes("req.body.clientEmail"), false);
  assert.equal(surplusReturn.includes("req.body.clientDocument"), false);
  assert.match(surplusReturn, /surplusCreditTarget/);
  assert.match(surplusReturn, /orderActivityTable/);
  assert.match(surplusReturn, /scope\.username/);
  const editRoute = slice(orders, 'router.patch("/admin/orders/:id/edit"', "\nrouter.");
  assert.match(editRoute, /resolveOrderEditDiscount/);
  assert.match(editRoute, /resolveOrderEditContactWrite/);
  assert.match(editRoute, /orderEditLineDiscountSource/);
  assert.match(editRoute, /limitedLineDiscountsForEdit/);
  assert.match(editRoute, /nextSurplusCreditFreeze/);
  assert.match(editRoute, /isPrimaryEditor/);
  assert.match(editRoute, /eq\(ordersTable\.surplusPendingReturn, locked\.surplusPendingReturn/);
  assert.match(editRoute, /SURPLUS_RACE/);
  assert.equal(editRoute.includes("clientEmail: nextClientEmail"), false);
  assert.equal(editRoute.includes("clientDocument: nextClientDocument"), false);
  const surplusLib = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "order-edit-surplus.ts"), "utf8");
  assert.match(surplusLib, /const credited = 0/);
  assert.equal(surplusLib.includes("applyStoreCredit"), false);
  const claim = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "claim-guest-orders.ts"), "utf8");
  assert.equal(claim.includes("creditOrderEditSurplus"), false);
  assert.equal(claim.includes("applyStoreCredit"), false);
  assert.equal(webhooks.includes("order_edit_surplus"), false);
  const preconfirm = readFileSync(path.join(root, "payment-preconfirm.ts"), "utf8");
  assert.equal(preconfirm.includes("order_edit_surplus"), false);
  const approve = slice(preconfirm, "async function review", "async function ");
  assert.ok(approve.indexOf('.for("update")') < approve.indexOf("reconcileManualPaidAmount"));
  assert.match(approve, /editDifferenceOpen: plan.editDifferenceOpen/);
  assert.match(approve, /manualPaidAuditDetail/);
  assert.match(approve, /scope\.username/);
  const proofCharge = slice(charges, 'router.patch("/admin/custom-charges/:id/proof"', "\nrouter.");
  assert.match(proofCharge, /propagated: false/);
  assert.match(proofCharge, /applyConfirmedDifferenceCharge/);
  assert.match(webhooks, /applyConfirmedDifferenceCharge/);
  assert.match(webhooks, /charge_paid/);
  assert.match(webhooks, /charge_status_updated/);
  assert.ok(webhooks.indexOf("applyConfirmedDifferenceCharge") < webhooks.lastIndexOf("charge_paid"));
  const shopee = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "shopee-route.ts"), "utf8");
  assert.match(shopee, /shippingBlockedByOpenDifference/);
  const creditShopee = shopee.slice(shopee.indexOf("export async function creditShopeeRouteWallet"));
  assert.ok(creditShopee.indexOf('.for("update")') < creditShopee.indexOf("shopeeReturnedAmount:"));
  assert.match(creditShopee, /isNull\(ordersTable.shopeeSurplusQueuedAt\)/);
  const markSent = slice(shopee, "export async function markOrderEnviadoWithoutInventory", "const shopeeRouteInboundStore");
  assert.ok(markSent.indexOf('.for("update")') < markSent.indexOf("shippingBlockedByOpenDifference"));
  assert.match(markSent, /db\.transaction/);
  const diffCharge = slice(orders, 'router.post("/admin/orders/:id/difference-charge"', "\nrouter.");
  assert.match(diffCharge, /openEditBalance/);
  assert.match(diffCharge, /409/);
  assert.equal(diffCharge.includes("req.body as { amount"), false);
  assert.match(diffCharge, /Não foi possível gerar o PIX da diferença/);
  assert.ok(diffCharge.indexOf("console.error") < diffCharge.indexOf("Não foi possível gerar o PIX da diferença"));
  const proofOrder = slice(orders, 'router.patch("/admin/orders/:id/proof"', "\nrouter.");
  assert.match(proofOrder, /adminProofDataError/);
  const auth = readFileSync(path.resolve(root, "admin-auth.ts"), "utf8");
  assert.match(auth, /isPrimary: Boolean\(loaded\.user\.isPrimary\)/);
  assert.match(auth, /!loaded\.user\.isPrimary/);
  assert.equal(slice(auth, "export async function requirePrimaryAdmin", "export async function getSessionInfo").includes("sessionRows[0].isPrimary"), false);
  const schema = readFileSync(path.resolve(path.dirname(root), "runtime-schema.ts"), "utf8");
  assert.match(schema, /mysqlErrno\(err\) === 1060/);
  assert.match(schema, /edit_difference_open/);
  assert.match(schema, /shopee_returned_amount/);
  assert.match(schema, /order_balance_applied/);
  const publicCharge = slice(charges, 'router.post("/custom-charges"', "\nrouter.");
  assert.match(publicCharge, /acceptedPublicSellerCode/);
  assert.match(proofCharge, /adminProofDataError/);
  assert.ok(proofRoute.indexOf("if (!keepOpenDifference)") < proofRoute.indexOf("consumePromoStockForPaidOrder"));
  assert.ok(proofRoute.indexOf("if (!keepOpenDifference)") < proofRoute.indexOf("order_paid"));
  const editTx = slice(orders, "saveOrderEditWithSurplus", "syncPageStockReservationsToLines");
  assert.match(editTx, /recomputeLockedOrderEdit/);
  assert.match(editTx, /plan: ready\.surplus/);
  assert.match(editTx, /editDifferenceOpen/);
  assert.match(editTx, /surplus\.pendingAfter/);
  assert.match(editTx, /surplus\.pendingConsumed/);
  assert.match(editTx, /orderActivityTable/);
  assert.match(slice(orders, "apply-store-credit", 'router.patch("/admin/orders/:id/status"'), /freshRemaining/);
  assert.match(slice(orders, "loadPinnedUnshippedOrders", "return [...pinned, ...splitPinned]"), /coverageInputFromOrderRow\(row\)/);
  assert.match(slice(envio, 'router.post("/admin/envioecom/orders/:id/labels"', "\nrouter."), /shippingBlockedByOpenDifference/);
  assert.match(slice(envio, 'router.post("/admin/envioecom/orders/:id/sync"', "\nrouter."), /shippingBlockedByOpenDifference/);
  assert.match(slice(superfrete, 'router.post("/admin/superfrete/orders/:id/labels"', "\nrouter."), /shippingBlockedByOpenDifference/);
  assert.match(slice(superfrete, 'router.post("/admin/superfrete/orders/:id/sync"', "\nrouter."), /shippingBlockedByOpenDifference/);
  assert.equal(webhooks.includes("OPEN_BALANCE"), false);
  assert.equal(slice(envio, 'router.post("/webhook/envioecom"', "\nrouter.").includes("openEditBalance"), false);
});
