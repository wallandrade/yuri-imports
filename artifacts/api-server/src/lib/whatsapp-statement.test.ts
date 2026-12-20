import assert from "node:assert/strict";
import test from "node:test";

import { proofGroupConfig } from "./whatsapp-proof-group";
import {
  detectStatementBank,
  isStatementCandidate,
  decideStatementMatch,
  parseBrAmount,
  parseBrDateTime,
  parseStatementCsv,
  payerNameMatches,
  readStatementInbound,
  statementFileKind,
  statementLineDedupeKey,
  statementMatchWindow,
} from "./whatsapp-statement";

const GROUP_ID = "120363012345678901@g.us";
const WALLACE = "5535999776655";
const SELLER = "5535999887766";

function configWith(env: Record<string, string> = {}) {
  return proofGroupConfig({
    INTERNAL_PROOF_GROUP_ID: GROUP_ID,
    PROOF_ALLOWED_SENDERS: `${SELLER},${WALLACE}`,
    PROOF_STATEMENT_SENDERS: WALLACE,
    ...env,
  } as NodeJS.ProcessEnv);
}

function statementBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "ReceivedCallback",
    isGroup: true,
    phone: GROUP_ID,
    participantPhone: WALLACE,
    senderName: "Wallace",
    messageId: "3EB0456",
    document: {
      documentUrl: "https://zapi.example/media/extrato.pdf",
      fileName: "extrato-nubank-dezembro.pdf",
      mimeType: "application/pdf",
      caption: "",
    },
    ...overrides,
  };
}

test("config: PROOF_STATEMENT_SENDERS preenche statementSenders; sem ele, lista vazia (ingestão desligada)", () => {
  const withSenders = configWith();
  assert.ok(withSenders);
  assert.deepEqual(withSenders.statementSenders, [WALLACE]);

  const without = proofGroupConfig({
    INTERNAL_PROOF_GROUP_ID: GROUP_ID,
    PROOF_ALLOWED_SENDERS: SELLER,
  } as NodeJS.ProcessEnv);
  assert.ok(without);
  assert.deepEqual(without.statementSenders, []);
});

test("arquivo: reconhece PDF e CSV por mime e por nome; imagem não é extrato", () => {
  assert.equal(statementFileKind({ mimeType: "application/pdf" }), "pdf");
  assert.equal(statementFileKind({ fileName: "Extrato.PDF" }), "pdf");
  assert.equal(statementFileKind({ mimeType: "text/csv" }), "csv");
  assert.equal(statementFileKind({ fileName: "extrato.csv" }), "csv");
  assert.equal(statementFileKind({ mimeType: "image/jpeg", fileName: "foto.jpg" }), null);
});

test("candidato: extrato é documento do Wallace no grupo certo", () => {
  const config = configWith();
  assert.equal(isStatementCandidate(statementBody(), config), true);

  const csv = readStatementInbound(statementBody({
    document: {
      documentUrl: "https://zapi.example/media/extrato.csv",
      fileName: "extrato.csv",
      mimeType: "text/csv",
    },
  }));
  assert.ok(csv);
  assert.equal(csv.kind, "csv");
});

test("candidato: extrato da vendedora é ignorado (extrato só do Wallace)", () => {
  const config = configWith();
  assert.equal(isStatementCandidate(statementBody({ participantPhone: SELLER }), config), false);
});

test("candidato: sem PROOF_STATEMENT_SENDERS, grupo errado ou imagem não entram", () => {
  const noSenders = proofGroupConfig({
    INTERNAL_PROOF_GROUP_ID: GROUP_ID,
    PROOF_ALLOWED_SENDERS: WALLACE,
  } as NodeJS.ProcessEnv);
  assert.equal(isStatementCandidate(statementBody(), noSenders), false);
  assert.equal(isStatementCandidate(statementBody({ phone: "120363999999999999@g.us" }), configWith()), false);
  assert.equal(isStatementCandidate(statementBody({
    document: undefined,
    image: { imageUrl: "https://zapi.example/x.jpg", caption: "", mimeType: "image/jpeg" },
  }), configWith()), false);
});

test("valor BR: milhar com ponto, decimal com vírgula, R$, sinal e parênteses", () => {
  assert.equal(parseBrAmount("1.234,56"), 1234.56);
  assert.equal(parseBrAmount("R$ 550,00"), 550);
  assert.equal(parseBrAmount("-120,00"), -120);
  assert.equal(parseBrAmount("(45,90)"), -45.9);
  assert.equal(parseBrAmount("1234.56"), 1234.56);
  assert.equal(parseBrAmount(""), null);
  assert.equal(parseBrAmount("abc"), null);
});

test("data BR: dd/mm/aaaa, ISO, hora embutida e hora em célula separada", () => {
  assert.deepEqual(parseBrDateTime("18/12/2026"), { postedAt: "2026-12-18", postedDate: "2026-12-18" });
  assert.deepEqual(parseBrDateTime("2026-12-18"), { postedAt: "2026-12-18", postedDate: "2026-12-18" });
  assert.deepEqual(parseBrDateTime("18/12/2026 14:32"), { postedAt: "2026-12-18T14:32:00", postedDate: "2026-12-18" });
  assert.deepEqual(parseBrDateTime("18/12/2026", "09:05:11"), { postedAt: "2026-12-18T09:05:11", postedDate: "2026-12-18" });
  assert.equal(parseBrDateTime("32/13/2026"), null);
  assert.equal(parseBrDateTime(""), null);
});

