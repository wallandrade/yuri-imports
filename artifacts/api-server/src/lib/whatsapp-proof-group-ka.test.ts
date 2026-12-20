import assert from "node:assert/strict";
import test from "node:test";

import {
  isKaOrderRef,
  isProofGroupCandidate,
  isProofSenderAllowed,
  kaOrderRef,
  parseProofOrderNumber,
  parseProofStoreHint,
  proofGroupConfig,
  proofNotAwaitingPaymentMessage,
  proofReceivedMessage,
  proofStatementMatchedMessage,
  proofStatementReviewMessage,
  readProofInbound,
  resolveProofStore,
  storeOfOrderRef,
} from "./whatsapp-proof-group";

// ka-proof-orders importa o pool do banco; a URL falsa basta (nenhuma consulta é feita aqui).
process.env.DATABASE_URL ||= "mysql://teste:teste@127.0.0.1:1/teste";
const { fetchKaProofOrder, kaProofOrderUrl, parseKaProofOrder } = await import("./ka-proof-orders");

const GROUP_ID = "120363012345678901@g.us";
const YURI_SELLER = "5535999887766";
const KA_SELLER = "5545988776655";

const env = {
  INTERNAL_PROOF_GROUP_ID: GROUP_ID,
  PROOF_ALLOWED_SENDERS: YURI_SELLER,
  PROOF_KA_SENDERS: KA_SELLER,
} as NodeJS.ProcessEnv;

function body(sender: string, caption: string): Record<string, unknown> {
  return {
    type: "ReceivedCallback",
    isGroup: true,
    phone: GROUP_ID,
    participantPhone: sender,
    senderName: "Vendedora",
    messageId: "MSG1",
    image: { imageUrl: "https://example.test/p.jpg", caption, mimeType: "image/jpeg" },
  };
}

test("legenda com a loja: ka/yuri em qualquer posição, sem pegar pedaço de palavra", () => {
  assert.equal(parseProofStoreHint("#3379 ka"), "ka");
  assert.equal(parseProofStoreHint("KA #3379"), "ka");
  assert.equal(parseProofStoreHint("ka imports 3379"), "ka");
  assert.equal(parseProofStoreHint("#3379 Yuri"), "yuri");
  assert.equal(parseProofStoreHint("#3379"), null);
  assert.equal(parseProofStoreHint("#3379 Kaique"), null);
  assert.equal(parseProofStoreHint("#3379 ka yuri"), null);
});

test("número do pedido com a loja junto na legenda", () => {
  assert.equal(parseProofOrderNumber("ka 3379"), 3379);
  assert.equal(parseProofOrderNumber("3379 ka"), 3379);
  assert.equal(parseProofOrderNumber("Yuri: 3379"), 3379);
  assert.equal(parseProofOrderNumber("ka #3379"), 3379);
  assert.equal(parseProofOrderNumber("3379"), 3379);
  assert.equal(parseProofOrderNumber("ka"), null);
  assert.equal(parseProofOrderNumber("cliente 3379"), null);
});

test("vendedora da Ka entra como remetente autorizado e o comprovante dela é da Ka", () => {
  const config = proofGroupConfig(env)!;
  assert.deepEqual(config.kaSenders, [KA_SELLER]);
  assert.equal(isProofSenderAllowed(config, KA_SELLER), true);
  assert.equal(isProofSenderAllowed(config, "5511900000000"), false);
  assert.equal(isProofGroupCandidate(body(KA_SELLER, "#3379"), config), true);

  const inbound = readProofInbound(body(KA_SELLER, "#3379"))!;
  assert.deepEqual(resolveProofStore(inbound, config), { store: "ka", source: "ka_sender" });
});

test("loja na legenda manda; sem legenda nem vendedora da Ka, segue Yuri como antes", () => {
  const config = proofGroupConfig(env)!;
  assert.deepEqual(resolveProofStore(readProofInbound(body(YURI_SELLER, "#10 ka"))!, config), { store: "ka", source: "caption" });
  assert.deepEqual(resolveProofStore(readProofInbound(body(KA_SELLER, "#10 yuri"))!, config), { store: "yuri", source: "caption" });
  assert.deepEqual(resolveProofStore(readProofInbound(body(YURI_SELLER, "#10"))!, config), { store: "yuri", source: "default" });
});

test("sem PROOF_KA_SENDERS a config segue igual e ninguém vira Ka sozinho", () => {
  const config = proofGroupConfig({ ...env, PROOF_KA_SENDERS: "" } as NodeJS.ProcessEnv)!;
  assert.deepEqual(config.kaSenders, []);
  assert.equal(isProofSenderAllowed(config, KA_SELLER), false);
  assert.deepEqual(resolveProofStore(readProofInbound(body(YURI_SELLER, "#10"))!, config), { store: "yuri", source: "default" });
});

