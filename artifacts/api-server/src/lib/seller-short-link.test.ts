import { test } from "node:test";
import assert from "node:assert/strict";
import { allowedStoreOrigin, bitlyToken, parseBitlyShortUrl, parseShortenerSetting, sellerLongUrl, sellersVisibleToLogin } from "./seller-short-link";

test("origem da loja: só https e domínio da lista", () => {
  assert.equal(allowedStoreOrigin("https://compras-yu.com"), "https://compras-yu.com");
  assert.equal(allowedStoreOrigin("https://www.compras-yu.com/"), "https://www.compras-yu.com");
  assert.equal(allowedStoreOrigin("http://compras-yu.com"), null);
  assert.equal(allowedStoreOrigin("https://compras-yu.com.evil.com"), null);
  assert.equal(allowedStoreOrigin("https://barbearia-ka-imports-abc.vercel.app"), null);
  assert.equal(allowedStoreOrigin("https://compras-yu.com/admin"), null);
  assert.equal(allowedStoreOrigin("https://user@compras-yu.com"), null);
  assert.equal(allowedStoreOrigin("https://compras-yu.com:8443"), null);
  assert.equal(allowedStoreOrigin(""), null);
  assert.equal(allowedStoreOrigin(undefined), null);
});

test("URL longa igual à dos botões Loja e Pgto", () => {
  assert.equal(sellerLongUrl("https://compras-yu.com", "bruna", "store"), "https://compras-yu.com/bruna");
  assert.equal(sellerLongUrl("https://compras-yu.com", "Bruna", "payment"), "https://compras-yu.com/pagamento?seller=bruna");
  assert.equal(sellerLongUrl("https://compras-yu.com", "a b", "store"), "https://compras-yu.com/a%20b");
});

test("só aceita bit.ly do Bitly", () => {
  assert.equal(parseBitlyShortUrl({ link: "https://bit.ly/3AbC_d-9" }), "https://bit.ly/3AbC_d-9");
  assert.equal(parseBitlyShortUrl({ link: "http://bit.ly/abc" }), null);
  assert.equal(parseBitlyShortUrl({ link: "https://evil.com/abc" }), null);
  assert.equal(parseBitlyShortUrl({ link: "https://bit.ly/abc?x=1" }), null);
  assert.equal(parseBitlyShortUrl({ link: "https://bit.ly/a/b" }), null);
  assert.equal(parseBitlyShortUrl({}), null);
  assert.equal(parseBitlyShortUrl(null), null);
});

test("chave vem só de BITLY_ACCESS_TOKEN", () => {
  assert.equal(bitlyToken({}), "");
  assert.equal(bitlyToken({ BITLY_ACCESS_TOKEN: "  abc " }), "abc");
});

test("login que não é o principal só vê os próprios vendedores", () => {
  const sellers = [
    { slug: "bruna", displayName: "Bruna" },
    { slug: "vd12", displayName: "Carla Souza" },
    { slug: "yuri", displayName: "" },
    { slug: "ab", displayName: "" },
  ];
  const slugs = (user: string, scope: string | null = null) => sellersVisibleToLogin(user, scope, sellers).map((s) => s.slug);
  assert.deepEqual(slugs("bruna"), ["bruna"]);
  assert.deepEqual(slugs("Bruna2"), ["bruna"]);
  assert.deepEqual(slugs("carla"), ["vd12"]);
  assert.deepEqual(slugs("qualquer", "yuri"), ["yuri"]);
  assert.deepEqual(slugs("ab"), ["ab"]);
  assert.deepEqual(slugs("abc"), []);
  assert.deepEqual(slugs(""), []);
  assert.deepEqual(slugs("123"), []);
  assert.deepEqual(slugs("b"), []);
});

test("chave do encurtador: sem valor fica ligada, só false desliga", () => {
  assert.equal(parseShortenerSetting(undefined), true);
  assert.equal(parseShortenerSetting(null), true);
  assert.equal(parseShortenerSetting("true"), true);
  assert.equal(parseShortenerSetting("false"), false);
  assert.equal(parseShortenerSetting(" FALSE "), false);
});
