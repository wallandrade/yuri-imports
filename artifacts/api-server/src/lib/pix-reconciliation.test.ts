import assert from "node:assert/strict";
import test from "node:test";

import { groupStatementLineFitid, type AppliedDeposit } from "./group-statement-deposits";
import {
  buildPixReconciliation,
  type PixReconInput,
  type PixReconLine,
  type PixReconOrder,
} from "./pix-reconciliation";

function order(over: Partial<PixReconOrder> & { id: string; totalCents: number }): PixReconOrder {
  return {
    orderNumber: Number(over.id.replace(/\D/g, "")) || null,
    clientName: "Maria Silva",
    createdAt: "2026-12-24T13:00:00.000Z",
    paymentStatus: "pending",
    bankDepositMatchStatus: null,
    bankDepositFitid: null,
    bankDepositAmountCents: null,
    bankDepositPayerName: null,
    bankDepositPostedAt: null,
    isPixChave: true,
    ...over,
  };
}

function line(over: Partial<PixReconLine> & { id: string; amountCents: number }): PixReconLine {
  return {
    dedupeKey: `bmcp:${over.id}`,
    postedDate: "2026-12-24",
    postedTime: "10:05",
    payerName: "MARIA SILVA",
    ...over,
  };
}

function base(over: Partial<PixReconInput>): PixReconInput {
  return {
    fromYmd: "2026-12-18",
    toYmd: "2026-12-24",
    orders: [],
    lines: [],
    applied: [],
    claimByLineId: new Map(),
    kaAmountsCents: new Set(),
    proofCheckByOrderId: new Map(),
    holdsByOrderId: new Map(),
    ...over,
  };
}

test("depósito 100% gravado com o valor do pedido = conferido", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74000, bankDepositMatchStatus: "confirmed_100", bankDepositFitid: "bmcp:x", bankDepositAmountCents: 74000 })],
  }));
  assert.equal(r.items[0]!.status, "conferido");
  assert.equal(r.totals.conferidoCents, 74000);
  assert.equal(r.totals.ordersCents, 74000);
});

test("depósito gravado com outro valor = divergente", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74000, bankDepositMatchStatus: "ok", bankDepositFitid: "abc", bankDepositAmountCents: 70000 })],
  }));
  assert.equal(r.items[0]!.status, "divergente");
});

test("sem Pix no extrato = pendente", () => {
  const r = buildPixReconciliation(base({ orders: [order({ id: "o1", totalCents: 75000 })] }));
  assert.equal(r.items[0]!.status, "pendente");
  assert.equal(r.totals.pendenteCents, 75000);
});

test("comprovante repetido em outro pedido = duplicado", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 75000 })],
    holdsByOrderId: new Map([["o1", [{ source: "whatsapp_group", otherOrderId: "o9", otherOrderNumber: "9" }]]]),
  }));
  assert.equal(r.items[0]!.status, "duplicado");
  assert.equal(r.totals.revisarCents, 75000);
});

test("conferência barrada por Pix já usado em outro pedido = duplicado", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 75000 })],
    proofCheckByOrderId: new Map([["o1", { status: "needs_review", reason: "deposit_other_order" }]]),
  }));
  assert.equal(r.items[0]!.status, "duplicado");
});

test("comprovante em revisão por outro pagador = divergente", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 75000 })],
    proofCheckByOrderId: new Map([["o1", { status: "needs_review", reason: "payer_mismatch" }]]),
  }));
  assert.equal(r.items[0]!.status, "divergente");
});

test("linha reservada pelo comprovante deste pedido = conferido", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 75000 })],
    lines: [line({ id: "l1", amountCents: 75000, payerName: "JOSE OUTRO" })],
    claimByLineId: new Map([["l1", "o1"]]),
  }));
  assert.equal(r.items[0]!.status, "conferido");
  assert.equal(r.unidentified.length, 0);
});

test("Pix menor com o nome do cliente = parcial; não vira não identificado", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 75000 })],
    lines: [line({ id: "l1", amountCents: 40000 })],
  }));
  assert.equal(r.items[0]!.status, "parcial");
  assert.equal(r.unidentified.length, 0);
});

test("Pix exato de outro pedido do mesmo cliente não vira parcial do pedido maior", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 75000 }), order({ id: "o2", totalCents: 40000 })],
    lines: [line({ id: "l1", amountCents: 40000 })],
  }));
  const byId = new Map(r.items.map((item) => [item.orderId, item]));
  assert.equal(byId.get("o1")!.status, "pendente");
  assert.equal(byId.get("o2")!.status, "divergente"); // achado, ainda sem confirmação automática
});

test("Pix do mesmo valor com outro nome = divergente (terceiro)", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 75000 })],
    lines: [line({ id: "l1", amountCents: 75000, payerName: "PEDRO SOUZA" })],
  }));
  assert.equal(r.items[0]!.status, "divergente");
  assert.match(r.items[0]!.reason, /terceiro/);
});

