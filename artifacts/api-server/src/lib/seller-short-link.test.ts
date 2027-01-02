import { test } from "node:test";
import assert from "node:assert/strict";
import { allowedStoreOrigin, bitlyToken, parseBitlyShortUrl, sellerLongUrl } from "./seller-short-link";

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
