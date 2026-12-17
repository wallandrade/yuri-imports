import assert from "node:assert/strict";
import test from "node:test";
import { deliverCorrectionWhatsapp } from "./delivery-correction-send";

const PHONE = "5511988887777";

function deps() {
  const sent: Array<{ instance: string; phone: string; message?: string; origin?: string }> = [];
  let queued = 0;
  let posted = 0;
  let sendError = "";
  return {
    readSetting: async () => "n8n",
    enqueue: async () => {
      queued += 1;
      return { ok: true };
    },
    sendNow: async (draft: { instance: string; phone: string; message?: string; origin?: string }) => {
      sent.push(draft);
      return sendError ? { ok: false, error: sendError } : { ok: true };
    },
    postJson: async () => {
      posted += 1;
      return { ok: true };
    },
    sent,
    queued: () => queued,
    posted: () => posted,
    failWith(error: string) { sendError = error; },
  };
}

test("correção de entrega sai na hora pela Z-API e ignora o n8n", async () => {
  const io = deps();
  const result = await deliverCorrectionWhatsapp({
    sellerCode: null,
    phone: PHONE,
    message: "corrija o CPF",
  }, io);
  assert.deepEqual(result, { ok: true });
  assert.equal(io.posted(), 0);
  assert.equal(io.queued(), 0);
  assert.equal(io.sent.length, 1);
  assert.equal(io.sent[0]?.instance, "main");
  assert.equal(io.sent[0]?.phone, PHONE);
  assert.equal(io.sent[0]?.origin, "corrigir_dados");
});

test("correção da Poly usa a instância da Poly", async () => {
  const io = deps();
  const result = await deliverCorrectionWhatsapp({
    sellerCode: "poly",
    phone: PHONE,
    message: "corrija o CEP",
  }, io);
  assert.equal(result.ok, true);
  assert.equal(io.sent[0]?.instance, "poly");
  assert.equal(io.posted(), 0);
});

test("falha da Z-API não conta como enviada", async () => {
  const io = deps();
  io.failWith("zapi_not_configured");
  const result = await deliverCorrectionWhatsapp({
    sellerCode: "123",
    phone: PHONE,
    message: "corrija o endereço",
  }, io);
  assert.deepEqual(result, { ok: false, error: "WhatsApp não configurado." });
  assert.equal(io.queued(), 0);
  assert.equal(io.posted(), 0);
});
