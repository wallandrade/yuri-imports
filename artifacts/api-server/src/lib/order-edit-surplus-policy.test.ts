import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isOpenShippingListOrder } from "./order-shipments-logic";
import {
  amountStillToCollect,
  computeOrderEditSurplus,
  coveredOrderAmount,
  effectivePrepaidAmount,
  listPaymentProofs,
  nextStatusAfterOrderEdit,
  paidAmountForConfirmedPix,
  pendingNetEditSettlement,
  walletRefundBlocksEdit,
  openEditBalance,
  orderEditCoverageAdjustment,
  planOrderEditSurplusDisposition,
  planSellerOrderItemEdit,
  recognizedOrderReceipt,
  shouldFillMissingPaidAmount,
} from "./order-edit-surplus-policy";
import { buildDre } from "./financial-dre";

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
  assert.equal(openEditBalance({ status: "paid", total: 200, paidAmount: null }), 0);
  assert.equal(recognizedOrderReceipt({ status: "paid", total: 200, paidAmount: null }), 200);
  assert.equal(isOpenShippingListOrder({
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
  assert.equal(open.walletCredit, 20);
  assert.equal(open.nextStoreCreditUsed, 10);
  assert.equal(open.fromEditIncrease, 0);
  const kept = planOrderEditSurplusDisposition({
    newTotal: 80,
    paidAmount: 70,
    storeCreditUsed: 30,
    skipWallet: true,
  });
  assert.equal(kept.walletCredit, 0);
  assert.equal(kept.nextStoreCreditUsed, 10);
  assert.equal(kept.withheldIncrease, 0);
  const keptPix = planOrderEditSurplusDisposition({
    newTotal: 50,
    paidAmount: 70,
    storeCreditUsed: 30,
    skipWallet: true,
  });
  assert.equal(keptPix.walletCredit, 0);
  assert.equal(keptPix.nextStoreCreditUsed, 0);
  assert.equal(keptPix.withheldIncrease, 20);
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
  assert.equal(openEditBalance({ total: 150, paidAmount: 100 }), 50);
  assert.equal(recognizedOrderReceipt({ total: 150, paidAmount: 100 }), 100);
  assert.equal(isOpenShippingListOrder({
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
  assert.ok((blocked?.storedTotal ?? 0) !== 0 || (blocked?.storedTotal ?? 0) === 30);
  assert.notEqual(blocked?.storedTotal, 0);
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

test("o DRE inclui awaiting_payment quitado só com crédito", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const route = readFileSync(path.join(here, "../routes/financial-dre.ts"), "utf8");
  assert.equal(route.includes("storeCreditUsed"), true);
  assert.equal(recognizedOrderReceipt({
    status: "awaiting_payment",
    total: 150,
    paidAmount: null,
    storeCreditUsed: 100,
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
  assert.equal(openEditBalance({ total: 150, paidAmount: 100, storeCreditUsed: 50 }), 0);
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
