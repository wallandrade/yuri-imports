import test from "node:test";
import assert from "node:assert/strict";
import { productImageContentType, productImageKeyFromPublicUrl } from "./product-image-key";

const BASE = "https://img.exemplo.com";

test("aceita só foto de produto do próprio R2", () => {
  assert.equal(
    productImageKeyFromPublicUrl(`${BASE}/products/abc123/1735000000000-0123456789ab.webp`, BASE),
    "products/abc123/1735000000000-0123456789ab.webp",
  );
  assert.equal(
    productImageKeyFromPublicUrl(`${BASE}/products/unassigned/1735000000000-0123456789ab.jpg`, `${BASE}/`),
    "products/unassigned/1735000000000-0123456789ab.jpg",
  );
});

test("recusa outras pastas, outros sites e truques no caminho", () => {
  const bad = [
    `${BASE}/payment-proofs/x/1735000000000-0123456789ab.jpg`,
    `${BASE}/tracking-labels/x/1735000000000-0123456789ab.png`,
    `${BASE}/products/../payment-proofs/1735000000000-0123456789ab.jpg`,
    `${BASE}/products/a/b/1735000000000-0123456789ab.jpg`,
    `${BASE}/products/abc/1735000000000-0123456789ab.pdf`,
    `${BASE}/products/abc/1735000000000-0123456789ab.jpg?x=1`,
    `https://outro.com/products/abc/1735000000000-0123456789ab.jpg`,
    `${BASE}.evil.com/products/abc/1735000000000-0123456789ab.jpg`,
    `${BASE}@evil.com/products/abc/1735000000000-0123456789ab.jpg`,
    "data:image/png;base64,AAAA",
    "",
    null,
  ];
  for (const url of bad) assert.equal(productImageKeyFromPublicUrl(url, BASE), null, String(url));
  assert.equal(productImageKeyFromPublicUrl(`${BASE}/products/abc/1735000000000-0123456789ab.jpg`, ""), null);
});

test("tipo da imagem pela extensão", () => {
  assert.equal(productImageContentType("products/a/1-0123456789ab.jpg"), "image/jpeg");
  assert.equal(productImageContentType("products/a/1-0123456789ab.webp"), "image/webp");
  assert.equal(productImageContentType("products/a/1-0123456789ab.svg"), null);
});