test("Pix fora da janela do pedido (antes do pedido) não conta", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 75000, createdAt: "2026-12-24T13:00:00.000Z" })],
    lines: [line({ id: "l1", amountCents: 75000, postedDate: "2026-12-22" })],
  }));
  assert.equal(r.items[0]!.status, "pendente");
});

test("não identificado: só centavos pares, sem reserva, sem depósito, fora de valor da Ka", () => {
  const applied: AppliedDeposit[] = [{
    orderId: "oX", orderNumber: 1, createdAt: null, fitid: groupStatementLineFitid("bmcp:used"),
    amountCents: 12000, postedAt: "2026-12-24", payerName: "ANA",
  }];
  const r = buildPixReconciliation(base({
    lines: [
      line({ id: "free", amountCents: 5000, payerName: "ANA" }),
      line({ id: "odd", amountCents: 5001, payerName: "BIA" }),
      line({ id: "ka", amountCents: 8000, payerName: "CAIO" }),
      line({ id: "claimed", amountCents: 9000, payerName: "DANI" }),
      line({ id: "used", dedupeKey: "bmcp:used", amountCents: 12000, payerName: "ANA" }),
      line({ id: "old", amountCents: 6000, payerName: "EVA", postedDate: "2026-12-10" }),
    ],
    applied,
    kaAmountsCents: new Set([8000]),
    claimByLineId: new Map([["claimed", "ka:7"]]),
  }));
  assert.deepEqual(r.unidentified.map((u) => u.lineId), ["free"]);
  assert.equal(r.totals.unidentifiedCents, 5000);
});

test("mesmo Pix gravado pelo OFX (outra origem) não aparece como livre", () => {
  const applied: AppliedDeposit[] = [{
    orderId: "oX", orderNumber: 1, createdAt: null, fitid: "OFX123",
    amountCents: 5000, postedAt: "2026-12-24", payerName: "ANA PAULA",
  }];
  const r = buildPixReconciliation(base({
    lines: [line({ id: "l1", amountCents: 5000, payerName: "ANA PAULA" })],
    applied,
  }));
  assert.equal(r.unidentified.length, 0);
});

test("pedido de antes do período não entra na lista, mas segura o Pix do período", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 5000, createdAt: "2026-12-16T13:00:00.000Z" })],
    lines: [line({ id: "l1", amountCents: 5000, postedDate: "2026-12-18" })],
  }));
  assert.equal(r.items.length, 0);
  assert.equal(r.unidentified.length, 0);
});

test("nada é escrito: entrada não muda", () => {
  const input = base({
    orders: [order({ id: "o1", totalCents: 75000 })],
    lines: [line({ id: "l1", amountCents: 40000 })],
  });
  const snapshot = JSON.stringify({ orders: input.orders, lines: input.lines });
  buildPixReconciliation(input);
  assert.equal(JSON.stringify({ orders: input.orders, lines: input.lines }), snapshot);
});

test("um Pix livre vira sugestão de um pedido só (o mais antigo)", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 75000, createdAt: "2026-12-23T13:00:00.000Z" }),
      order({ id: "o2", totalCents: 90000, createdAt: "2026-12-24T09:00:00.000Z" }),
    ],
    lines: [line({ id: "l1", amountCents: 40000 })],
  }));
  const byId = new Map(r.items.map((item) => [item.orderId, item]));
  assert.equal(byId.get("o1")!.status, "parcial");
  assert.equal(byId.get("o2")!.status, "pendente");
  assert.equal(r.unidentified.length, 0);
});

test("dois Pix de terceiro do mesmo valor não viram sugestão de dois pedidos", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 75000, createdAt: "2026-12-23T13:00:00.000Z" }),
      order({ id: "o2", totalCents: 75000, clientName: "Joana Lima", createdAt: "2026-12-24T09:00:00.000Z" }),
    ],
    lines: [line({ id: "l1", amountCents: 75000, payerName: "PEDRO SOUZA" })],
  }));
  const byId = new Map(r.items.map((item) => [item.orderId, item]));
  assert.equal(byId.get("o1")!.status, "divergente");
  assert.equal(byId.get("o2")!.status, "pendente");
});

test("todos os Pix com o nome do cliente ficam com o pedido, nenhum vai pra não identificado", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 75000 })],
    lines: [line({ id: "l1", amountCents: 40000 }), line({ id: "l2", amountCents: 20000 })],
  }));
  assert.equal(r.items[0]!.status, "parcial");
  assert.equal(r.items[0]!.line!.amountCents, 40000);
  assert.match(r.items[0]!.reason, /mais 1 Pix/);
  assert.equal(r.unidentified.length, 0);
});

