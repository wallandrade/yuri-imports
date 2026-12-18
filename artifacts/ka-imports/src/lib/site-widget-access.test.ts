import assert from "node:assert/strict";
import test from "node:test";

import { effectiveSiteProtected, isSitePasswordExemptPath, normalizeSitePath, shouldMountStorefrontWidgets } from "./site-widget-access";

test("rotas isentas continuam fora da senha do site", () => {
  for (const location of [
    "/admin",
    "/admin/login",
    "/kyc",
    "/kyc/pedido-1",
    "/motoboy",
    "/motoboy/rota",
    "/checkout",
    "/checkout?cupom=1",
    "/pix",
    "/pix/abc",
    "/success",
    "/pagamento",
    "/payment-link",
    "/payment-link/xyz",
    "/redefinir-senha",
    "/redefinir-senha?token=abc",
    "/corrigir-entrega",
    "/corrigir-entrega?token=abc",
  ]) {
    assert.equal(isSitePasswordExemptPath(location), true, location);
  }
});

test("caminho codificado não fura a senha do site", () => {
  assert.equal(normalizeSitePath("/admin%2ehtml"), "/admin.html");
  assert.equal(isSitePasswordExemptPath("/admin%2ehtml"), false);
  assert.equal(normalizeSitePath("/%2e%2e/admin"), "/admin");
  assert.equal(isSitePasswordExemptPath("/%2e%2e/checkout"), true);
  assert.equal(isSitePasswordExemptPath("/loja%2fcheckout"), false);
  assert.equal(normalizeSitePath("/admin%2flogin"), "/admin/login");
  assert.equal(isSitePasswordExemptPath("/admin%2flogin"), true);
});

test("prefixo parecido não libera a senha do site", () => {
  for (const location of [
    "/admin-x",
    "/administrator",
    "/kycfoo",
    "/motoboy-extra",
    "/motoboys",
    "/checkout-foo",
    "/pixel",
    "/successful",
    "/pagamento-extra",
  ]) {
    assert.equal(isSitePasswordExemptPath(location), false, location);
  }
});

test("vitrine e checkout de seller continuam atrás da senha do site", () => {
  for (const location of ["/", "/produto/1", "/loja/checkout", "/ofertas", "/catalogo", "/login", "/rifas/pix/1"]) {
    assert.equal(isSitePasswordExemptPath(location), false, location);
  }
});

test("widgets não montam na espera nem com o site bloqueado", () => {
  const blocked = { location: "/", sessionUnlocked: false, siteProtected: true as const };
  const loading = { location: "/", sessionUnlocked: false, siteProtected: null };
  assert.equal(shouldMountStorefrontWidgets(blocked), false);
  assert.equal(shouldMountStorefrontWidgets(loading), false);
  assert.equal(shouldMountStorefrontWidgets({ ...loading, location: "/produto/1" }), false);
  assert.equal(shouldMountStorefrontWidgets({ ...blocked, location: "/loja/checkout" }), false);
  assert.equal(shouldMountStorefrontWidgets({ ...loading, location: "/login" }), false);
});

test("widgets montam com o site aberto, com a sessão ou numa rota isenta", () => {
  assert.equal(shouldMountStorefrontWidgets({
    location: "/",
    sessionUnlocked: false,
    siteProtected: false,
  }), true);
  assert.equal(shouldMountStorefrontWidgets({
    location: "/",
    sessionUnlocked: true,
    siteProtected: null,
  }), true);
  assert.equal(shouldMountStorefrontWidgets({
    location: "/checkout",
    sessionUnlocked: false,
    siteProtected: null,
  }), true);
  assert.equal(shouldMountStorefrontWidgets({
    location: "/pagamento",
    sessionUnlocked: false,
    siteProtected: true,
  }), true);
  assert.equal(shouldMountStorefrontWidgets({
    location: "/pix/abc",
    sessionUnlocked: false,
    siteProtected: true,
  }), true);
  assert.equal(shouldMountStorefrontWidgets({
    location: "/kyc/pedido-1",
    sessionUnlocked: false,
    siteProtected: true,
  }), true);
  assert.equal(shouldMountStorefrontWidgets({
    location: "/corrigir-entrega",
    sessionUnlocked: false,
    siteProtected: true,
  }), true);
  assert.equal(shouldMountStorefrontWidgets({
    location: "/redefinir-senha",
    sessionUnlocked: false,
    siteProtected: true,
  }), true);
  assert.equal(shouldMountStorefrontWidgets({
    location: "/motoboy",
    sessionUnlocked: false,
    siteProtected: true,
  }), true);
  assert.equal(shouldMountStorefrontWidgets({
    location: "/admin",
    sessionUnlocked: false,
    siteProtected: true,
  }), true);
});

test("sair de uma rota isenta não reaproveita a decisão aberta na home", () => {
  const fromCheckout = { location: "/checkout", site: false };
  assert.equal(effectiveSiteProtected({
    location: "/",
    exempt: false,
    unlocked: false,
    decision: fromCheckout,
  }), null);
  assert.equal(shouldMountStorefrontWidgets({
    location: "/",
    sessionUnlocked: false,
    siteProtected: effectiveSiteProtected({
      location: "/",
      exempt: false,
      unlocked: false,
      decision: fromCheckout,
    }),
  }), false);
  assert.equal(effectiveSiteProtected({
    location: "/",
    exempt: false,
    unlocked: false,
    decision: { location: "/", site: true },
  }), true);
});

test("o sorteio da oferta única não começa enquanto a senha bloqueia", () => {
  const spentIfMounted = (siteProtected: boolean | null) => shouldMountStorefrontWidgets({
    location: "/",
    sessionUnlocked: false,
    siteProtected,
  });
  assert.equal(spentIfMounted(null), false);
  assert.equal(spentIfMounted(true), false);
  assert.equal(spentIfMounted(false), true);
});
