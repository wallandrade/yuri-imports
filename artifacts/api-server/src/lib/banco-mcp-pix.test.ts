import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import { reconcileBankStatement, type ReconcileOrderInput } from "./bank-statement-reconcile";
import {
  forceSyncDecision,
  forceSyncHoursFromEnv,
  saoPauloDayHour,
  forceSyncStatusNeedsUser,
  bancoMcpBackoffMs,
  bancoMcpAccounts,
  bancoMcpConfig,
  bancoMcpCoveredUntil,
  bancoMcpLinesFromTransactions,
  bancoMcpReadWindow,
  bancoMcpResults,
  bancoMcpTotalPages,
  bancoMcpTransactionToLine,
  payerDocumentDigits,
  pickInterAccount,
  saoPauloDay,
  verifyBancoMcpSignature,
} from "./banco-mcp-pix";
import {
  depositOfLineOnOtherOrder,
  depositSource,
  groupLinesToCredits,
  groupStatementLineFitid,
  isBancoMcpFitid,
  isGroupStatementFitid,
  pickConfirmed100,
  planLineTwins,
  splitCreditsAlreadyApplied,
  type AppliedDeposit,
} from "./group-statement-deposits";
import type { StatementCreditLine } from "./whatsapp-statement";

// Dados inventados (nenhum cliente real).
function pix(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "11111111-2222-3333-4444-555555555555",
    providerId: "BANKID-0001",
    description: "Pix recebido - Maria Teste Souza",
    amount: 150.5,
    date: "2026-12-24T19:04:16.000Z",
    status: "POSTED",
    type: "CREDIT",
    operationType: "PIX",
    paymentData: {
      paymentMethod: "PIX",
      payer: { name: "Maria Teste Souza", documentNumber: { type: "CPF", value: "123.456.789-09" } },
    },
    ...overrides,
  };
}

function lineOf(raw: unknown): StatementCreditLine {
  const line = bancoMcpTransactionToLine(raw);
  assert.ok(!("skip" in line), "esperava uma linha");
  return line as StatementCreditLine;
}

test("config: desligado sem chave, ligado com chave, BANCO_MCP_PIX=0 desliga", () => {
  assert.equal(bancoMcpConfig({}), null);
  assert.equal(bancoMcpConfig({ BANCO_MCP_API_KEY: "sk_live_x", BANCO_MCP_PIX: "0" }), null);
  const config = bancoMcpConfig({ BANCO_MCP_API_KEY: " sk_live_abc ", BANCO_MCP_SYNC_INTERVAL_MS: "1000" });
  assert.ok(config);
  assert.equal(config.apiKey, "sk_live_abc");
  assert.equal(config.intervalMs, 60000, "mínimo 1 min");
  assert.equal(bancoMcpConfig({ BANCO_MCP_API_KEY: "k" })?.intervalMs, 60000, "padrão 1 min");
  assert.equal(bancoMcpConfig({ BANCO_MCP_API_KEY: "k", BANCO_MCP_SYNC_INTERVAL_MS: "600000" })?.intervalMs, 600000);
  assert.equal(config.lookbackDays, 3);
  assert.deepEqual(config.forceSyncHours, [10, 13, 16, 19], "busca nova no Inter: 4 por dia, só no horário de venda");
  assert.equal(config.webhookSecret, null);
  assert.equal(bancoMcpConfig({ BANCO_MCP_API_KEY: "k", BANCO_MCP_WEBHOOK_SECRET: "curto" })?.webhookSecret, null, "segredo curto não vale");
  assert.equal(bancoMcpConfig({ BANCO_MCP_API_KEY: "k", BANCO_MCP_ACCOUNT_ID: "../x" })?.accountId, null);
});

