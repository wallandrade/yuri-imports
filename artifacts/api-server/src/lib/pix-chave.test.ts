import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import {
  brCodeCrcOk,
  brCodeText,
  buildStaticPixBrCode,
  crc16Ccitt,
  normalizePixKey,
  parseBrCode,
  pixStaticConfigFromEnv,
  pixTxid,
  type PixStaticConfig,
} from "./pix-brcode";
import {
  PIX_CHAVE_TX_PREFIX,
  centsToMoneyString,
  isPixChaveTransactionId,
  newPixChaveTransactionId,
  orderPixUniqueCents,
  parseChaveEnabledSetting,
  pickUniqueCents,
  isYuriPixAmountCents,
  pixChaveDepositFound,
} from "./pix-chave";
import { issueChavePixWithConn, namedLockAcquired, UNIQUE_CENTS_LOCK, type ChaveConn } from "./pix-chave-issue";
import { mysqlRows } from "./mysql-rows";
import { encodeQr, qrSvgDataUrl } from "./qr-code";
import {
  BANCO_MCP_FITID_PREFIX,
  GROUP_CSV_FITID_PREFIX,
  isManualInterDepositOrder,
  pickUniqueAmountMatches,
  type UniqueAmountOrder,
} from "./group-statement-deposits";
import { grossOrderPrice, pixUniqueCentsAmount } from "./order-edit-surplus-policy";
import type { OfxCredit } from "./ofx-bank-statement";

// Chave aleatória de exemplo do manual do Banco Central (não é de ninguém).
const CONFIG: PixStaticConfig = {
  key: "123e4567-e12b-12d1-a456-426655440000",
  keyType: "evp",
  merchantName: "FULANO DE TAL",
  merchantCity: "SAO PAULO",
};

// ── BR Code ────────────────────────────────────────────────────────────────

test("CRC16 bate com o exemplo do manual do Banco Central", () => {
  const prefix = "00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***6304";
  assert.equal(crc16Ccitt(prefix), "1D3D");
});

test("copia e cola leva chave, valor exato, nome, cidade e txid", () => {
  const code = buildStaticPixBrCode({ config: CONFIG, amountCents: 22037, txid: "YI1042" });
  assert.equal(
    code,
    "00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865406220.375802BR5913FULANO DE TAL6009SAO PAULO62100506YI10426304040B",
  );
  // Sem txid próprio: "***", o padrão do Banco Central para QR estático.
  assert.equal(
    buildStaticPixBrCode({ config: CONFIG, amountCents: 22037, txid: "***" }),
    "00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865406220.375802BR5913FULANO DE TAL6009SAO PAULO62070503***63046412",
  );
  assert.ok(brCodeCrcOk(code));
  const fields = Object.fromEntries(parseBrCode(code).map((f) => [f.id, f.value]));
  assert.equal(fields["54"], "220.37");
  assert.equal(fields["53"], "986");
  assert.equal(fields["59"], "FULANO DE TAL");
  assert.equal(fields["60"], "SAO PAULO");
  assert.equal(fields["26"], "0014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-426655440000");
});

test("valor sempre com 2 casas e ponto", () => {
  const fields = (cents: number) => Object.fromEntries(parseBrCode(buildStaticPixBrCode({ config: CONFIG, amountCents: cents })).map((f) => [f.id, f.value]));
  assert.equal(fields(1)["54"], "0.01");
  assert.equal(fields(100)["54"], "1.00");
  assert.equal(fields(150005)["54"], "1500.05");
  assert.throws(() => buildStaticPixBrCode({ config: CONFIG, amountCents: 0 }));
  assert.throws(() => buildStaticPixBrCode({ config: CONFIG, amountCents: -5 }));
});

test("CRC errado ou código mexido é recusado", () => {
  const code = buildStaticPixBrCode({ config: CONFIG, amountCents: 22037, txid: "YI1042" });
  assert.equal(brCodeCrcOk(code.replace("220.37", "220.38")), false);
  assert.equal(brCodeCrcOk(`${code.slice(0, -4)}0000`), false);
});