test("referência do pedido da Ka", () => {
  assert.equal(kaOrderRef("abc"), "ka:abc");
  assert.equal(isKaOrderRef("ka:abc"), true);
  assert.equal(isKaOrderRef("abc"), false);
  assert.equal(storeOfOrderRef("ka:abc"), "ka");
  assert.equal(storeOfOrderRef("abc"), "yuri");
});

test("textos da Yuri não mudam; os da Ka dizem que é da Ka", () => {
  assert.equal(proofReceivedMessage(3379), "Pedido #3379 confirmado somente na Yuri ✅\nComprovante registrado, aguardando extrato.");
  assert.equal(proofReceivedMessage(3379, "ka"), "Pedido #3379 confirmado somente na Ka ✅\nComprovante registrado, aguardando extrato.");
  assert.equal(proofStatementMatchedMessage(3379), "Comprovante do pedido #3379 confirmado no extrato ✅");
  assert.equal(proofStatementMatchedMessage(3379, "ka"), "Comprovante do pedido Ka #3379 confirmado no extrato ✅");
  assert.equal(
    proofStatementReviewMessage(3379, "ka"),
    "Comprovante do pedido Ka #3379: Pix de mesmo valor no extrato, mas precisa de conferência manual ⚠️",
  );
  assert.equal(proofNotAwaitingPaymentMessage(3379, "paid"), "Pedido #3379 já estava pago ✅\nComprovante registrado pra conferência.");
  assert.equal(proofNotAwaitingPaymentMessage(3379, "paid", "ka"), "Pedido Ka #3379 já estava pago ✅\nComprovante registrado pra conferência.");
  assert.equal(
    proofNotAwaitingPaymentMessage(3379, "cancelled", "ka"),
    "Pedido Ka #3379 está cancelado ⚠️\nComprovante registrado pra conferência do Wallace.",
  );
});

test("resposta da Ka: só aceita pedido com id e o mesmo número pedido", () => {
  const ok = parseKaProofOrder(
    { order: { id: "o1", orderNumber: 3379, status: "pending", total: "150.50", clientName: "Ana", createdAt: "2026-12-20T10:00:00.000Z" } },
    3379,
  );
  assert.deepEqual(ok, { id: "o1", orderNumber: 3379, status: "pending", total: 150.5, clientName: "Ana", createdAt: "2026-12-20T10:00:00.000Z" });
  assert.equal(parseKaProofOrder({ order: { id: "o1", orderNumber: 3380, total: 1 } }, 3379), null);
  assert.equal(parseKaProofOrder({ order: { orderNumber: 3379, total: 1 } }, 3379), null);
  assert.equal(parseKaProofOrder({ order: { id: "o1", orderNumber: 3379, total: "x" } }, 3379), null);
  assert.equal(parseKaProofOrder(null, 3379), null);
});

test("consulta à Ka: URL, token e respostas", async () => {
  const saved = { base: process.env.LABEL_STOCK_PEER_BASE_URL, token: process.env.LABEL_STOCK_SYNC_TOKEN };
  try {
    delete process.env.LABEL_STOCK_PEER_BASE_URL;
    delete process.env.LABEL_STOCK_SYNC_TOKEN;
    assert.deepEqual(await fetchKaProofOrder(1), { status: "unavailable", reason: "ka_peer_not_configured" });

    process.env.LABEL_STOCK_PEER_BASE_URL = "https://ka.example.test/";
    process.env.LABEL_STOCK_SYNC_TOKEN = "segredo";
    assert.equal(kaProofOrderUrl("https://ka.example.test/", 7), "https://ka.example.test/api/integrations/proof-orders/7");

    const calls: Array<{ url: string; auth: string }> = [];
    const fake = (status: number, payload: unknown) => (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), auth: String((init?.headers as Record<string, string>)?.Authorization || "") });
      return new Response(JSON.stringify(payload), { status });
    }) as typeof fetch;

    const found = await fetchKaProofOrder(7, fake(200, { order: { id: "k7", orderNumber: 7, status: "pending", total: 10 } }));
    assert.equal(found.status, "found");
    assert.deepEqual(calls[0], { url: "https://ka.example.test/api/integrations/proof-orders/7", auth: "Bearer segredo" });
    assert.deepEqual(await fetchKaProofOrder(7, fake(404, { error: "NOT_FOUND" })), { status: "not_found" });
    assert.deepEqual(await fetchKaProofOrder(7, fake(401, {})), { status: "unavailable", reason: "ka_http_401" });
    assert.deepEqual(await fetchKaProofOrder(7, fake(200, { order: { id: "k8", orderNumber: 8, total: 1 } })), { status: "unavailable", reason: "ka_bad_response" });
  } finally {
    if (saved.base === undefined) delete process.env.LABEL_STOCK_PEER_BASE_URL; else process.env.LABEL_STOCK_PEER_BASE_URL = saved.base;
    if (saved.token === undefined) delete process.env.LABEL_STOCK_SYNC_TOKEN; else process.env.LABEL_STOCK_SYNC_TOKEN = saved.token;
  }
});