test("Pix recebido vira linha: valor em centavos, dia de São Paulo, nome e CPF (só dígitos)", () => {
  const line = lineOf(pix({ date: "2026-12-25T01:30:00.000Z" }));
  assert.equal(line.amountCents, 15050);
  assert.equal(line.postedDate, "2026-12-24", "01:30 UTC ainda é dia 24 em São Paulo");
  assert.equal(line.postedAt, "2026-12-25T01:30:00.000Z");
  assert.equal(line.payerName, "Maria Teste Souza");
  assert.equal(line.payerDocument, "12345678909");
  assert.ok(line.dedupeKey.startsWith("bmcp:"));
  assert.equal(line.transactionId, null);
});

test("dedupe pelo id do banco (providerId): mesma transação com outro id da Pluggy é a mesma linha", () => {
  const a = lineOf(pix({ id: "aaa" }));
  const b = lineOf(pix({ id: "bbb" }));
  assert.equal(a.dedupeKey, b.dedupeKey);
  const c = lineOf(pix({ providerId: null, id: "ccc" }));
  assert.notEqual(a.dedupeKey, c.dedupeKey);
  const { lines } = bancoMcpLinesFromTransactions([pix({ id: "aaa" }), pix({ id: "bbb" })]);
  assert.equal(lines.length, 1);
});

test("sem nome no payer, o nome sai da descrição 'Pix recebido - ...'", () => {
  const line = lineOf(pix({ paymentData: { payer: { name: null, documentNumber: { type: "CPF", value: "98765432100" } } } }));
  assert.equal(line.payerName, "Maria Teste Souza");
  assert.equal(line.payerDocument, "98765432100");
});

test("fica de fora: débito, não-Pix, pendente, valor zero, sem data", () => {
  assert.deepEqual(bancoMcpTransactionToLine(pix({ type: "DEBIT" })), { skip: "not_credit" });
  assert.deepEqual(
    bancoMcpTransactionToLine(pix({ operationType: "TED", paymentData: { paymentMethod: "TED" }, description: "TED recebida" })),
    { skip: "not_pix" },
  );
  assert.deepEqual(bancoMcpTransactionToLine(pix({ status: "PENDING" })), { skip: "not_posted" });
  assert.deepEqual(bancoMcpTransactionToLine(pix({ amount: 0 })), { skip: "no_amount" });
  assert.deepEqual(bancoMcpTransactionToLine(pix({ amount: -10 })), { skip: "no_amount" });
  assert.deepEqual(bancoMcpTransactionToLine(pix({ date: "x" })), { skip: "no_date" });
  const { lines, skipped } = bancoMcpLinesFromTransactions([pix(), pix({ type: "DEBIT", providerId: "B2" }), null]);
  assert.equal(lines.length, 1);
  assert.equal(skipped, 2);
});

test("documento: CPF e CNPJ formatados ou em texto; outro tamanho é ignorado", () => {
  assert.equal(payerDocumentDigits({ type: "CNPJ", value: "12.345.678/0001-95" }), "12345678000195");
  assert.equal(payerDocumentDigits("123.456.789-09"), "12345678909");
  assert.equal(payerDocumentDigits({ value: "123" }), null);
  assert.equal(payerDocumentDigits(null), null);
});

test("resposta da API: envelope { ok, result } ou resultado direto", () => {
  const inner = { total: 1, totalPages: 3, results: [pix()] };
  assert.equal(bancoMcpResults({ ok: true, tool: "x", result: inner }).length, 1);
  assert.equal(bancoMcpResults(inner).length, 1);
  assert.equal(bancoMcpTotalPages({ ok: true, result: inner }), 3);
  assert.equal(bancoMcpTotalPages({}), 1);
  assert.deepEqual(bancoMcpResults(null), []);
});

test("conta: a BANK do Inter sozinha; fixa só se existir; duas sem nome do Inter não escolhe", () => {
  const body = { result: { bank: "Inter", results: [{ account_id: "acc-1", type: "BANK" }] } };
  const accounts = bancoMcpAccounts(body);
  assert.equal(pickInterAccount(accounts, null), "acc-1");
  assert.equal(pickInterAccount(accounts, "acc-1"), "acc-1");
  assert.equal(pickInterAccount(accounts, "outra"), null);
  const two = bancoMcpAccounts({ results: [
    { account_id: "a", bank: "Nubank", type: "BANK" },
    { account_id: "b", bank: "Itaú", type: "BANK" },
  ] });
  assert.equal(pickInterAccount(two, null), null);
  const mixed = bancoMcpAccounts({ results: [
    { account_id: "a", bank: "Nubank", type: "BANK" },
    { account_id: "b", bank: "Inter", type: "BANK" },
  ] });
  assert.equal(pickInterAccount(mixed, null), "b");
});