test("chave Pix: tipos aceitos e normalizados", () => {
  assert.deepEqual(normalizePixKey("123.456.789-09"), { key: "12345678909", type: "cpf" });
  assert.deepEqual(normalizePixKey("12.345.678/0001-90"), { key: "12345678000190", type: "cnpj" });
  assert.deepEqual(normalizePixKey("Loja@Exemplo.com"), { key: "loja@exemplo.com", type: "email" });
  assert.deepEqual(normalizePixKey("+55 (11) 91234-5678"), { key: "+5511912345678", type: "phone" });
  assert.deepEqual(normalizePixKey("123E4567-E12B-12D1-A456-426655440000"), { key: "123e4567-e12b-12d1-a456-426655440000", type: "evp" });
  assert.equal(normalizePixKey(""), null);
  assert.equal(normalizePixKey("abc"), null);
  assert.equal(normalizePixKey("+1 555 123 4567"), null);
});

test("nome e cidade sem acento, maiúsculas e no tamanho do padrão", () => {
  assert.equal(brCodeText("João da Conceição Ltda.", 25), "JOAO DA CONCEICAO LTDA");
  assert.equal(brCodeText("Foz do Iguaçu", 15), "FOZ DO IGUACU");
  assert.equal(brCodeText("Uma cidade com nome enorme", 15), "UMA CIDADE COM");
});

test("sem chave, nome ou cidade no ambiente, fica desligado", () => {
  assert.equal(pixStaticConfigFromEnv({}), null);
  assert.equal(pixStaticConfigFromEnv({ PIX_CHAVE: "loja@exemplo.com", PIX_CHAVE_NOME: "Loja" }), null);
  assert.equal(pixStaticConfigFromEnv({ PIX_CHAVE: "nada", PIX_CHAVE_NOME: "Loja", PIX_CHAVE_CIDADE: "Sao Paulo" }), null);
  assert.deepEqual(
    pixStaticConfigFromEnv({ PIX_CHAVE: "loja@exemplo.com", PIX_CHAVE_NOME: "Loja Ação", PIX_CHAVE_CIDADE: "São Paulo" }),
    { key: "loja@exemplo.com", keyType: "email", merchantName: "LOJA ACAO", merchantCity: "SAO PAULO" },
  );
});

test("txid só com letras e números, até 25", () => {
  assert.equal(pixTxid("YI-10_42"), "YI1042");
  assert.equal(pixTxid(""), "***");
  assert.equal(pixTxid("A".repeat(40)).length, 25);
  assert.equal(pixTxid("***"), "***");
});

// ── QR Code ────────────────────────────────────────────────────────────────

test("QR do copia e cola: versão, máscara e módulos conferidos com leitor externo", () => {
  // A matriz abaixo foi conferida contra a biblioteca qrcode (Python) com a
  // mesma versão/máscara e lida de volta com zxing-cpp.
  const code = buildStaticPixBrCode({ config: CONFIG, amountCents: 22037, txid: "***" });
  const qr = encodeQr(code);
  assert.equal(qr.version, 8);
  assert.equal(qr.size, 49);
  assert.equal(qr.mask, 2);
  const hash = crypto.createHash("sha256").update(qr.modules.map((r) => r.map((b) => (b ? "1" : "0")).join("")).join("\n")).digest("hex");
  assert.equal(hash, "ff84b30e0f89f41e5d5c8fac50105fb8fef6aa5182576107ccb1841ae450847b");
});

test("QR vira imagem SVG pronta para a tela do Pix", () => {
  const url = qrSvgDataUrl("teste");
  assert.ok(url.startsWith("data:image/svg+xml;base64,"));
  const svg = Buffer.from(url.split(",")[1]!, "base64").toString("utf8");
  assert.ok(svg.startsWith("<svg"));
  assert.ok(svg.includes("viewBox=\"0 0 29 29\""));
});

// ── Centavos únicos ────────────────────────────────────────────────────────

test("desconto de identificação: de 1 a 9 centavos, valor final com centavos pares (ímpares são da Ka)", () => {
  for (let i = 0; i < 200; i++) {
    const even = pickUniqueCents(22000, [])!;
    assert.ok([2, 4, 6, 8].includes(even), "base par: 4 valores (R$ 219,98 / 96 / 94 / 92)");
    const odd = pickUniqueCents(22001, [])!;
    assert.ok([1, 3, 5, 7, 9].includes(odd), "base ímpar: 5 valores");
    assert.equal((22000 - even) % 2, 0);
    assert.equal((22001 - odd) % 2, 0);
  }
});

test("desconto de identificação: nunca repete o valor final de outro pedido", () => {
  const taken = [21998, 21996];
  for (let i = 0; i < 200; i++) {
    const d = pickUniqueCents(22000, taken)!;
    assert.ok(d === 6 || d === 8);
    assert.ok(!taken.includes(22000 - d));
  }
});

