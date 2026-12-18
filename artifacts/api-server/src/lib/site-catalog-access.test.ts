import assert from "node:assert/strict";
import test from "node:test";
import {
  PAYMENT_FLOW_API_PATHS,
  catalogGrantAllows,
  isFullCatalogRequest,
  parseCatalogIds,
  signCatalogGrant,
  adminSessionStillOpen,
  visitorMaySeeFullCatalog,
} from "./site-catalog-access";

test("a vitrine fechada esconde a lista e o checkout com ids continua", () => {
  assert.equal(isFullCatalogRequest("GET", "/api/products", {}), true);
  assert.equal(isFullCatalogRequest("GET", "/api/products", { ids: "abc,def" }), false);
  assert.equal(isFullCatalogRequest("GET", "/api/order-bumps", {}), true);
  assert.equal(isFullCatalogRequest("GET", "/api/order-bumps", { productIds: "abc" }), false);
  assert.equal(isFullCatalogRequest("GET", "/api/catalogo", {}), true);
  assert.equal(isFullCatalogRequest("GET", "/api/catalogo/pdf", {}), true);
  assert.equal(isFullCatalogRequest("GET", "/api/social-proof/feed", {}), true);
  assert.equal(isFullCatalogRequest("POST", "/api/flash-offers/draw", {}), true);
  assert.deepEqual(parseCatalogIds(" a, b, a "), ["a", "b"]);
});

test("pagamento, PIX, KYC, motoboy e admin não são a vitrine", () => {
  for (const path of PAYMENT_FLOW_API_PATHS) {
    assert.equal(isFullCatalogRequest("POST", path, {}), false, path);
    assert.equal(isFullCatalogRequest("GET", path, {}), false, path);
  }
});

test("sessão admin vencida não abre o catálogo", () => {
  const now = Date.parse("2026-11-28T12:00:00.000Z");
  assert.equal(adminSessionStillOpen(new Date(now + 1000), now), true);
  assert.equal(adminSessionStillOpen(new Date(now - 1), now), false);
  assert.equal(adminSessionStillOpen(null, now), false);
});

test("cookie inválido ou ausente não abre o catálogo; sessão admin abre", () => {
  assert.equal(visitorMaySeeFullCatalog({ policyLocked: true, siteCookieValid: false, adminSession: false }), false);
  assert.equal(visitorMaySeeFullCatalog({ policyLocked: true, siteCookieValid: true, adminSession: false }), true);
  assert.equal(visitorMaySeeFullCatalog({ policyLocked: true, siteCookieValid: false, adminSession: true }), true);
  assert.equal(visitorMaySeeFullCatalog({ policyLocked: false, siteCookieValid: false, adminSession: false }), true);
});

test("o token do checkout só abre os ids que ele carrega", () => {
  const secret = "c".repeat(40);
  const now = Date.parse("2026-11-28T12:00:00.000Z");
  const grant = signCatalogGrant(["b", "a"], now, secret);
  assert.equal(catalogGrantAllows(grant, ["a"], secret, now + 1000), true);
  assert.equal(catalogGrantAllows(grant, ["a", "b"], secret, now + 1000), true);
  assert.equal(catalogGrantAllows(grant, ["a", "c"], secret, now + 1000), false);
  assert.equal(catalogGrantAllows(grant, ["a"], secret, now + 11 * 60 * 1000), false);
  assert.equal(catalogGrantAllows("", ["a"], secret, now), false);
  assert.equal(isFullCatalogRequest("GET", "/api/raffles", {}), false);
  assert.equal(isFullCatalogRequest("GET", "/api/raffles/abc", {}), false);
  assert.equal(isFullCatalogRequest("GET", "/api/raffles/reservations/abc/status", {}), false);
  assert.equal(isFullCatalogRequest("POST", "/api/checkout/pix", {}), false);
  assert.equal(isFullCatalogRequest("POST", "/api/orders", {}), false);
  assert.equal(isFullCatalogRequest("GET", "/api/kyc/pedido-1", {}), false);
});

test("falha ao ler a proteção deixa o catálogo fechado", () => {
  assert.equal(visitorMaySeeFullCatalog({ policyLocked: true, siteCookieValid: false, adminSession: false }), false);
});