test("janela de leitura e dia coberto (só dia fechado, só com conexão UPDATED)", () => {
  assert.deepEqual(bancoMcpReadWindow(new Date("2026-12-24T19:00:00Z"), 3), { from: "2026-12-21", to: "2026-12-24" });
  assert.equal(saoPauloDay("2026-12-25T02:59:00Z"), "2026-12-24");
  assert.equal(bancoMcpCoveredUntil({ status: "UPDATED", lastUpdatedAt: "2026-12-24T19:07:42Z" }), "2026-12-23");
  // 00:10 de São Paulo: o dia anterior ainda não conta (30 min de folga).
  assert.equal(bancoMcpCoveredUntil({ status: "UPDATED", lastUpdatedAt: "2026-12-25T03:10:00Z" }), "2026-12-23");
  assert.equal(bancoMcpCoveredUntil({ status: "UPDATED", lastUpdatedAt: "2026-12-25T03:45:00Z" }), "2026-12-24");
  assert.equal(bancoMcpCoveredUntil({ status: "LOGIN_ERROR", lastUpdatedAt: "2026-12-24T19:07:42Z" }), null);
  assert.equal(bancoMcpCoveredUntil(null), null);
});

test("assinatura do aviso: HMAC certo passa; corpo mexido, segredo errado ou aviso velho falham", () => {
  const secret = "segredo-de-teste-123456";
  const body = Buffer.from(JSON.stringify({ event: "pluggy.inbound", itemId: "x" }));
  const now = Date.parse("2026-12-24T19:00:00Z");
  const t = String(Math.floor(now / 1000));
  const sig = crypto.createHmac("sha256", secret).update(`${t}.${body.toString()}`).digest("hex");
  const header = `t=${t},v1=${sig}`;
  assert.equal(verifyBancoMcpSignature(body, header, secret, now), true);
  assert.equal(verifyBancoMcpSignature(Buffer.from(body.toString() + " "), header, secret, now), false);
  assert.equal(verifyBancoMcpSignature(body, header, "outro-segredo-123456", now), false);
  assert.equal(verifyBancoMcpSignature(body, header, secret, now + 6 * 60 * 1000), false, "mais de 5 min");
  assert.equal(verifyBancoMcpSignature(body, `t=${t},v1=zz`, secret, now), false);
  assert.equal(verifyBancoMcpSignature(body, null, secret, now), false);
  assert.equal(verifyBancoMcpSignature(null, header, secret, now), false);
  assert.equal(verifyBancoMcpSignature(body, header, "", now), false);
});

// ---------------------------------------------------------------------------
// Banco MCP no caminho do extrato do grupo
// ---------------------------------------------------------------------------

function order(overrides: Partial<ReconcileOrderInput> = {}): ReconcileOrderInput {
  return {
    id: "ord-1",
    orderNumber: 1001,
    clientName: "Maria Teste Souza",
    clientDocument: null,
    totalCents: 15050,
    createdAt: "2026-12-24T12:00:00.000Z",
    status: "pending",
    ...overrides,
  };
}

test("FITID do Banco MCP é 'bmcp:', conta como extrato automático e é outra origem que o CSV", () => {
  const line = lineOf(pix());
  const fitid = groupStatementLineFitid(line.dedupeKey);
  assert.ok(fitid.startsWith("bmcp:"));
  assert.ok(isBancoMcpFitid(fitid));
  assert.ok(isGroupStatementFitid(fitid), "desfazer não vincula de novo sozinho");
  assert.equal(depositSource(fitid), "banco_mcp");
  assert.equal(depositSource(groupStatementLineFitid("amt:1|2026-12-24|x")), "group");
  assert.equal(depositSource("OFX123"), "ofx");
});