test("csv BR (;): extrai créditos Pix com pagador, pula débito e monta o período", () => {
  const csv = [
    "Data;Descrição;Valor",
    "18/12/2026;Transferência recebida pelo Pix - MARIA SILVA;550,00",
    "18/12/2026;Pagamento de boleto;-120,00",
    "19/12/2026;Pix recebido de JOAO SOUZA;1.250,90",
    "linha quebrada sem valor;;",
  ].join("\n");
  const parsed = parseStatementCsv(csv, "extrato-nubank.pdf.csv");
  assert.equal(parsed.lines.length, 2);
  assert.equal(parsed.lines[0]!.amountCents, 55000);
  assert.equal(parsed.lines[0]!.payerName, "MARIA SILVA");
  assert.equal(parsed.lines[1]!.amountCents, 125090);
  assert.equal(parsed.lines[1]!.payerName, "JOAO SOUZA");
  assert.equal(parsed.periodStart, "2026-12-18");
  assert.equal(parsed.periodEnd, "2026-12-19");
  assert.ok(parsed.skipped >= 2);
});

test("csv com tipo e id da transação: débito pelo tipo é pulado e o id vira a dedupe", () => {
  const csv = [
    "date,time,description,amount,type,transaction_id",
    "2026-12-18,10:15:00,PIX RECEBIDO,799.00,C,E12345678202612181015abcdef",
    "2026-12-18,11:00:00,TARIFA MENSAL,15.00,D,",
    "2026-12-18,10:15:00,PIX RECEBIDO,799.00,C,E12345678202612181015abcdef",
  ].join("\n");
  const parsed = parseStatementCsv(csv);
  assert.equal(parsed.lines.length, 1);
  assert.equal(parsed.lines[0]!.amountCents, 79900);
  assert.equal(parsed.lines[0]!.transactionId, "E12345678202612181015abcdef");
  assert.equal(parsed.lines[0]!.dedupeKey, "tx:e12345678202612181015abcdef");
  assert.equal(parsed.lines[0]!.postedAt, "2026-12-18T10:15:00");
});

test("dedupe: sem id da transação, a chave é valor+data+pagador e é estável", () => {
  const a = statementLineDedupeKey({ amountCents: 55000, postedDate: "2026-12-18", payerName: "Maria Silva" });
  const b = statementLineDedupeKey({ amountCents: 55000, postedDate: "2026-12-18", payerName: "MARIA  SILVA" });
  assert.equal(a, b);
  assert.equal(a, "amt:55000|2026-12-18|maria silva");
  const other = statementLineDedupeKey({ amountCents: 55000, postedDate: "2026-12-19", payerName: "Maria Silva" });
  assert.notEqual(a, other);
});

const WINDOW = { windowStart: "2026-12-17T00:00:00.000Z", windowEnd: "2026-12-26T00:00:00.000Z" };
const ORDER = { amountCents: 55000, ...WINDOW, customerName: "Maria Aparecida da Silva" };

test("pagador × cliente: primeiro nome igual e um sobrenome em comum", () => {
  assert.equal(payerNameMatches("Maria Aparecida da Silva", "MARIA A SILVA"), true);
  assert.equal(payerNameMatches("Maria Aparecida da Silva", "Maria Silva"), true);
  assert.equal(payerNameMatches("Maria", "MARIA SOUZA"), true);
  assert.equal(payerNameMatches("Maria Aparecida da Silva", "Maria Souza"), false);
  assert.equal(payerNameMatches("Maria Aparecida da Silva", "Joana Silva"), false);
  assert.equal(payerNameMatches("Maria Silva", "***.123.456-** MARIA SILVA"), true);
  assert.equal(payerNameMatches("Maria Silva", null), false);
  assert.equal(payerNameMatches(null, "Maria Silva"), false);
});

test("extrato: linha única, livre e com o nome do cliente casa", () => {
  const decision = decideStatementMatch(ORDER, [
    { id: "l1", postedAt: "2026-12-18T10:00:00", amountCents: 55000, payerName: "MARIA SILVA" },
  ]);
  assert.equal(decision.kind, "matched");
  assert.equal(decision.kind === "matched" && decision.line.id, "l1");
});

test("extrato: linha já usada por outro comprovante nunca casa de novo", () => {
  const decision = decideStatementMatch(ORDER, [
    { id: "l1", postedAt: "2026-12-18T10:00:00", amountCents: 55000, payerName: "MARIA SILVA", claimed: true },
  ]);
  assert.deepEqual(decision, { kind: "none" });
});

