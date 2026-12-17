// Route A — testes do proxy de leitura do WhatsApp para o Muse.
// Aprovado pelo Wallace em 06/12/2026.
// Padrão do repo: node:test + tsx (ver package.json, ex.: test:shopee-route).
// Rodar: npm run test:whatsapp-muse
// (script a adicionar no package.json — ver 04-integracao.md)
// Não toca em rede, banco ou env vars: o acesso à Z-API é injetado (fake zapiGet).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  listMuseChats,
  listMuseMessages,
  museReadAmount,
  museReadPage,
  museReadPageSize,
  museReadPhone,
  museZapiStatus,
  type MuseZapiGet,
} from "./whatsapp-muse-read";

const FAKE_SECRET = "segredo-falso-de-teste-1234567890";

test("a trava do Muse não cobre o resto da API", () => {
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../routes/whatsapp-muse.ts"), "utf8");
  assert.match(source, /router\.use\("\/whatsapp\/muse",/);
  assert.equal(source.includes("router.use((req, res, next)"), false);
});

function fakeZapiGet(payload: unknown, failWith?: Error): MuseZapiGet {
  return async (suffix: string) => {
    if (failWith) throw failWith;
    void suffix;
    return payload;
  };
}

test("museReadPhone aceita só dígitos, 10 a 15", () => {
  assert.equal(museReadPhone("553599768759"), "553599768759");
  assert.equal(museReadPhone("+55 (35) 9976-8759"), "553599768759");
  assert.equal(museReadPhone("123"), null);
  assert.equal(museReadPhone("1234567890123456"), null);
  assert.equal(museReadPhone(""), null);
  assert.equal(museReadPhone(undefined), null);
});

test("amount, page e pageSize são limitados", () => {
  assert.equal(museReadAmount("5"), 5);
  assert.equal(museReadAmount("999"), 50);
  assert.equal(museReadAmount("0"), 1);
  assert.equal(museReadAmount("lixo"), 20);
  assert.equal(museReadPage("99"), 40);
  assert.equal(museReadPageSize("99"), 50);
});

test("listMuseChats normaliza chats e marca grupo", async () => {
  const chats = await listMuseChats(
    1,
    20,
    fakeZapiGet([
      { phone: "553599768759", isGroup: false },
      { phone: "120363012345678-group", isGroup: true },
      { phone: "", isGroup: false },
    ]),
  );
  assert.deepEqual(chats, [
    { phone: "553599768759", isGroup: false },
    { phone: "120363012345678-group", isGroup: true },
  ]);
});

test("listMuseChats usa o fallback /chats sem query na página 1", async () => {
  const seen: string[] = [];
  const chats = await listMuseChats(1, 20, async (suffix) => {
    seen.push(suffix);
    if (suffix.startsWith("/chats?page=")) throw new Error("boom");
    return [{ phone: "553599768759" }];
  });
  assert.deepEqual(seen, ["/chats?page=1&pageSize=20", "/chats"]);
  assert.equal(chats[0]?.phone, "553599768759");
});

test("listMuseMessages ordena da mais antiga para a mais nova e não vaza segredo", async () => {
  const messages = await listMuseMessages(
    "553599768759",
    20,
    fakeZapiGet([
      { messageId: "b", fromMe: false, text: { message: "segunda" }, momment: 2000 },
      { messageId: "a", fromMe: false, text: { message: "primeira" }, momment: 1000 },
      { messageId: "c", fromMe: true, text: { message: "resposta da loja" }, momment: 3000 },
    ]),
  );
  assert.deepEqual(
    messages.map((m) => m.id),
    ["a", "b", "c"],
  );
  assert.equal(messages[0]?.phone, "553599768759");
  assert.ok(!JSON.stringify(messages).includes(FAKE_SECRET));
});

test("listMuseMessages usa o fallback /messages quando /chat-messages dá 404", async () => {
  const seen: string[] = [];
  const messages = await listMuseMessages("553599768759", 5, async (suffix) => {
    seen.push(suffix);
    if (suffix.startsWith("/chat-messages/")) throw new Error("zapi_404: not found");
    return [{ messageId: "x", fromMe: false, text: { message: "oi" }, momment: 1000 }];
  });
  assert.deepEqual(seen, [
    "/chat-messages/553599768759?amount=5",
    "/messages/553599768759?amount=5",
  ]);
  assert.equal(messages.length, 1);
});

test("museZapiStatus devolve só o booleano connected", async () => {
  assert.deepEqual(await museZapiStatus(fakeZapiGet({ connected: true, instance: "x", token: FAKE_SECRET })), {
    connected: true,
  });
  assert.deepEqual(await museZapiStatus(fakeZapiGet({ connected: false })), { connected: false });
  assert.deepEqual(await museZapiStatus(fakeZapiGet(null)), { connected: false });
});
