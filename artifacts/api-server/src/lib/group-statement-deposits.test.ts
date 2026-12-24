import assert from "node:assert/strict";
import test from "node:test";

import { reconcileBankStatement, type ReconcileOrderInput } from "./bank-statement-reconcile";
import {
  GROUP_CSV_FITID_PREFIX,
  groupLinesToCredits,
  groupStatementLineFitid,
  isGroupStatementFitid,
  isManualInterDepositOrder,
  pickConfirmed100,
  sameDepositAcrossSources,
  splitCreditsAlreadyApplied,
  type AppliedDeposit,
} from "./group-statement-deposits";
import type { OfxCredit } from "./ofx-bank-statement";
import { parseStatementCsv } from "./whatsapp-statement";

// Layout do CSV do Inter mandado no grupo (nomes trocados).
const INTER_CSV = [
  " Extrato Conta Corrente ",
  "Conta ;12345678",
  "Período ;14/12/2026 a 20/12/2026",
  "Saldo ;10.318,00",
  "",
  "Data Lançamento;Histórico;Descrição;Valor;Saldo",
  "20/12/2026;Pix recebido;João Pereira Souza;659,00;10.318,00",
  "20/12/2026;Pix recebido;Maria Aparecida da Silva;659,00;9.659,00",
  "20/12/2026;Pix enviado ;Fornecedor Exemplo Ltda;-200,00;9.000,00",
  "19/12/2026;Pix recebido;12.345.678 Ana Paula Gonçalves;1.250,90;9.200,00",
  "19/12/2026;Pix recebido;Carlos Eduardo Lima 12345678901;740,00;7.949,10",
].join("\n");

function order(partial: Partial<ReconcileOrderInput> & Pick<ReconcileOrderInput, "id" | "clientName" | "totalCents">): ReconcileOrderInput {
  return {
    orderNumber: null,
    createdAt: "2026-12-19T15:00:00.000Z",
    status: "paid",
    bankDepositMatchStatus: null,
    bankDepositFitid: null,
    ...partial,
  };
}

function credit(partial: Partial<OfxCredit> & Pick<OfxCredit, "fitid" | "amountCents" | "postedAt">): OfxCredit {
  return {
    amount: partial.amountCents / 100,
    name: null,
    memo: null,
    trnType: "CREDIT",
    ...partial,
  };
}

function deposit(partial: Partial<AppliedDeposit> & Pick<AppliedDeposit, "fitid">): AppliedDeposit {
  return {
    orderId: "o-x",
    orderNumber: 1,
    createdAt: null,
    amountCents: 65900,
    postedAt: "2026-12-20",
    payerName: "João Pereira Souza",
    ...partial,
  };
}

test("FITID do CSV é estável, com prefixo próprio e cabe na coluna", () => {
  const a = groupStatementLineFitid("amt:65900|2026-12-20|joao pereira souza|bal:1031800");
  const b = groupStatementLineFitid("amt:65900|2026-12-20|joao pereira souza|bal:1031800");
  const c = groupStatementLineFitid("amt:65900|2026-12-20|maria aparecida da silva|bal:965900");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(a.startsWith(GROUP_CSV_FITID_PREFIX));
  assert.ok(a.length <= 64);
  assert.ok(isGroupStatementFitid(a));
  assert.equal(isGroupStatementFitid("202612050779"), false);
  assert.equal(isGroupStatementFitid(null), false);
});

test("linhas do CSV viram créditos no formato do OFX (dia do banco, nome do pagador)", () => {
  const parsed = parseStatementCsv(INTER_CSV, "Extrato-14-12-2026-a-20-12-2026-CSV.csv");
  const credits = groupLinesToCredits(parsed.lines);
  assert.equal(credits.length, 4);
  const joao = credits.find((c) => c.name === "João Pereira Souza")!;
  assert.equal(joao.postedAt, "2026-12-20");
  assert.equal(joao.amountCents, 65900);
  assert.equal(joao.amount, 659);
  assert.ok(isGroupStatementFitid(joao.fitid));
  // Linhas repetidas (mesma chave) viram um crédito só.
  assert.equal(groupLinesToCredits([...parsed.lines, ...parsed.lines]).length, 4);
});

test("conciliação do CSV: só nome 100% entra; nome parecido e valor de outro pedido ficam de fora", () => {
  const parsed = parseStatementCsv(INTER_CSV, "x.csv");
  const credits = groupLinesToCredits(parsed.lines);
  const report = reconcileBankStatement({
    credits,
    orders: [
      order({ id: "joao", clientName: "JOÃO PEREIRA SOUZA", totalCents: 65900 }),
      order({ id: "maria", clientName: "Maria Silva", totalCents: 65900 }),
      order({ id: "ana", clientName: "Ana Paula Gonçalves", totalCents: 125090 }),
      order({ id: "carlos", clientName: "Carlos Lima", totalCents: 99900 }),
    ],
    dateWindowDays: 5,
  });
  const confirmed = pickConfirmed100(report).map((m) => m.orderId).sort();
  assert.deepEqual(confirmed, ["ana", "joao"]);
  // Maria casou por valor com nome parecido: fica como "ok" (revisar na tela), não 100%.
  assert.ok(report.matched.some((m) => m.orderId === "maria" && m.nameScore < 0.999));
});