test("CPF do pagador igual ao do pedido dá 100% mesmo com nome diferente", () => {
  const line = lineOf(pix({ paymentData: { payer: { name: "M T S", documentNumber: { value: "123.456.789-09" } } } }));
  const credits = groupLinesToCredits([line]);
  const report = reconcileBankStatement({
    credits,
    orders: [order({ clientName: "Fulana Pedido", clientDocument: "123.456.789-09" })],
  });
  assert.equal(pickConfirmed100(report).length, 1);
  // Sem CPF no pedido, nome diferente não chega a 100%.
  const noDoc = reconcileBankStatement({ credits, orders: [order({ clientName: "Fulana Pedido" })] });
  assert.equal(pickConfirmed100(noDoc).length, 0);
});

test("CPF de outra pessoa não dá 100% (cai no nome)", () => {
  const line = lineOf(pix({ paymentData: { payer: { name: "Joana Outra", documentNumber: { value: "111.222.333-44" } } }, description: "Pix recebido - Joana Outra" }));
  const report = reconcileBankStatement({
    credits: groupLinesToCredits([line]),
    orders: [order({ clientDocument: "123.456.789-09" })],
  });
  assert.equal(pickConfirmed100(report).length, 0);
});

function deposit(overrides: Partial<AppliedDeposit>): AppliedDeposit {
  return {
    orderId: "ord-a",
    orderNumber: 1,
    createdAt: null,
    fitid: "x",
    amountCents: 15050,
    postedAt: "2026-12-24",
    payerName: "Maria Teste Souza",
    ...overrides,
  };
}

test("um Pix, um pedido: Pix do Banco MCP igual a depósito já gravado pelo CSV (ou OFX) conta como usado", () => {
  const credit = groupLinesToCredits([lineOf(pix())])[0]!;
  const fromCsv = deposit({ fitid: groupStatementLineFitid("amt:15050|2026-12-24|maria teste souza") });
  const split = splitCreditsAlreadyApplied([credit], [fromCsv], "group");
  assert.equal(split.fresh.length, 0);
  assert.ok(split.usedFitids.has(credit.fitid));
  const fromOfx = deposit({ fitid: "OFX-1" });
  assert.equal(splitCreditsAlreadyApplied([credit], [fromOfx], "group").fresh.length, 0);
  // E o contrário: crédito do CSV com depósito já gravado pelo Banco MCP.
  const csvCredit = { ...credit, fitid: groupStatementLineFitid("amt:15050|2026-12-24|maria teste souza") };
  const fromBmcp = deposit({ fitid: credit.fitid });
  assert.equal(splitCreditsAlreadyApplied([csvCredit], [fromBmcp], "group").fresh.length, 0);
  // OFX × Banco MCP (tela da Conciliação).
  const ofxCredit = { ...credit, fitid: "OFX-9" };
  assert.equal(splitCreditsAlreadyApplied([ofxCredit], [fromBmcp], "ofx").fresh.length, 0);
});

test("comprovante: linha do CSV cujo Pix já é depósito do Banco MCP em outro pedido fica bloqueada", () => {
  const bmcpFitid = groupStatementLineFitid(lineOf(pix()).dedupeKey);
  const other = depositOfLineOnOtherOrder(
    { dedupeKey: "amt:15050|2026-12-24|maria teste souza", amountCents: 15050, postedDate: "2026-12-24", payerName: "Maria Teste Souza" },
    "ord-b",
    [deposit({ orderId: "ord-a", fitid: bmcpFitid })],
  );
  assert.equal(other?.orderId, "ord-a");
  // Mesmo pedido: não bloqueia.
  assert.equal(depositOfLineOnOtherOrder(
    { dedupeKey: "amt:15050|2026-12-24|maria teste souza", amountCents: 15050, postedDate: "2026-12-24", payerName: "Maria Teste Souza" },
    "ord-a",
    [deposit({ orderId: "ord-a", fitid: bmcpFitid })],
  ), null);
});