test("Pix do comprovante deste pedido com outro valor = divergente", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 80000 })],
    lines: [line({ id: "l1", amountCents: 75000 })],
    claimByLineId: new Map([["l1", "o1"]]),
  }));
  assert.equal(r.items[0]!.status, "divergente");
  assert.match(r.items[0]!.reason, /comprovante/);
});

test("pedido mais novo do mesmo cliente fica com o próprio Pix parcial", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 100000, createdAt: "2026-12-23T13:00:00.000Z" }),
      order({ id: "o2", totalCents: 60000, createdAt: "2026-12-24T09:00:00.000Z" }),
    ],
    lines: [line({ id: "a", amountCents: 50000 }), line({ id: "b", amountCents: 30000 })],
  }));
  const byId = new Map(r.items.map((item) => [item.orderId, item]));
  assert.equal(byId.get("o1")!.status, "parcial");
  assert.equal(byId.get("o1")!.line!.amountCents, 50000);
  assert.equal(byId.get("o2")!.status, "parcial");
  assert.equal(byId.get("o2")!.line!.amountCents, 30000);
  assert.equal(r.unidentified.length, 0);
});

test("dois Pix de terceiro do mesmo valor ficam um pra cada pedido", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 75000, createdAt: "2026-12-23T13:00:00.000Z" }),
      order({ id: "o2", totalCents: 75000, clientName: "Joana Lima", createdAt: "2026-12-24T09:00:00.000Z" }),
    ],
    lines: [line({ id: "l1", amountCents: 75000, payerName: "PEDRO SOUZA" }), line({ id: "l2", amountCents: 75000, payerName: "CARLA DIAS" })],
  }));
  assert.ok(r.items.every((item) => item.status === "divergente"));
  assert.notEqual(r.items[0]!.line!.payerName, r.items[1]!.line!.payerName);
});

test("Pix da conferência em revisão não vira sugestão de outro pedido", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 75000, createdAt: "2026-12-23T13:00:00.000Z" }),
      order({ id: "o2", totalCents: 75000, clientName: "Joana Lima", createdAt: "2026-12-24T09:00:00.000Z" }),
    ],
    lines: [line({ id: "l1", amountCents: 75000, payerName: "PEDRO SOUZA" })],
    proofCheckByOrderId: new Map([["o1", { status: "needs_review", reason: "payer_mismatch" }]]),
  }));
  const byId = new Map(r.items.map((item) => [item.orderId, item]));
  assert.equal(byId.get("o1")!.status, "divergente");
  assert.equal(byId.get("o1")!.line!.payerName, "PEDRO SOUZA");
  assert.equal(byId.get("o2")!.status, "pendente");
});

test("Pix com o nome de outro cliente não vira terceiro de um pedido de mesmo valor", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 75000, clientName: "Joana Lima", createdAt: "2026-12-23T13:00:00.000Z" }),
      order({ id: "o2", totalCents: 100000, clientName: "Maria Silva", createdAt: "2026-12-24T09:00:00.000Z" }),
    ],
    lines: [line({ id: "l1", amountCents: 50000 }), line({ id: "l2", amountCents: 75000 })],
    proofCheckByOrderId: new Map([["o1", { status: "needs_review", reason: "payer_mismatch" }]]),
  }));
  const byId = new Map(r.items.map((item) => [item.orderId, item]));
  // l2 (Maria, 750) é da Maria: não fica com a revisão da Joana nem vira terceiro.
  assert.equal(byId.get("o1")!.line, null);
  assert.equal(byId.get("o2")!.status, "parcial");
});

test("Pix de mesmo valor de pedido já conferido aparece em não identificado", () => {
  const r = buildPixReconciliation(base({
    orders: [order({ id: "o1", totalCents: 74000, bankDepositMatchStatus: "confirmed_100", bankDepositFitid: "bmcp:x", bankDepositAmountCents: 74000 })],
    lines: [line({ id: "l1", amountCents: 74000, payerName: "PEDRO SOUZA" })],
  }));
  assert.deepEqual(r.unidentified.map((u) => u.lineId), ["l1"]);
});

test("Pix com nome de cliente cujo pedido já foi conferido não some", () => {
  const r = buildPixReconciliation(base({
    orders: [
      order({ id: "o1", totalCents: 74000, bankDepositMatchStatus: "confirmed_100", bankDepositFitid: "bmcp:x", bankDepositAmountCents: 74000 }),
      order({ id: "o2", totalCents: 30000, clientName: "Joana Lima" }),
    ],
    lines: [line({ id: "l1", amountCents: 30000 })],
  }));
  const byId = new Map(r.items.map((item) => [item.orderId, item]));
  // Maria já está conferida: o Pix de 300 com o nome dela serve de terceiro pra Joana.
  assert.equal(byId.get("o2")!.status, "divergente");
});