test("CPF do pedido no extrato também conta como 100%", () => {
  const parsed = parseStatementCsv(INTER_CSV, "x.csv");
  const credits = groupLinesToCredits(parsed.lines).map((c) =>
    c.amountCents === 74000 ? { ...c, memo: "Pix recebido - Carlos Eduardo Lima 12345678901" } : c);
  const report = reconcileBankStatement({
    credits,
    orders: [order({ id: "carlos", clientName: "C. E. Lima", clientDocument: "123.456.789-01", totalCents: 74000 })],
    dateWindowDays: 5,
  });
  assert.deepEqual(pickConfirmed100(report).map((m) => m.orderId), ["carlos"]);
});

test("pedido que já tem depósito não é candidato de novo", () => {
  const parsed = parseStatementCsv(INTER_CSV, "x.csv");
  const report = reconcileBankStatement({
    credits: groupLinesToCredits(parsed.lines),
    orders: [order({
      id: "joao",
      clientName: "João Pereira Souza",
      totalCents: 65900,
      bankDepositMatchStatus: "confirmed_100",
      bankDepositFitid: "202612200001",
    })],
    dateWindowDays: 5,
  });
  assert.deepEqual(pickConfirmed100(report), []);
});

test("mesmo Pix pelos dois caminhos: valor + dia + primeiro nome", () => {
  const c = credit({ fitid: "ofx-1", amountCents: 65900, postedAt: "2026-12-20", name: "Joao Pereira" });
  assert.equal(sameDepositAcrossSources(c, deposit({ fitid: "wa-csv:x" })), true);
  assert.equal(sameDepositAcrossSources(c, deposit({ fitid: "wa-csv:x", postedAt: "2026-12-19" })), false);
  assert.equal(sameDepositAcrossSources(c, deposit({ fitid: "wa-csv:x", amountCents: 65901 })), false);
  assert.equal(sameDepositAcrossSources(c, deposit({ fitid: "wa-csv:x", payerName: "Maria Souza" })), false);
  // Sem nome num dos lados: valor + dia bastam (na dúvida, não grava em dois pedidos).
  assert.equal(sameDepositAcrossSources({ ...c, name: null }, deposit({ fitid: "wa-csv:x" })), true);
});

test("OFX: crédito já gravado pelo grupo conta como usado; cada depósito consome um crédito só", () => {
  const credits = [
    credit({ fitid: "ofx-1", amountCents: 65900, postedAt: "2026-12-20", name: "João Pereira Souza" }),
    credit({ fitid: "ofx-2", amountCents: 65900, postedAt: "2026-12-20", name: "João Pereira Souza" }),
    credit({ fitid: "ofx-3", amountCents: 74000, postedAt: "2026-12-19", name: "Carlos Lima" }),
  ];
  const applied = [
    deposit({ orderId: "joao-1", fitid: "wa-csv:aaa" }),
    deposit({ orderId: "carlos", fitid: "ofx-3", amountCents: 74000, postedAt: "2026-12-19", payerName: "Carlos Lima" }),
  ];
  const split = splitCreditsAlreadyApplied(credits, applied, "ofx");
  assert.deepEqual(split.fresh.map((c) => c.fitid), ["ofx-2"]);
  assert.ok(split.usedFitids.has("ofx-1"));
  assert.ok(split.usedFitids.has("ofx-3"));
  assert.equal(split.linkedByFitid.get("ofx-1")?.orderId, "joao-1");
  assert.equal(split.linkedByFitid.get("ofx-3")?.orderId, "carlos");
});

test("grupo: linha já gravada pelo OFX conta como usada; depósito do próprio grupo vale pelo FITID", () => {
  const parsed = parseStatementCsv(INTER_CSV, "x.csv");
  const credits = groupLinesToCredits(parsed.lines);
  const joao = credits.find((c) => c.name === "João Pereira Souza")!;
  const ana = credits.find((c) => c.amountCents === 125090)!;
  const applied = [
    deposit({ orderId: "joao", fitid: "202612200001" }),
    deposit({ orderId: "ana", fitid: ana.fitid, amountCents: 125090, postedAt: "2026-12-19", payerName: "Ana Paula Gonçalves" }),
  ];
  const split = splitCreditsAlreadyApplied(credits, applied, "group");
  assert.ok(split.usedFitids.has(joao.fitid));
  assert.ok(split.usedFitids.has(ana.fitid));
  assert.equal(split.fresh.length, 2);
  // Um depósito do OFX não "consome" crédito de outro nome no mesmo valor/dia.
  assert.ok(split.fresh.some((c) => c.name === "Maria Aparecida da Silva"));
});

test("só pedido manual entra (PIX de gateway com transactionId fica de fora)", () => {
  assert.equal(isManualInterDepositOrder({ paymentMethod: "pix", transactionId: null }), true);
  assert.equal(isManualInterDepositOrder({ paymentMethod: "pix", transactionId: "abc" }), false);
  assert.equal(isManualInterDepositOrder({ paymentMethod: "whatsapp_pix", transactionId: "abc" }), true);
  assert.equal(isManualInterDepositOrder({ paymentMethod: "card_simulation" }), false);
});