test("desconto de identificação: com os valores pares ocupados, sai sem desconto (null)", () => {
  assert.equal(pickUniqueCents(22000, [21998, 21996, 21994, 21992]), null, "base par: 4 pedidos abertos já ocupam tudo");
  assert.equal(pickUniqueCents(22001, [22000, 21998, 21996, 21994, 21992]), null, "base ímpar: 5 pedidos");
  assert.equal(pickUniqueCents(22000, [21998, 21996, 21994]), 8);
  assert.equal(pickUniqueCents(22000, [21999, 21997, 21950]) != null, true, "valores ímpares (Ka) e descontos antigos não ocupam");
  assert.equal(pickUniqueCents(0, []), null);
});

test("desconto de identificação: pedido abaixo de R$ 0,10 nunca fica em zero", () => {
  assert.equal(pickUniqueCents(1, []), null, "R$ 0,01: sem desconto");
  assert.equal(pickUniqueCents(2, []), null, "R$ 0,02: só sobraria R$ 0,01 (ímpar), sem desconto");
  assert.equal(pickUniqueCents(3, [], () => 0), 1, "R$ 0,03 vira R$ 0,02");
  for (let i = 0; i < 200; i++) {
    const d = pickUniqueCents(6, [])!;
    assert.ok(d === 2 || d === 4, "R$ 0,06: vira R$ 0,04 ou R$ 0,02");
  }
});

test("desconto de identificação: sorteio usa só os livres", () => {
  assert.equal(pickUniqueCents(10000, [9998], () => 0), 4);
  assert.equal(pickUniqueCents(10000, [], () => 3), 8);
  assert.equal(pickUniqueCents(10000, [], () => 98), 8, "índice acima vira o último livre");
  assert.equal(centsToMoneyString(22037), "220.37");
  assert.equal(centsToMoneyString(5), "0.05");
});

test("pedido de Pix pela chave: transactionId e leitura dos centavos", () => {
  const tx = newPixChaveTransactionId();
  assert.ok(tx.startsWith(PIX_CHAVE_TX_PREFIX));
  assert.ok(isPixChaveTransactionId(tx));
  assert.equal(isPixChaveTransactionId("dep_123"), false);
  assert.equal(isPixChaveTransactionId(null), false);
  assert.equal(orderPixUniqueCents({ pixUniqueCents: -71 }), -71, "desconto");
  assert.equal(orderPixUniqueCents({ pixUniqueCents: 37 }), 37, "primeiros pedidos (somados)");
  assert.equal(orderPixUniqueCents({ pixUniqueCents: 0 }), 0);
  assert.equal(orderPixUniqueCents({ pixUniqueCents: 100 }), 0);
  assert.equal(orderPixUniqueCents({ pixUniqueCents: -100 }), 0);
  assert.equal(orderPixUniqueCents({ pixUniqueCents: null }), 0);
  assert.equal(parseChaveEnabledSetting("1"), true);
  assert.equal(parseChaveEnabledSetting(""), false);
  assert.equal(parseChaveEnabledSetting("0"), false);
});

test("pedido de Pix pela chave entra na conferência com o extrato; gateway não", () => {
  assert.equal(isManualInterDepositOrder({ paymentMethod: "pix", transactionId: "chave_abc" }), true);
  assert.equal(isManualInterDepositOrder({ paymentMethod: "pix", transactionId: "tx-gateway-1" }), false);
  assert.equal(isManualInterDepositOrder({ paymentMethod: "pix", transactionId: null }), true);
});

test("preço bruto inclui o ajuste do Pix (edição não gera sobra de centavos)", () => {
  const base = { subtotal: 70, shippingCost: 15, insuranceAmount: 0, discountAmount: 0, total: 84.29 };
  assert.equal(grossOrderPrice({ ...base, pixUniqueCents: -71 }), 84.29, "desconto de identificação");
  assert.equal(grossOrderPrice({ ...base, total: 85.37, pixUniqueCents: 37 }), 85.37, "primeiros pedidos, somados");
  assert.equal(grossOrderPrice({ ...base, total: 85 }), 85);
  assert.equal(pixUniqueCentsAmount(-71), -0.71);
  assert.equal(pixUniqueCentsAmount(37), 0.37);
  assert.equal(pixUniqueCentsAmount(0), 0);
  assert.equal(pixUniqueCentsAmount("-12"), -0.12);
  assert.equal(pixUniqueCentsAmount(-100), 0);
});

