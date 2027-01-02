import test from "node:test";
import assert from "node:assert/strict";
import { legacyProductImageUrl, LEGACY_PRODUCT_IMAGE_HOSTS, productImageContentType, productImageKeyFromPublicUrl } from "./product-image-key";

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

test("foto antiga: só host conhecido da loja e pasta products/", () => {
  const old = `https://${LEGACY_PRODUCT_IMAGE_HOSTS[0]}`;
  assert.equal(
    legacyProductImageUrl(`${old}/products/unassigned/1779364049178-5251aafdc640.jpg`),
    `${old}/products/unassigned/1779364049178-5251aafdc640.jpg`,
  );
  const bad = [
    `${old}/payment-proofs/x/1779364049178-5251aafdc640.jpg`,
    `${old}/products/a/1779364049178-5251aafdc640.jpg?x=1`,
    `https://pub-00000000000000000000000000000000.r2.dev/products/a/1779364049178-5251aafdc640.jpg`,
    `${old}.evil.com/products/a/1779364049178-5251aafdc640.jpg`,
    `http://${LEGACY_PRODUCT_IMAGE_HOSTS[0]}/products/a/1779364049178-5251aafdc640.jpg`,
    `https://user@${LEGACY_PRODUCT_IMAGE_HOSTS[0]}/products/a/1779364049178-5251aafdc640.jpg`,
  ];
  for (const url of bad) assert.equal(legacyProductImageUrl(url), null, url);
  assert.equal(legacyProductImageUrl(`${old}/products/a/1779364049178-5251aafdc640.jpg`, ["bad host/x"]), null);
});
