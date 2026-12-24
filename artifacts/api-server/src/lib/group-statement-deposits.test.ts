import assert from "node:assert/strict";
import test from "node:test";

import { reconcileBankStatement, type ReconcileOrderInput } from "./bank-statement-reconcile";
import {
  decideStatementMatchWithDeposits,
  depositOfLineOnOtherOrder,
  planClaimedCredits,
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
import { parseStatementCsv, statementMatchWindow, type StatementLineCandidate } from "./whatsapp-statement";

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

// --- Um Pix, um pedido (cliente compra nas duas lojas com o mesmo comprovante) ---

test("depósito do grupo: linha reservada por comprovante da Ka nunca vira depósito; da Yuri só pro mesmo pedido", () => {
  const parsed = parseStatementCsv(INTER_CSV, "x.csv");
  const credits = groupLinesToCredits(parsed.lines);
  const joao = credits.find((c) => c.name === "João Pereira Souza")!;
  const ana = credits.find((c) => c.amountCents === 125090)!;
  const claims = new Map<string, string>([
    [joao.fitid, "ka:3372"],
    [ana.fitid, "yuri-ana"],
  ]);
  const plan = planClaimedCredits(credits, claims);
  assert.deepEqual(plan.ownedElsewhere.map((c) => c.fitid), [joao.fitid]);
  assert.deepEqual(plan.ownedByYuriOrder.map((o) => [o.credit.fitid, o.orderId]), [[ana.fitid, "yuri-ana"]]);
  assert.equal(plan.free.length, 2);

  // Mesmo com um pedido da Yuri de mesmo nome e valor, o Pix reservado pela Ka não entra.
  const report = reconcileBankStatement({
    credits: plan.free,
    orders: [order({ id: "yuri-joao", clientName: "João Pereira Souza", totalCents: 65900 })],
    dateWindowDays: 5,
  });
  assert.deepEqual(pickConfirmed100(report), []);

  // Linha reservada pela Yuri: concilia só contra o dono da reserva.
  const owned = plan.ownedByYuriOrder[0]!;
  const own = reconcileBankStatement({
    credits: [owned.credit],
    orders: [order({ id: "yuri-ana", clientName: "Ana Paula Gonçalves", totalCents: 125090 })],
    dateWindowDays: 5,
  });
  assert.deepEqual(pickConfirmed100(own).map((m) => m.orderId), ["yuri-ana"]);
});

function candidate(line: { dedupeKey: string; amountCents: number; postedDate: string; payerName: string | null }): StatementLineCandidate {
  return {
    id: `line-${line.dedupeKey}`,
    statementId: "st-1",
    bank: "Inter",
    postedAt: `${line.postedDate}T00:00:00-03:00`,
    postedDate: line.postedDate,
    amountCents: line.amountCents,
    transactionId: null,
    payerName: line.payerName,
    claimed: false,
    dedupeKey: line.dedupeKey,
  };
}

const JOAO_LINE = { dedupeKey: "amt:65900|2026-12-20|joao pereira souza|bal:1031800", amountCents: 65900, postedDate: "2026-12-20", payerName: "João Pereira Souza" };

function proofInput(customerName: string) {
  const window = statementMatchWindow("2026-12-19T15:00:00.000Z", "2026-12-20T18:00:00.000Z");
  return { amountCents: 65900, customerName, proofAt: "2026-12-20T18:00:00.000Z", ...window };
}

test("comprovante: Pix que já é depósito do grupo em outro pedido não dá ✅ (vai pra conferência manual)", () => {
  const applied = [deposit({ orderId: "yuri-joao", fitid: groupStatementLineFitid(JOAO_LINE.dedupeKey) })];
  // Comprovante de pedido da Ka com o mesmo Pix.
  const ka = decideStatementMatchWithDeposits(proofInput("João Pereira Souza"), [candidate(JOAO_LINE)], [], "ka:3372", applied);
  assert.deepEqual(ka, { kind: "needs_review", reason: "deposit_other_order", lineCount: 1 });
  // Outro pedido da Yuri também não.
  const other = decideStatementMatchWithDeposits(proofInput("João Pereira Souza"), [candidate(JOAO_LINE)], [], "yuri-outro", applied);
  assert.equal(other.kind, "needs_review");
  // O próprio pedido do depósito casa normalmente.
  const same = decideStatementMatchWithDeposits(proofInput("João Pereira Souza"), [candidate(JOAO_LINE)], [], "yuri-joao", applied);
  assert.equal(same.kind, "matched");
});

test("comprovante: Pix que já é depósito do OFX em outro pedido também não dá ✅", () => {
  const applied = [deposit({ orderId: "yuri-joao", fitid: "202612200001", payerName: "Joao Pereira" })];
  const decision = decideStatementMatchWithDeposits(proofInput("João Pereira Souza"), [candidate(JOAO_LINE)], [], "ka:3372", applied);
  assert.deepEqual(decision, { kind: "needs_review", reason: "deposit_other_order", lineCount: 1 });
});

test("comprovante: outra linha livre com o nome ainda casa; depósito de outro Pix não atrapalha", () => {
  const second = { ...JOAO_LINE, dedupeKey: "amt:65900|2026-12-19|joao pereira souza|bal:500000", postedDate: "2026-12-19" };
  const applied = [deposit({ orderId: "yuri-joao", fitid: groupStatementLineFitid(JOAO_LINE.dedupeKey) })];
  const decision = decideStatementMatchWithDeposits(
    proofInput("João Pereira Souza"),
    [candidate(JOAO_LINE), candidate(second)],
    [],
    "ka:3372",
    applied,
  );
  assert.equal(decision.kind, "matched");
  assert.equal(decision.kind === "matched" ? decision.line.dedupeKey : null, second.dedupeKey);
  // Depósito de outro valor/dia/nome: nada muda.
  const unrelated = [deposit({ orderId: "x", fitid: "wa-csv:zzz", amountCents: 65900, postedAt: "2026-12-10", payerName: "Maria" })];
  assert.equal(depositOfLineOnOtherOrder(JOAO_LINE, "ka:3372", unrelated), null);
  assert.equal(
    decideStatementMatchWithDeposits(proofInput("João Pereira Souza"), [candidate(JOAO_LINE)], [], "ka:3372", unrelated).kind,
    "matched",
  );
});
