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
  pixChaveTxidForOrder,
} from "./pix-chave";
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
  assert.equal(pixChaveTxidForOrder(1042, "x"), "YI1042");
  assert.equal(pixChaveTxidForOrder(null, "ab-cd"), "YIabcd");
});

// ── QR Code ────────────────────────────────────────────────────────────────

test("QR do copia e cola: versão, máscara e módulos conferidos com leitor externo", () => {
  // A matriz abaixo foi conferida contra a biblioteca qrcode (Python) com a
  // mesma versão/máscara e lida de volta com zxing-cpp.
  const code = buildStaticPixBrCode({ config: CONFIG, amountCents: 22037, txid: "YI1042" });
  const qr = encodeQr(code);
  assert.equal(qr.version, 8);
  assert.equal(qr.size, 49);
  assert.equal(qr.mask, 5);
  const hash = crypto.createHash("sha256").update(qr.modules.map((r) => r.map((b) => (b ? "1" : "0")).join("")).join("\n")).digest("hex");
  assert.equal(hash, "686af503724bb4d2e3bd85d5289dce5229f34dc1a294713e88d189fb566d5705");
});

test("QR vira imagem SVG pronta para a tela do Pix", () => {
  const url = qrSvgDataUrl("teste");
  assert.ok(url.startsWith("data:image/svg+xml;base64,"));
  const svg = Buffer.from(url.split(",")[1]!, "base64").toString("utf8");
  assert.ok(svg.startsWith("<svg"));
  assert.ok(svg.includes("viewBox=\"0 0 29 29\""));
});

// ── Centavos únicos ────────────────────────────────────────────────────────

test("centavos: nunca repete o valor final de outro pedido", () => {
  const taken = [22001, 22002, 22003];
  for (let i = 0; i < 200; i++) {
    const c = pickUniqueCents(22000, taken)!;
    assert.ok(c >= 1 && c <= 99);
    assert.ok(!taken.includes(22000 + c));
  }
});

test("centavos: sem nenhum livre, sai sem centavos (null)", () => {
  const all = Array.from({ length: 99 }, (_, i) => 22001 + i);
  assert.equal(pickUniqueCents(22000, all), null);
  assert.equal(pickUniqueCents(22000, all.slice(1)), 1);
  assert.equal(pickUniqueCents(0, []), null);
});

test("centavos: sorteio usa só os livres", () => {
  assert.equal(pickUniqueCents(10000, [10001], () => 0), 2);
  assert.equal(pickUniqueCents(10000, [], () => 98), 99);
  assert.equal(centsToMoneyString(22037), "220.37");
  assert.equal(centsToMoneyString(5), "0.05");
});

test("pedido de Pix pela chave: transactionId e leitura dos centavos", () => {
  const tx = newPixChaveTransactionId();
  assert.ok(tx.startsWith(PIX_CHAVE_TX_PREFIX));
  assert.ok(isPixChaveTransactionId(tx));
  assert.equal(isPixChaveTransactionId("dep_123"), false);
  assert.equal(isPixChaveTransactionId(null), false);
  assert.equal(orderPixUniqueCents({ pixUniqueCents: 37 }), 37);
  assert.equal(orderPixUniqueCents({ pixUniqueCents: 0 }), 0);
  assert.equal(orderPixUniqueCents({ pixUniqueCents: 100 }), 0);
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

test("preço bruto inclui os centavos do Pix (edição não gera sobra de centavos)", () => {
  const base = { subtotal: 200, shippingCost: 20, insuranceAmount: 0, discountAmount: 0, total: 220.37 };
  assert.equal(grossOrderPrice({ ...base, pixUniqueCents: 37 }), 220.37);
  assert.equal(grossOrderPrice({ ...base, total: 220 }), 220);
  assert.equal(pixUniqueCentsAmount(37), 0.37);
  assert.equal(pixUniqueCentsAmount(0), 0);
  assert.equal(pixUniqueCentsAmount("12"), 0.12);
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
    pixUniqueCents: 37,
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
  const matches = run([credit(BMCP, 22037, "Parente Que Pagou")], [order("o1", 22037)]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0]!.orderId, "o1");
  assert.equal(matches[0]!.nameScore, 1);
});

test("CSV do grupo também vale; OFX/gateway não", () => {
  assert.equal(run([credit(`${GROUP_CSV_FITID_PREFIX}x`, 22037, "Outro")], [order("o1", 22037)]).length, 1);
  assert.equal(run([credit("OFX-FITID-1", 22037, "Outro")], [order("o1", 22037)]).length, 0);
});

test("linha recém-chegada espera 20 min (comprovante da Ka pode reservar antes)", () => {
  const ages = new Map([[BMCP, NOW - 5 * 60 * 1000]]);
  assert.equal(run([credit(BMCP, 22037, "Outro")], [order("o1", 22037)], { ages }).length, 0);
  assert.equal(run([credit(BMCP, 22037, "Outro")], [order("o1", 22037)], { ages: new Map() }).length, 0);
});

test("dois pedidos com o mesmo valor: não grava (fica pro admin)", () => {
  assert.equal(run([credit(BMCP, 22037, "Outro")], [order("o1", 22037), order("o2", 22037, { pixUniqueCents: null })]).length, 0);
});

test("pedido sem centavos únicos (não é Pix pela chave) não casa só pelo valor", () => {
  assert.equal(run([credit(BMCP, 22037, "Outro")], [order("o1", 22037, { pixUniqueCents: null })]).length, 0);
});

test("dois Pix iguais no lote: não grava nenhum", () => {
  assert.equal(run([credit(BMCP, 22037, "A"), credit(`${BANCO_MCP_FITID_PREFIX}bbb`, 22037, "B")], [order("o1", 22037)]).length, 0);
});

test("valor de pedido da Ka no grupo: não grava", () => {
  assert.equal(run([credit(BMCP, 22037, "Outro")], [order("o1", 22037)], { external: [22037] }).length, 0);
});

test("Pix de antes do pedido existir ou fora da janela: não grava", () => {
  assert.equal(run([credit(BMCP, 22037, "Outro", "2026-12-23")], [order("o1", 22037)]).length, 0);
  assert.equal(run([credit(BMCP, 22037, "Outro", "2026-12-30")], [order("o1", 22037)]).length, 0);
  assert.equal(run([credit(BMCP, 22037, "Outro", "2026-12-29")], [order("o1", 22037)]).length, 1);
});

test("pedido cancelado, já com depósito ou já casado no lote: não grava", () => {
  assert.equal(run([credit(BMCP, 22037, "Outro")], [order("o1", 22037, { status: "cancelled" })]).length, 0);
  assert.equal(run([credit(BMCP, 22037, "Outro")], [order("o1", 22037, { bankDepositMatchStatus: "confirmed_100", bankDepositFitid: "x" })]).length, 0);
  assert.equal(run([credit(BMCP, 22037, "Outro")], [order("o1", 22037)], { taken: ["o1"] }).length, 0);
});

test("dia do pedido conta no fuso de São Paulo (pedido 23h30 do dia 23)", () => {
  const late = order("o1", 22037, { createdAt: "2026-12-24T02:30:00.000Z" });
  assert.equal(run([credit(BMCP, 22037, "Outro", "2026-12-23")], [late]).length, 1);
});
