import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkSellerLinkName, RESERVED_SELLER_LINK_NAMES } from "./seller-link-slug";

const here = path.dirname(fileURLToPath(import.meta.url));

test("nome do link: tira acento, espaço vira hífen, minúsculo", () => {
  assert.deepEqual(checkSellerLinkName("  Larissa Souza "), { ok: true, name: "larissa-souza" });
  assert.deepEqual(checkSellerLinkName("João"), { ok: true, name: "joao" });
  assert.deepEqual(checkSellerLinkName("vd--12!!"), { ok: true, name: "vd-12" });
  assert.deepEqual(checkSellerLinkName("-ana-"), { ok: true, name: "ana" });
});

test("nome do link: curto, vazio ou longo demais é recusado", () => {
  assert.deepEqual(checkSellerLinkName(""), { ok: false, error: "INVALID_LINK_NAME" });
  assert.deepEqual(checkSellerLinkName("a"), { ok: false, error: "INVALID_LINK_NAME" });
  assert.deepEqual(checkSellerLinkName("!!!"), { ok: false, error: "INVALID_LINK_NAME" });
  assert.deepEqual(checkSellerLinkName("x".repeat(61)), { ok: false, error: "INVALID_LINK_NAME" });
  assert.deepEqual(checkSellerLinkName(null), { ok: false, error: "INVALID_LINK_NAME" });
});

test("nome do link: rota da loja não pode virar link de vendedor", () => {
  for (const name of ["admin", "checkout", "Pagamento", "minha conta", "redefinir-senha", "api"]) {
    assert.deepEqual(checkSellerLinkName(name), { ok: false, error: "RESERVED_LINK_NAME" }, name);
  }
});

test("nome do link: toda rota reservada do front também é reservada na API", () => {
  const front = readFileSync(path.resolve(here, "../../../ka-imports/src/lib/seller-link.ts"), "utf8");
  const block = front.slice(front.indexOf("RESERVED_ROOT_SEGMENTS = new Set(["), front.indexOf("]);", front.indexOf("RESERVED_ROOT_SEGMENTS")));
  const names = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(names.length > 10);
  for (const name of names) assert.ok(RESERVED_SELLER_LINK_NAMES.has(name), name);
});

test("link com nome trocado: pedido e cobrança guardam o código interno", () => {
  const assign = readFileSync(path.resolve(here, "assign-checkout-seller.ts"), "utf8");
  assert.match(assign, /resolveSellerSlugs\(requested\)/);
  const charges = readFileSync(path.resolve(here, "../routes/custom-charges.ts"), "utf8");
  assert.match(charges, /acceptedPublicSellerCode\(internalSellerCode/);
  const sellers = readFileSync(path.resolve(here, "../routes/sellers.ts"), "utf8");
  assert.match(sellers, /router\.post\("\/admin\/sellers\/:slug\/link", requirePrimaryAdmin/);
  assert.match(sellers, /deleteSellerLinkNames\(slug\)/);
});

test("grupos e geupos são da página do grupo, não de vendedor", () => {
  for (const name of ["grupos", "Grupos", "geupos"]) {
    assert.deepEqual(checkSellerLinkName(name), { ok: false, error: "RESERVED_LINK_NAME" }, name);
  }
});
