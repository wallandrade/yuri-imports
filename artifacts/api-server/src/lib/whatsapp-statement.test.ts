import assert from "node:assert/strict";
import test from "node:test";

import { proofGroupConfig } from "./whatsapp-proof-group";
import {
  detectStatementBank,
  diagnoseStatementInbound,
  isStatementCandidate,
  decideStatementMatch,
  parseBrAmount,
  parseBrDateTime,
  parseStatementCsv,
  extractPayerFromDescription,
  storeDayOf,
  statementCoversDay,
  payerNameMatches,
  readStatementInbound,
  resolveStatementSender,
  statementDiagnosisLogLine,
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

// --- Remetente como LID em mensagem fromMe (20/12/2026 21:32) -------------
// A Z-API às vezes entrega participantPhone como o LID da própria conta
// numa mensagem fromMe. Aí o remetente efetivo é o connectedPhone, que
// precisa estar em PROOF_STATEMENT_SENDERS.
const WALLACE_LID = "16991578505395@lid";
const WALLACE_SHORT = "553599776655"; // mesmo número sem o 9, como a Z-API às vezes manda

function csvFromMe(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return statementBody({
    fromMe: true,
    connectedPhone: WALLACE_SHORT,
    participantPhone: WALLACE_LID,
    document: {
      documentUrl: "https://zapi.example/media/Extrato.csv",
      fileName: "Extrato-14-12-2026-a-20-12-2026-CSV.csv",
      mimeType: "text/csv",
    },
    ...overrides,
  });
}

test("remetente LID: CSV fromMe com participantPhone LID e connectedPhone do Wallace é extrato", () => {
  const config = configWith({ PROOF_STATEMENT_SENDERS: `${WALLACE},${WALLACE_SHORT}` });
  assert.ok(config);
  assert.equal(isStatementCandidate(csvFromMe(), config), true);
  const inbound = readStatementInbound(csvFromMe());
  assert.ok(inbound);
  assert.equal(inbound.fromMe, true);
  assert.equal(resolveStatementSender(config, inbound), WALLACE_SHORT);
  // Também com fromMe como string, do jeito que alguns payloads chegam.
  assert.equal(isStatementCandidate(csvFromMe({ fromMe: "true" }), config), true);
  // E com só o número de 13 dígitos na lista (phonesMatch casa por sufixo).
  assert.equal(isStatementCandidate(csvFromMe({ connectedPhone: WALLACE }), configWith()), true);
});

test("remetente telefone: CSV fromMe com participantPhone do Wallace segue extrato (caso das 15:38)", () => {
  const config = configWith({ PROOF_STATEMENT_SENDERS: `${WALLACE},${WALLACE_SHORT}` });
  assert.ok(config);
  const body = csvFromMe({ participantPhone: WALLACE_SHORT });
  assert.equal(isStatementCandidate(body, config), true);
  const inbound = readStatementInbound(body);
  assert.ok(inbound);
  assert.equal(resolveStatementSender(config, inbound), WALLACE_SHORT);
  // Sem connectedPhone no payload também (formato antigo dos testes).
  assert.equal(isStatementCandidate(statementBody(), configWith()), true);
});

test("remetente: documento da vendedora no grupo não é extrato, mesmo com connectedPhone do Wallace no payload", () => {
  const config = configWith();
  // connectedPhone vem em toda mensagem (é a instância), então sem fromMe ele não pode valer.
  const seller = csvFromMe({ fromMe: false, participantPhone: SELLER, connectedPhone: WALLACE });
  assert.equal(isStatementCandidate(seller, config), false);
  assert.equal(diagnoseStatementInbound(seller, config).reason, "sender_not_allowed");
  // LID de terceiro sem fromMe também não entra.
  assert.equal(isStatementCandidate(csvFromMe({ fromMe: false, connectedPhone: WALLACE }), config), false);
});

test("remetente: fromMe com número conectado fora de PROOF_STATEMENT_SENDERS não é extrato (allowlist manda)", () => {
  const config = configWith();
  assert.equal(isStatementCandidate(csvFromMe({ connectedPhone: SELLER }), config), false);
  assert.equal(isStatementCandidate(csvFromMe({ connectedPhone: "" }), config), false);
});

test("resposta automática do sistema no grupo (fromMe, só texto) não vira extrato", () => {
  const config = configWith();
  const reply = csvFromMe({ document: undefined, text: { message: "Pedido #3376 confirmado ✅" } });
  assert.equal(isStatementCandidate(reply, config), false);
  const diag = diagnoseStatementInbound(reply, config);
  assert.equal(diag.reason, "no_document");
  // Sem documento não loga (o grupo tem muita mensagem de texto).
  assert.equal(statementDiagnosisLogLine(diag, config), null);
});

test("diag de extrato: documento no grupo que não vira extrato loga motivo, com telefones mascarados", () => {
  const config = configWith();
  // LID sem connectedPhone: exatamente a falha silenciosa de antes.
  const diag = diagnoseStatementInbound(csvFromMe({ connectedPhone: "" }), config);
  assert.equal(diag.candidate, false);
  assert.equal(diag.reason, "sender_not_allowed");
  assert.equal(diag.senderIsLid, true);
  assert.equal(diag.fromMe, true);
  const line = statementDiagnosisLogLine(diag, config);
  assert.ok(line);
  const parsed = JSON.parse(line) as Record<string, unknown>;
  assert.equal(parsed.reason, "sender_not_allowed");
  assert.equal(parsed.senderRaw, "***5395");
  assert.equal(parsed.fromMe, true);
  assert.ok(!line.includes("16991578505395"));

  // Documento de outro tipo (ex.: .docx) no grupo: loga unsupported_file.
  const docx = diagnoseStatementInbound(csvFromMe({
    document: { documentUrl: "https://zapi.example/media/x.docx", fileName: "x.docx", mimeType: "application/msword" },
  }), config);
  assert.equal(docx.reason, "unsupported_file");
  assert.ok(statementDiagnosisLogLine(docx, config));

  // Extrato aceito não gera linha de diag (já loga o resultado da ingestão).
  const ok = diagnoseStatementInbound(csvFromMe({ connectedPhone: WALLACE }), config);
  assert.equal(ok.candidate, true);
  assert.equal(ok.reason, "ok");
  assert.equal(statementDiagnosisLogLine(ok, config), null);

  // Documento de outro grupo não vai pro log.
  const other = diagnoseStatementInbound(csvFromMe({ phone: "120363999999999999@g.us", connectedPhone: "" }), config);
  assert.equal(other.reason, "group_mismatch");
  assert.equal(statementDiagnosisLogLine(other, config), null);

  // Sem PROOF_STATEMENT_SENDERS: motivo explícito.
  const noSenders = proofGroupConfig({
    INTERNAL_PROOF_GROUP_ID: GROUP_ID,
    PROOF_ALLOWED_SENDERS: WALLACE,
  } as NodeJS.ProcessEnv);
  assert.equal(diagnoseStatementInbound(csvFromMe(), noSenders).reason, "statement_senders_not_configured");
  // Payload malformado não lança.
  assert.equal(diagnoseStatementInbound(null, config).candidate, false);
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
  // Nenhuma com o nome do cliente: o motivo é o pagador, não a quantidade de linhas.
  assert.deepEqual(twoUnnamed, { kind: "needs_review", reason: "payer_mismatch", lineCount: 2 });

  // Duas com o nome e sem a data do comprovante pra desempatar: conferência manual.
  const twoNamed = decideStatementMatch(ORDER, [
    { id: "l1", postedAt: "2026-12-18T10:00:00", amountCents: 55000, payerName: "MARIA SILVA" },
    { id: "l2", postedAt: "2026-12-19T10:00:00", amountCents: 55000, payerName: "Maria A. Silva" },
  ]);
  assert.deepEqual(twoNamed, { kind: "needs_review", reason: "multiple_lines", lineCount: 2 });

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

// --- Extrato do Inter e casamento por nome + data (21/12/2026) -------------
// Layout do CSV real do Inter ("Extrato-14-12-2026-a-20-12-2026-CSV.csv",
// nomes trocados): 5 linhas antes do cabeçalho, "Data Lançamento;Histórico;
// Descrição;Valor;Saldo", e o nome do pagador sozinho na Descrição (às
// vezes com CPF/CNPJ antes ou depois). O leitor antigo pegava "Data
// Lançamento" como descrição (por ter "lançamento" no nome): a linha ficava
// sem pagador e dois Pix do mesmo valor no mesmo dia viravam uma linha só.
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
  "18/12/2026;Pix enviado devolvido;Fornecedor Exemplo Ltda;24,99;7.209,10",
  "18/12/2026;Compra no débito;Mercado Exemplo;-50,00;7.184,11",
].join("\n");

test("csv do Inter: data não vira descrição, nome sai da Descrição e Pix iguais no mesmo dia não somem", () => {
  const parsed = parseStatementCsv(INTER_CSV, "Extrato-14-12-2026-a-20-12-2026-CSV.csv");
  assert.equal(parsed.lines.length, 5);
  const [joao, maria, ana, carlos, devolvido] = parsed.lines;
  assert.equal(maria!.payerName, "Maria Aparecida da Silva");
  assert.equal(maria!.postedDate, "2026-12-20");
  assert.equal(maria!.amountCents, 65900);
  assert.ok(maria!.description?.includes("Pix recebido"));
  assert.ok(!maria!.description?.startsWith("20/12/2026"));
  assert.equal(joao!.payerName, "João Pereira Souza");
  assert.notEqual(maria!.dedupeKey, joao!.dedupeKey);
  // CPF/CNPJ antes ou depois do nome sai.
  assert.equal(ana!.payerName, "Ana Paula Gonçalves");
  assert.equal(ana!.amountCents, 125090);
  assert.equal(carlos!.payerName, "Carlos Eduardo Lima");
  // Devolução de Pix que a loja mandou é crédito, mas não tem pagador de pedido.
  assert.equal(devolvido!.payerName, null);
  assert.equal(devolvido!.amountCents, 2499);
  assert.equal(parsed.periodStart, "2026-12-18");
  assert.equal(parsed.periodEnd, "2026-12-20");
  assert.equal(parsed.skipped, 2);
  assert.equal(payerNameMatches("Joao Pereira", joao!.payerName), true);
  assert.equal(payerNameMatches("Ana Paula Goncalves", ana!.payerName), true);
});

test("csv do Inter antigo só com Descrição: nome sai de \"PIX RECEBIDO - Cp :...\"", () => {
  const csv = [
    "Data Lançamento;Descrição;Valor;Saldo",
    "20/12/2026;PIX RECEBIDO - Cp :00360305-MARIA SILVA;659,00;1.659,00",
  ].join("\n");
  const parsed = parseStatementCsv(csv);
  assert.equal(parsed.lines.length, 1);
  assert.equal(parsed.lines[0]!.payerName, "MARIA SILVA");
});

test("dedupe: o saldo separa dois Pix iguais do mesmo pagador no mesmo dia e é estável", () => {
  const base = { amountCents: 65900, postedDate: "2026-12-20", payerName: "Maria Silva" };
  const a = statementLineDedupeKey({ ...base, balanceCents: 965900 });
  const b = statementLineDedupeKey({ ...base, balanceCents: 1031800 });
  assert.notEqual(a, b);
  assert.equal(a, statementLineDedupeKey({ ...base, payerName: "MARIA  SILVA", balanceCents: 965900 }));
  // Mesmo arquivo lido de novo dá as mesmas chaves.
  const first = parseStatementCsv(INTER_CSV).lines.map((line) => line.dedupeKey);
  const again = parseStatementCsv(INTER_CSV).lines.map((line) => line.dedupeKey);
  assert.deepEqual(first, again);
});

test("pagador na descrição: Nubank corta no CPF/banco e nome sem letras não vale", () => {
  assert.equal(
    extractPayerFromDescription("Transferência recebida pelo Pix - MARIA SILVA - •••.123.456-•• - NU PAGAMENTOS - IP (0260) Agência: 1 Conta: 1234-5"),
    "MARIA SILVA",
  );
  assert.equal(extractPayerFromDescription("Cp :00360305-JOSÉ DA SILVA"), "JOSÉ DA SILVA");
  assert.equal(extractPayerFromDescription("Cp :00360305-"), null);
  assert.equal(extractPayerFromDescription("20/12/2026"), null);
  assert.equal(extractPayerFromDescription("Pix recebido"), null);
});

test("dia do comprovante no horário de Brasília", () => {
  assert.equal(storeDayOf("2026-12-21T01:48:00.000Z"), "2026-12-20"); // 22:48 de 20/12
  assert.equal(storeDayOf("2026-12-20T15:00:00.000Z"), "2026-12-20");
  assert.equal(storeDayOf("2026-12-20"), "2026-12-20");
  assert.equal(storeDayOf("2026-12-20T10:00:00"), "2026-12-20");
  assert.equal(storeDayOf(""), null);
});

const ORDER_659 = {
  amountCents: 65900,
  windowStart: "2026-12-14T00:00:00.000Z",
  windowEnd: "2026-12-28T00:00:00.000Z",
  customerName: "Maria Aparecida da Silva",
  proofAt: "2026-12-20T18:30:00.000Z", // 15:30 de 20/12
};

test("vários Pix do mesmo valor: o nome do cliente decide, mesmo com muitos de outros pagadores", () => {
  const others = Array.from({ length: 6 }, (_, i) => ({
    id: `o${i}`, postedAt: "2026-12-20", amountCents: 65900, payerName: `CLIENTE ${i} SOUZA`,
  }));
  const decision = decideStatementMatch(ORDER_659, [
    ...others,
    { id: "maria", postedAt: "2026-12-20", amountCents: 65900, payerName: "MARIA A SILVA" },
  ]);
  assert.equal(decision.kind === "matched" && decision.line.id, "maria");
});

test("duas linhas com o nome do cliente: casa a do dia do comprovante, não a de dias antes", () => {
  const decision = decideStatementMatch(ORDER_659, [
    { id: "antiga", postedAt: "2026-12-16", amountCents: 65900, payerName: "MARIA SILVA" },
    { id: "hoje", postedAt: "2026-12-20", amountCents: 65900, payerName: "MARIA SILVA" },
  ]);
  assert.equal(decision.kind === "matched" && decision.line.id, "hoje");
  // Com postedDate vindo do banco e postedAt em ISO UTC também.
  const iso = decideStatementMatch(ORDER_659, [
    { id: "antiga", postedAt: "2026-12-16T03:00:00.000Z", postedDate: "2026-12-16", amountCents: 65900, payerName: "MARIA SILVA" },
    { id: "hoje", postedAt: "2026-12-20T03:00:00.000Z", postedDate: "2026-12-20", amountCents: 65900, payerName: "MARIA SILVA" },
  ]);
  assert.equal(iso.kind === "matched" && iso.line.id, "hoje");
});

test("duas linhas com o nome no mesmo dia, ou a mesma distância antes e depois: conferência manual", () => {
  const sameDay = decideStatementMatch(ORDER_659, [
    { id: "a", postedAt: "2026-12-20", amountCents: 65900, payerName: "MARIA SILVA" },
    { id: "b", postedAt: "2026-12-20", amountCents: 65900, payerName: "MARIA SILVA" },
  ]);
  assert.deepEqual(sameDay, { kind: "needs_review", reason: "multiple_lines", lineCount: 2 });
  // Dia antes ganha do dia depois (o Pix sai antes do comprovante).
  const beforeAfter = decideStatementMatch(ORDER_659, [
    { id: "depois", postedAt: "2026-12-21", amountCents: 65900, payerName: "MARIA SILVA" },
    { id: "antes", postedAt: "2026-12-19", amountCents: 65900, payerName: "MARIA SILVA" },
  ]);
  assert.equal(beforeAfter.kind === "matched" && beforeAfter.line.id, "antes");
});

test("nome diferente nunca casa, mesmo sendo o único Pix do valor no dia do comprovante", () => {
  const decision = decideStatementMatch(ORDER_659, [
    { id: "x", postedAt: "2026-12-20", amountCents: 65900, payerName: "JOANA SILVA" },
    { id: "y", postedAt: "2026-12-20", amountCents: 65900, payerName: null },
  ]);
  assert.deepEqual(decision, { kind: "needs_review", reason: "payer_mismatch", lineCount: 2 });
  const noPayer = decideStatementMatch(ORDER_659, [
    { id: "y", postedAt: "2026-12-20", amountCents: 65900, payerName: null },
    { id: "z", postedAt: "2026-12-20", amountCents: 65900, payerName: "  " },
  ]);
  assert.deepEqual(noPayer, { kind: "needs_review", reason: "payer_missing", lineCount: 2 });
});

test("linha escolhida pela data ainda respeita outro pedido em aberto de cliente com o mesmo nome", () => {
  const lines = [
    { id: "antiga", postedAt: "2026-12-16", amountCents: 65900, payerName: "MARIA SILVA" },
    { id: "hoje", postedAt: "2026-12-20", amountCents: 65900, payerName: "MARIA SILVA" },
  ];
  const competitor = { windowStart: ORDER_659.windowStart, windowEnd: ORDER_659.windowEnd, customerName: "Maria Silva" };
  assert.equal(decideStatementMatch(ORDER_659, lines, [competitor]).kind, "needs_review");
});

test("extrato cobre o dia do comprovante só dentro do período lido", () => {
  const period = { periodStart: "2026-12-18", periodEnd: "2026-12-21" };
  assert.equal(statementCoversDay(period, "2026-12-18"), true);
  assert.equal(statementCoversDay(period, "2026-12-21"), true);
  assert.equal(statementCoversDay(period, "2026-12-22"), false);
  assert.equal(statementCoversDay(period, "2026-12-17"), false);
  // Instante do comprovante vira o dia de Brasília (23h UTC do dia 21 = 20h do dia 21).
  assert.equal(statementCoversDay(period, "2026-12-21T23:00:00.000Z"), true);
  // 02h UTC do dia 22 ainda é dia 21 em Brasília.
  assert.equal(statementCoversDay(period, "2026-12-22T02:00:00.000Z"), true);
  assert.equal(statementCoversDay(period, "2026-12-22T04:00:00.000Z"), false);
});

test("sem período ou sem dia, o extrato não cobre (segue aguardando)", () => {
  assert.equal(statementCoversDay({ periodStart: null, periodEnd: "2026-12-21" }, "2026-12-20"), false);
  assert.equal(statementCoversDay({ periodStart: "2026-12-18", periodEnd: null }, "2026-12-20"), false);
  assert.equal(statementCoversDay({ periodStart: "2026-12-18", periodEnd: "2026-12-21" }, null), false);
});