// ── Banco MCP acha o pedido pelo valor ─────────────────────────────────────

const NOW = Date.parse("2026-12-24T18:00:00.000Z");
const OLD_LINE = NOW - 60 * 60 * 1000;

function credit(fitid: string, cents: number, name: string | null, day = "2026-12-24"): OfxCredit {
  return { fitid, postedAt: day, amount: cents / 100, amountCents: cents, name, memo: null, trnType: "CREDIT" } as OfxCredit;
}

function order(id: string, cents: number, extra: Partial<UniqueAmountOrder> = {}): UniqueAmountOrder {
  return {
    id,
    orderNumber: 1,
    clientName: "Cliente Comprador",
    totalCents: cents,
    createdAt: "2026-12-24T15:00:00.000Z",
    status: "awaiting_payment",
    pixUniqueCents: -71,
    ...extra,
  };
}

function run(credits: OfxCredit[], orders: UniqueAmountOrder[], opts: { ages?: Map<string, number>; external?: number[]; taken?: string[] } = {}) {
  const ages = opts.ages ?? new Map(credits.map((c) => [c.fitid, OLD_LINE]));
  return pickUniqueAmountMatches({
    credits,
    orders,
    takenOrderIds: new Set(opts.taken ?? []),
    takenFitids: new Set(),
    lineStoredAtMsByFitid: ages,
    externalAmountsCents: new Set(opts.external ?? []),
    nowMs: NOW,
  });
}

const BMCP = `${BANCO_MCP_FITID_PREFIX}aaa`;

test("valor com centavos único acha o pedido mesmo com outro pagador", () => {
  const matches = run([credit(BMCP, 22038, "Parente Que Pagou")], [order("o1", 22038)]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0]!.orderId, "o1");
  assert.equal(matches[0]!.nameScore, 1);
});

test("CSV do grupo também vale; OFX/gateway não", () => {
  assert.equal(run([credit(`${GROUP_CSV_FITID_PREFIX}x`, 22038, "Outro")], [order("o1", 22038)]).length, 1);
  assert.equal(run([credit("OFX-FITID-1", 22038, "Outro")], [order("o1", 22038)]).length, 0);
});

test("linha recém-chegada espera 20 min (comprovante da Ka pode reservar antes)", () => {
  const ages = new Map([[BMCP, NOW - 5 * 60 * 1000]]);
  assert.equal(run([credit(BMCP, 22038, "Outro")], [order("o1", 22038)], { ages }).length, 0);
  assert.equal(run([credit(BMCP, 22038, "Outro")], [order("o1", 22038)], { ages: new Map() }).length, 0);
});

test("dois pedidos com o mesmo valor: não grava (fica pro admin)", () => {
  assert.equal(run([credit(BMCP, 22038, "Outro")], [order("o1", 22038), order("o2", 22038, { pixUniqueCents: null })]).length, 0);
});

test("pedido dos primeiros (centavos somados, positivo) com valor par continua casando pelo valor", () => {
  const matches = run([credit(BMCP, 8538, "Parente Que Pagou")], [order("old", 8538, { pixUniqueCents: 38 })]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0]!.orderId, "old");
});

test("Pix com centavos ímpares (da Ka, mesma conta Inter) nunca casa só pelo valor", () => {
  assert.equal(run([credit(BMCP, 8537, "Cliente da Ka")], [order("old", 8537, { pixUniqueCents: 37 })]).length, 0);
  assert.equal(run([credit(BMCP, 22037, "Outro")], [order("o1", 22037)]).length, 0);
  assert.equal(isYuriPixAmountCents(22038), true);
  assert.equal(isYuriPixAmountCents(22037), false);
  assert.equal(isYuriPixAmountCents(0), false);
});

test("pedido sem centavos únicos (não é Pix pela chave) não casa só pelo valor", () => {
  assert.equal(run([credit(BMCP, 22038, "Outro")], [order("o1", 22038, { pixUniqueCents: null })]).length, 0);
});

test("dois Pix iguais no lote: não grava nenhum", () => {
  assert.equal(run([credit(BMCP, 22038, "A"), credit(`${BANCO_MCP_FITID_PREFIX}bbb`, 22038, "B")], [order("o1", 22038)]).length, 0);
});

test("valor de pedido da Ka no grupo: não grava", () => {
  assert.equal(run([credit(BMCP, 22038, "Outro")], [order("o1", 22038)], { external: [22038] }).length, 0);
});