function csvLine(overrides: Partial<StatementCreditLine> = {}): StatementCreditLine {
  return {
    postedAt: "2026-12-24",
    postedDate: "2026-12-24",
    amount: 150.5,
    amountCents: 15050,
    payerName: "MARIA TESTE SOUZA",
    description: "Pix recebido",
    transactionId: null,
    dedupeKey: "amt:15050|2026-12-24|maria teste souza|bal:1",
    ...overrides,
  };
}

test("uma linha por Pix: Banco MCP não guarda o Pix que já veio pelo CSV, e vice-versa", () => {
  const bmcp = lineOf(pix());
  const storedCsv = [{ dedupeKey: csvLine().dedupeKey, amountCents: 15050, postedDate: "2026-12-24", payerName: "MARIA TESTE SOUZA" }];
  const plan = planLineTwins([bmcp], storedCsv);
  assert.equal(plan.insert.length, 0);
  assert.equal(plan.twins.length, 1);
  const storedBmcp = [{ dedupeKey: bmcp.dedupeKey, amountCents: 15050, postedDate: "2026-12-24", payerName: "Maria Teste Souza" }];
  const back = planLineTwins([csvLine()], storedBmcp);
  assert.equal(back.insert.length, 0);
  assert.equal(back.twins.length, 1);
});

test("uma linha por Pix: mesma origem, outro nome, outro valor ou outro dia não são o mesmo Pix", () => {
  const storedCsv = [{ dedupeKey: csvLine().dedupeKey, amountCents: 15050, postedDate: "2026-12-24", payerName: "MARIA TESTE SOUZA" }];
  assert.equal(planLineTwins([lineOf(pix({ description: "Pix recebido - Joana X", paymentData: { payer: { name: "Joana X" } } }))], storedCsv).insert.length, 1);
  assert.equal(planLineTwins([lineOf(pix({ amount: 150.51 }))], storedCsv).insert.length, 1);
  assert.equal(planLineTwins([lineOf(pix({ date: "2026-12-26T15:00:00Z" }))], storedCsv).insert.length, 1);
  // Outra linha do CSV igual (dois Pix iguais no mesmo extrato) não é bloqueada pela própria origem.
  assert.equal(planLineTwins([csvLine({ dedupeKey: "amt:15050|2026-12-24|maria teste souza|bal:2" })], storedCsv).insert.length, 1);
});

test("uma linha por Pix: dois Pix iguais legítimos casam par a par, não com um só", () => {
  const b1 = lineOf(pix({ providerId: "B1" }));
  const b2 = lineOf(pix({ providerId: "B2" }));
  const stored = [{ dedupeKey: csvLine().dedupeKey, amountCents: 15050, postedDate: "2026-12-24", payerName: "MARIA TESTE SOUZA" }];
  const plan = planLineTwins([b1, b2], stored);
  assert.equal(plan.twins.length, 1);
  assert.equal(plan.insert.length, 1);
  // Já guardadas as duas origens em par: o par não conta de novo pra uma linha nova.
  const paired = [
    ...stored,
    { dedupeKey: b1.dedupeKey, amountCents: 15050, postedDate: "2026-12-24", payerName: "Maria Teste Souza" },
  ];
  const again = planLineTwins([b1, b2], paired);
  assert.equal(again.insert.length, 2, "b1 já guardada passa (INSERT IGNORE), b2 não tem par livre");
  assert.equal(again.twins.length, 0);
});

test("pausa depois de leitura recusada: 429 espera o Retry-After (mín. 2 min), 402 espera 1 h", () => {
  assert.equal(bancoMcpBackoffMs("api_429", null), 120000);
  assert.equal(bancoMcpBackoffMs("api_429", 30), 120000);
  assert.equal(bancoMcpBackoffMs("api_429", 600), 600000);
  assert.equal(bancoMcpBackoffMs("api_429", 99999), 3600000);
  assert.equal(bancoMcpBackoffMs("api_402"), 3600000);
  assert.equal(bancoMcpBackoffMs("error"), 0);
  assert.equal(bancoMcpBackoffMs(undefined), 0);
});

