import assert from "node:assert/strict";
import test from "node:test";

// O handler importa o pool do banco; a URL falsa basta (nenhuma consulta é feita aqui).
process.env.DATABASE_URL ||= "mysql://teste:teste@127.0.0.1:1/teste";
const { __testing } = await import("./whatsapp-proof-group-handler");
type Deps = Parameters<typeof __testing.resolveProofTarget>[2];

const KA_SELLER = "5545988776655";
const config = { kaSenders: [KA_SELLER] };
const kaOrder = { id: "k1", orderNumber: 3379, status: "pending", total: 99.9, clientName: "Ana", createdAt: null };

function deps(over: Partial<NonNullable<Deps>> = {}): NonNullable<Deps> & { kaCalls: number[] } {
  const kaCalls: number[] = [];
  return {
    kaCalls,
    findYuriOrder: async () => null,
    fetchKa: async (n) => { kaCalls.push(n); return { status: "not_found" }; },
    saveKaSnapshot: async () => true,
    kaConfigured: () => true,
    ...over,
  } as NonNullable<Deps> & { kaCalls: number[] };
}

test("vendedora da Ka: vai na Ka mesmo com o número existindo na Yuri", async () => {
  const d = deps({
    findYuriOrder: async () => ({ id: "y1", orderNumber: 3379, status: "pending" }),
    fetchKa: async () => ({ status: "found", order: kaOrder }),
  });
  const result = await __testing.resolveProofTarget({ orderNumber: 3379, storeHint: null, senderPhone: KA_SELLER }, config, d);
  assert.equal(result.kind, "found");
  if (result.kind === "found") {
    assert.equal(result.target.store, "ka");
    assert.equal(result.target.orderRef, "ka:k1");
  }
});

test("loja Ka explícita e pedido inexistente na Ka: não cai pra Yuri", async () => {
  const d = deps({ findYuriOrder: async () => ({ id: "y1", orderNumber: 3379, status: "pending" }) });
  const result = await __testing.resolveProofTarget({ orderNumber: 3379, storeHint: "ka", senderPhone: "1" }, config, d);
  assert.deepEqual(result, { kind: "not_found", store: "ka" });
});

test("API da Ka fora do ar com loja Ka: não pendura em pedido da Yuri", async () => {
  const d = deps({
    findYuriOrder: async () => ({ id: "y1", orderNumber: 3379, status: "pending" }),
    fetchKa: async () => ({ status: "unavailable", reason: "ka_http_503" }),
  });
  const result = await __testing.resolveProofTarget({ orderNumber: 3379, storeHint: "ka", senderPhone: "1" }, config, d);
  assert.deepEqual(result, { kind: "ka_unavailable", reason: "ka_http_503" });
});

test("sem loja e número só na Ka: acha na Ka com aviso", async () => {
  const d = deps({ fetchKa: async () => ({ status: "found", order: kaOrder }) });
  const result = await __testing.resolveProofTarget({ orderNumber: 3379, storeHint: null, senderPhone: "1" }, config, d);
  assert.equal(result.kind, "found");
  if (result.kind === "found") {
    assert.equal(result.target.store, "ka");
    assert.match(String(result.target.note), /não existe na Yuri/);
  }
});

test("sem loja e número nas duas: fica na Yuri (como antes) com aviso na pendência", async () => {
  const d = deps({
    findYuriOrder: async () => ({ id: "y1", orderNumber: 3379, status: "pending" }),
    fetchKa: async () => ({ status: "found", order: kaOrder }),
  });
  const result = await __testing.resolveProofTarget({ orderNumber: 3379, storeHint: null, senderPhone: "1" }, config, d);
  assert.equal(result.kind, "found");
  if (result.kind === "found") {
    assert.equal(result.target.store, "yuri");
    assert.equal(result.target.orderRef, "y1");
    assert.match(String(result.target.note), /a Ka também tem um pedido #3379/);
  }
});

test("\"yuri\" na legenda: nem consulta a Ka", async () => {
  const d = deps({ findYuriOrder: async () => ({ id: "y1", orderNumber: 5, status: "pending" }) });
  const result = await __testing.resolveProofTarget({ orderNumber: 5, storeHint: "yuri", senderPhone: KA_SELLER }, config, d);
  assert.equal(result.kind, "found");
  assert.deepEqual(d.kaCalls, []);
});

test("Ka sem integração configurada: Yuri segue exatamente como antes", async () => {
  const d = deps({ kaConfigured: () => false });
  const result = await __testing.resolveProofTarget({ orderNumber: 5, storeHint: null, senderPhone: "1" }, config, d);
  assert.deepEqual(result, { kind: "not_found", store: "yuri" });
  assert.deepEqual(d.kaCalls, []);
});

test("sem a tabela do retrato da Ka: não registra nada", async () => {
  const d = deps({ fetchKa: async () => ({ status: "found", order: kaOrder }), saveKaSnapshot: async () => false });
  const result = await __testing.resolveProofTarget({ orderNumber: 3379, storeHint: "ka", senderPhone: "1" }, config, d);
  assert.deepEqual(result, { kind: "tables_missing" });
});