test("Pix de antes do pedido existir ou fora da janela: não grava", () => {
  assert.equal(run([credit(BMCP, 22038, "Outro", "2026-12-23")], [order("o1", 22038)]).length, 0);
  assert.equal(run([credit(BMCP, 22038, "Outro", "2026-12-30")], [order("o1", 22038)]).length, 0);
  assert.equal(run([credit(BMCP, 22038, "Outro", "2026-12-29")], [order("o1", 22038)]).length, 1);
});

test("pedido cancelado, já com depósito ou já casado no lote: não grava", () => {
  assert.equal(run([credit(BMCP, 22038, "Outro")], [order("o1", 22038, { status: "cancelled" })]).length, 0);
  assert.equal(run([credit(BMCP, 22038, "Outro")], [order("o1", 22038, { bankDepositMatchStatus: "confirmed_100", bankDepositFitid: "x" })]).length, 0);
  assert.equal(run([credit(BMCP, 22038, "Outro")], [order("o1", 22038)], { taken: ["o1"] }).length, 0);
});

test("dia do pedido conta no fuso de São Paulo (pedido 23h30 do dia 23)", () => {
  const late = order("o1", 22038, { createdAt: "2026-12-24T02:30:00.000Z" });
  assert.equal(run([credit(BMCP, 22038, "Outro", "2026-12-23")], [late]).length, 1);
});

// ── Lock dos centavos com uma conexão no formato do mysql2 ──────────────────
// O mysql2 devolve [linhas, campos] em SELECT e [ResultSetHeader, undefined]
// em UPDATE. O pedido de teste #3747 saiu sem centavos porque o código lia
// errado a resposta do GET_LOCK; estes testes usam o formato real.

type FakeOptions = { lockGot?: number; takenCents?: number[]; updateAffected?: number; throwOnTaken?: boolean };

function fakeConn(opts: FakeOptions = {}) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const fields = [{ name: "x" }];
  const conn: ChaveConn = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("GET_LOCK")) return [[{ got: opts.lockGot ?? 1 }], fields];
      if (sql.includes("RELEASE_LOCK")) return [[{ "RELEASE_LOCK(?)": 1 }], fields];
      if (sql.includes("SELECT ROUND(total * 100)")) {
        if (opts.throwOnTaken) throw new Error("db caiu");
        return [(opts.takenCents ?? []).map((cents) => ({ cents })), fields];
      }
      if (sql.startsWith("UPDATE") || sql.trim().startsWith("UPDATE")) return [{ affectedRows: opts.updateAffected ?? 1 }, undefined];
      throw new Error(`sql inesperado: ${sql}`);
    },
  };
  return { conn, calls };
}

const ISSUE = { config: CONFIG, orderId: "o-3747", baseCents: 8500, now: new Date("2026-12-24T21:40:00Z") };

test("mysqlRows aceita o resultado inteiro do mysql2 e só as linhas", () => {
  assert.deepEqual(mysqlRows([[{ got: 1 }], [{ name: "got" }]]), [{ got: 1 }]);
  assert.deepEqual(mysqlRows([{ got: 1 }]), [{ got: 1 }]);
  assert.deepEqual(mysqlRows([[], []]), []);
  assert.deepEqual(mysqlRows([]), []);
  assert.deepEqual(mysqlRows(null), []);
  assert.deepEqual(mysqlRows({ affectedRows: 1 }), []);
});

test("GET_LOCK com 1 é lido como lock pego, nos dois formatos", () => {
  assert.equal(namedLockAcquired([[{ got: 1 }], []]), true);
  assert.equal(namedLockAcquired([{ got: 1 }]), true);
  assert.equal(namedLockAcquired([[{ got: 0 }], []]), false);
  assert.equal(namedLockAcquired([[{ got: null }], []]), false);
});

test("pedido de R$ 85,00 ganha desconto de identificação com centavos pares", async () => {
  const { conn, calls } = fakeConn();
  const issued = await issueChavePixWithConn(conn, { ...ISSUE, random: () => 2 });
  assert.equal(issued.locked, true);
  assert.equal(issued.uniqueCents, -6);
  assert.equal(issued.amountCents, 8494);
  const fields = Object.fromEntries(parseBrCode(issued.pixCode).map((f) => [f.id, f.value]));
  assert.equal(fields["54"], "84.94");
  assert.equal(fields["62"], "0503***");
  assert.ok(brCodeCrcOk(issued.pixCode));
  const taken = calls.find((c) => c.sql.includes("SELECT ROUND(total * 100)"))!;
  assert.deepEqual(taken.params?.slice(2), [8491, 8499], "procura valores de R$ 84,91 a R$ 84,99");
  const update = calls.find((c) => c.sql.includes("UPDATE orders"))!;
  assert.deepEqual(update.params?.slice(0, 2), ["84.94", -6]);
  assert.equal(calls[calls.length - 1]!.sql.includes("RELEASE_LOCK"), true);
});