test("extrato: só a linha livre conta quando a outra já foi usada", () => {
  const decision = decideStatementMatch(ORDER, [
    { id: "l1", postedAt: "2026-12-18T10:00:00", amountCents: 55000, payerName: "MARIA SILVA", claimed: true },
    { id: "l2", postedAt: "2026-12-19T10:00:00", amountCents: 55000, payerName: "MARIA SILVA" },
  ]);
  assert.equal(decision.kind === "matched" && decision.line.id, "l2");
});

test("extrato: valor errado, valor zero ou fora da janela não casa", () => {
  const line = { id: "l1", postedAt: "2026-12-18T10:00:00", amountCents: 55000, payerName: "MARIA SILVA" };
  assert.deepEqual(decideStatementMatch({ ...ORDER, amountCents: 55001 }, [line]), { kind: "none" });
  assert.deepEqual(decideStatementMatch({ ...ORDER, amountCents: 0 }, [line]), { kind: "none" });
  assert.deepEqual(decideStatementMatch(
    { ...ORDER, windowStart: "2027-01-01T00:00:00.000Z", windowEnd: "2027-01-10T00:00:00.000Z" },
    [line],
  ), { kind: "none" });
});

test("extrato: pagador diferente do cliente (comprovante falso com valor de outro cliente) vai pra conferência manual", () => {
  const decision = decideStatementMatch(ORDER, [
    { id: "l1", postedAt: "2026-12-18T10:00:00", amountCents: 55000, payerName: "JOAO PEREIRA" },
  ]);
  assert.deepEqual(decision, { kind: "needs_review", reason: "payer_mismatch", lineCount: 1 });
});

test("extrato: sem nome do pagador não dá ✅, vai pra conferência manual", () => {
  const decision = decideStatementMatch(ORDER, [
    { id: "l1", postedAt: "2026-12-18T10:00:00", amountCents: 55000, payerName: null },
  ]);
  assert.deepEqual(decision, { kind: "needs_review", reason: "payer_missing", lineCount: 1 });
});

test("extrato: várias linhas do mesmo valor sem como desempatar vão pra conferência manual", () => {
  const twoUnnamed = decideStatementMatch(ORDER, [
    { id: "l1", postedAt: "2026-12-18T10:00:00", amountCents: 55000, payerName: "JOAO PEREIRA" },
    { id: "l2", postedAt: "2026-12-19T10:00:00", amountCents: 55000, payerName: null },
  ]);
  assert.deepEqual(twoUnnamed, { kind: "needs_review", reason: "multiple_lines", lineCount: 2 });

  const twoNamed = decideStatementMatch(ORDER, [
    { id: "l1", postedAt: "2026-12-18T10:00:00", amountCents: 55000, payerName: "MARIA SILVA" },
    { id: "l2", postedAt: "2026-12-19T10:00:00", amountCents: 55000, payerName: "Maria A. Silva" },
  ]);
  assert.equal(twoNamed.kind, "needs_review");

  // Uma linha com o nome do cliente entre outras de mesmo valor desempata.
  const oneNamed = decideStatementMatch(ORDER, [
    { id: "l1", postedAt: "2026-12-18T10:00:00", amountCents: 55000, payerName: "JOAO PEREIRA" },
    { id: "l2", postedAt: "2026-12-19T10:00:00", amountCents: 55000, payerName: "MARIA SILVA" },
  ]);
  assert.equal(oneNamed.kind === "matched" && oneNamed.line.id, "l2");
});

test("extrato: outro comprovante em aberto, mesmo valor e cliente de mesmo nome, disputa a linha → conferência manual", () => {
  const lines = [{ id: "l1", postedAt: "2026-12-18T10:00:00", amountCents: 55000, payerName: "MARIA SILVA" }];
  const sameName = decideStatementMatch(ORDER, lines, [{ ...WINDOW, customerName: "Maria Silva" }]);
  assert.deepEqual(sameName, { kind: "needs_review", reason: "competing_order", lineCount: 1 });

  // Concorrente de outro nome, ou com janela que não cobre a linha, não atrapalha.
  assert.equal(decideStatementMatch(ORDER, lines, [{ ...WINDOW, customerName: "Joana Souza" }]).kind, "matched");
  assert.equal(decideStatementMatch(ORDER, lines, [{
    windowStart: "2027-01-01T00:00:00.000Z",
    windowEnd: "2027-01-10T00:00:00.000Z",
    customerName: "Maria Silva",
  }]).kind, "matched");
});

test("janela padrão: começa 1 dia antes do pedido e cobre pelo menos +7 dias", () => {
  const window = statementMatchWindow("2026-12-18T12:00:00.000Z", "2026-12-18T13:00:00.000Z");
  assert.equal(window.windowStart, "2026-12-17T12:00:00.000Z");
  assert.ok(Date.parse(window.windowEnd) >= Date.parse("2026-12-25T12:00:00.000Z"));
});

test("banco pelo nome do arquivo: reconhece os bancos do Wallace e ignora o resto", () => {
  assert.equal(detectStatementBank("extrato-nubank-dezembro.pdf"), "Nubank");
  assert.equal(detectStatementBank("Extrato Stone 2026.csv"), "Stone");
  assert.equal(detectStatementBank("arquivo-qualquer.csv"), null);
});