test("horas da busca nova no Inter: padrão 10, 13, 16 e 19; só de 9 a 20; no máximo 4", () => {
  assert.deepEqual(forceSyncHoursFromEnv(undefined), [10, 13, 16, 19]);
  assert.deepEqual(forceSyncHoursFromEnv(""), [10, 13, 16, 19]);
  assert.deepEqual(forceSyncHoursFromEnv("off"), [], "off = nunca pede");
  assert.deepEqual(forceSyncHoursFromEnv("0"), []);
  assert.deepEqual(forceSyncHoursFromEnv("9, 12,15"), [9, 12, 15]);
  assert.deepEqual(forceSyncHoursFromEnv("19,10,10"), [10, 19], "ordena e tira repetidas");
  assert.deepEqual(forceSyncHoursFromEnv("3,8,21,23"), [], "madrugada e depois das 21h não valem");
  assert.deepEqual(forceSyncHoursFromEnv("9,11,13,15,17,19"), [9, 11, 13, 15], "no máximo 4 por dia (cota de 240 por mês)");
  assert.deepEqual(forceSyncHoursFromEnv("abc"), []);
});

test("hora de Brasília para a busca nova", () => {
  assert.deepEqual(saoPauloDayHour(Date.parse("2026-12-25T13:30:00.000Z")), { day: "2026-12-25", hour: 10 });
  assert.deepEqual(saoPauloDayHour(Date.parse("2026-12-25T02:10:00.000Z")), { day: "2026-12-24", hour: 23 });
});

test("busca nova no Inter: só nas horas marcadas, uma vez em cada, com conexão boa e fora de pausa", () => {
  const now = Date.parse("2026-12-25T13:05:00.000Z"); // 10:05 em Brasília
  const base = {
    nowMs: now,
    hours: [10, 13, 16, 19],
    itemId: "item-1",
    itemStatus: "UPDATED",
    lastUpdatedAt: "2026-12-24T22:27:57.000Z",
    lastRequestSlot: null as string | null,
    pausedUntilMs: 0,
  };
  assert.deepEqual(forceSyncDecision(base), { decision: "request", slot: "2026-12-25 10" });
  assert.equal(forceSyncDecision({ ...base, hours: [] }).decision, "off");
  assert.equal(forceSyncDecision({ ...base, itemId: null }).decision, "no_item");
  assert.equal(forceSyncDecision({ ...base, itemStatus: "UPDATING" }).decision, "updating");
  assert.equal(forceSyncDecision({ ...base, itemStatus: "LOGIN_ERROR" }).decision, "connection_needs_user");
  assert.equal(forceSyncDecision({ ...base, itemStatus: "OUTDATED" }).decision, "connection_needs_user");
  assert.equal(forceSyncDecision({ ...base, pausedUntilMs: now + 1000 }).decision, "paused");
  assert.equal(forceSyncDecision({ ...base, lastRequestSlot: "2026-12-25 10" }).decision, "already_requested", "uma vez por hora marcada");
  assert.equal(forceSyncDecision({ ...base, lastRequestSlot: "2026-12-24 10" }).decision, "request", "no dia seguinte pede de novo");
  assert.equal(forceSyncDecision({ ...base, lastUpdatedAt: "2026-12-25T11:50:00.000Z" }).decision, "recent_bank_update", "Banco MCP atualizou há 1h15");
  assert.equal(forceSyncDecision({ ...base, lastUpdatedAt: "2026-12-25T11:30:00.000Z" }).decision, "request", "há 1h35: pede");
  assert.equal(forceSyncDecision({ ...base, nowMs: Date.parse("2026-12-25T14:05:00.000Z") }).decision, "outside_hours", "11h não é hora marcada");
  assert.equal(forceSyncDecision({ ...base, nowMs: Date.parse("2026-12-25T06:00:00.000Z") }).decision, "outside_hours", "3h da madrugada");
  assert.equal(forceSyncStatusNeedsUser("waiting_user_input"), true);
  assert.equal(forceSyncStatusNeedsUser("UPDATED"), false);
});