test("desconto já usado por outro pedido não se repete", async () => {
  const { conn } = fakeConn({ takenCents: [8498, 8496] });
  const issued = await issueChavePixWithConn(conn, { ...ISSUE, random: () => 0 });
  assert.equal(issued.uniqueCents, -6);
  assert.equal(issued.amountCents, 8494);
});

test("4 pedidos abertos de R$ 85,00: o próximo sai sem desconto", async () => {
  const { conn } = fakeConn({ takenCents: [8498, 8496, 8494, 8492] });
  const issued = await issueChavePixWithConn(conn, ISSUE);
  assert.equal(issued.uniqueCents, null);
  assert.equal(issued.amountCents, 8500);
});

test("pedido de R$ 0,05: vira R$ 0,04 ou R$ 0,02, nunca zero", async () => {
  const { conn, calls } = fakeConn();
  const issued = await issueChavePixWithConn(conn, { ...ISSUE, baseCents: 5, random: (n) => n - 1 });
  assert.equal(issued.uniqueCents, -3);
  assert.equal(issued.amountCents, 2);
  const taken = calls.find((c) => c.sql.includes("SELECT ROUND(total * 100)"))!;
  assert.deepEqual(taken.params?.slice(2), [1, 4]);
});

test("sem o lock, sai sem centavos e ainda assim solta o lock", async () => {
  const { conn, calls } = fakeConn({ lockGot: 0 });
  const issued = await issueChavePixWithConn(conn, ISSUE);
  assert.equal(issued.locked, false);
  assert.equal(issued.uniqueCents, null);
  assert.equal(issued.amountCents, 8500);
  assert.ok(calls.some((c) => c.sql.includes("RELEASE_LOCK") && c.params?.[0] === UNIQUE_CENTS_LOCK));
});

test("erro no meio (pedido mudou ou banco falhou) solta o lock e avisa", async () => {
  const changed = fakeConn({ updateAffected: 0 });
  await assert.rejects(issueChavePixWithConn(changed.conn, ISSUE), /mudou/);
  assert.ok(changed.calls[changed.calls.length - 1]!.sql.includes("RELEASE_LOCK"));
  const broken = fakeConn({ throwOnTaken: true });
  await assert.rejects(issueChavePixWithConn(broken.conn, ISSUE), /db caiu/);
  assert.ok(broken.calls[broken.calls.length - 1]!.sql.includes("RELEASE_LOCK"));
});

// ── Tela do cliente: "Pix recebido, estamos confirmando" ───────────────────

test("tela do Pix: avisa Pix recebido só com depósito 100% num pedido de Pix pela chave em aberto", () => {
  const base = { transactionId: "chave_abc", status: "awaiting_payment", bankDepositMatchStatus: "confirmed_100", bankDepositFitid: "bmcp:x" };
  assert.equal(pixChaveDepositFound(base), true);
  assert.equal(pixChaveDepositFound({ ...base, status: "pending" }), true);
  assert.equal(pixChaveDepositFound({ ...base, bankDepositMatchStatus: "ok" }), true);
  // Não é Pix pela chave (gateway): nunca.
  assert.equal(pixChaveDepositFound({ ...base, transactionId: "tx-gateway" }), false);
  // Já pago, concluído ou cancelado: a tela segue o status de sempre.
  assert.equal(pixChaveDepositFound({ ...base, status: "paid" }), false);
  assert.equal(pixChaveDepositFound({ ...base, status: "cancelled" }), false);
  // Sem depósito, depósito não achado, desfeito ou sem FITID: não.
  assert.equal(pixChaveDepositFound({ ...base, bankDepositMatchStatus: null }), false);
  assert.equal(pixChaveDepositFound({ ...base, bankDepositMatchStatus: "not_found" }), false);
  assert.equal(pixChaveDepositFound({ ...base, bankDepositMatchStatus: "group_undone" }), false);
  assert.equal(pixChaveDepositFound({ ...base, bankDepositFitid: "" }), false);
  assert.equal(pixChaveDepositFound(null), false);
});
