import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import { limitedEditAddsHiddenProduct, planSellerOrderItemEdit } from "./order-edit-surplus-policy";
import {
  adminGrantsFromRow,
  adminMayCreateProducts,
  adminMayEditOrders,
  requireOrderEditGrant,
  requireProductCreateGrant,
  sellerStaffMayAccess,
} from "./seller-staff-access";

const here = path.dirname(fileURLToPath(import.meta.url));

test("allowlist: só a edição do pedido entra com a liberação, nada mais", () => {
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/orders/10/edit"), false);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/orders/10/edit", { canEditOrders: false }), false);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/orders/10/edit", { canEditOrders: true }), true);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/orders/10/edit/", { canEditOrders: true }), true);
  // Outros verbos e rotas vizinhas continuam fechados.
  assert.equal(sellerStaffMayAccess("POST", "/api/admin/orders/10/edit", { canEditOrders: true }), false);
  assert.equal(sellerStaffMayAccess("PUT", "/api/admin/orders/10/edit", { canEditOrders: true }), false);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/orders/10/status", { canEditOrders: true }), false);
  assert.equal(sellerStaffMayAccess("POST", "/api/admin/orders/10/difference-charge", { canEditOrders: true }), false);
  assert.equal(sellerStaffMayAccess("POST", "/api/admin/orders/10/surplus-return", { canEditOrders: true }), false);
  assert.equal(sellerStaffMayAccess("POST", "/api/admin/products", { canEditOrders: true }), false);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/products/1", { canEditOrders: true }), false);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/orders/10/edit/extra", { canEditOrders: true }), false);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/orders/a/b/edit", { canEditOrders: true }), false);
});

test("quem edita: principal sempre; limitado e vendedora só com a liberação", () => {
  assert.equal(adminMayEditOrders({ isPrimary: true }), true);
  assert.equal(adminMayEditOrders({ isPrimary: 1 }), true);
  assert.equal(adminMayEditOrders({ isPrimary: false }), false);
  assert.equal(adminMayEditOrders({ isPrimary: false, canEditOrders: false }), false);
  assert.equal(adminMayEditOrders({ isPrimary: false, canEditOrders: "true" }), false);
  assert.equal(adminMayEditOrders({ isPrimary: false, canEditOrders: 1 }), false);
  assert.equal(adminMayEditOrders({ isPrimary: false, canEditOrders: true }), true);
  assert.equal(adminMayEditOrders(null), false);
  assert.equal(adminMayEditOrders(undefined), false);
});

test("linha do banco: só 1/true libera, cada liberação por si", () => {
  const none = { canEditOrders: false, canCreateProducts: false };
  assert.deepEqual(adminGrantsFromRow(undefined), none);
  assert.deepEqual(adminGrantsFromRow(null), none);
  assert.deepEqual(adminGrantsFromRow({}), none);
  assert.deepEqual(adminGrantsFromRow({ can_edit_orders: 0, can_create_products: null }), none);
  assert.deepEqual(adminGrantsFromRow({ can_edit_orders: "0", can_create_products: "true" }), none);
  assert.deepEqual(adminGrantsFromRow({ can_edit_orders: 1 }), { canEditOrders: true, canCreateProducts: false });
  assert.deepEqual(adminGrantsFromRow({ can_create_products: true }), { canEditOrders: false, canCreateProducts: true });
  assert.deepEqual(adminGrantsFromRow({ can_edit_orders: "1", can_create_products: 1 }), { canEditOrders: true, canCreateProducts: true });
});

test("allowlist: liberação de produtos abre a tela de Produtos, menos backup e restaurar", () => {
  const grants = { canCreateProducts: true };
  assert.equal(sellerStaffMayAccess("GET", "/api/admin/products"), false);
  assert.equal(sellerStaffMayAccess("POST", "/api/admin/products"), false);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/products/abc"), false);
  assert.equal(sellerStaffMayAccess("GET", "/api/admin/products", grants), true);
  assert.equal(sellerStaffMayAccess("GET", "/api/admin/products/saved-brands", grants), true);
  assert.equal(sellerStaffMayAccess("PUT", "/api/admin/products/saved-brands", grants), true);
  assert.equal(sellerStaffMayAccess("GET", "/api/admin/products/abc/cost-history", grants), true);
  assert.equal(sellerStaffMayAccess("POST", "/api/admin/products", grants), true);
  assert.equal(sellerStaffMayAccess("POST", "/api/admin/products/upload-image", grants), true);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/products/abc", grants), true);
  assert.equal(sellerStaffMayAccess("DELETE", "/api/admin/products/abc", grants), true);
  // Backup e restaurar continuam só do admin principal.
  assert.equal(sellerStaffMayAccess("GET", "/api/admin/products/export-backup", grants), false);
  assert.equal(sellerStaffMayAccess("POST", "/api/admin/products/export-backup", grants), false);
  assert.equal(sellerStaffMayAccess("POST", "/api/admin/products/restore-backup", grants), false);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/products/restore-backup", grants), false);
  assert.equal(sellerStaffMayAccess("DELETE", "/api/admin/products/export-backup", grants), false);
  // Configurações, estoque e pedidos seguem fechados só com esta liberação.
  assert.equal(sellerStaffMayAccess("GET", "/api/admin/settings", grants), false);
  assert.equal(sellerStaffMayAccess("PUT", "/api/admin/settings/admin_saved_brands", grants), false);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/products/abc/extra", grants), false);
  assert.equal(sellerStaffMayAccess("PATCH", "/api/admin/orders/1/edit", grants), false);
  assert.equal(sellerStaffMayAccess("POST", "/api/admin/products", { canEditOrders: true }), false);
});

test("quem cadastra: principal sempre; os outros só com a liberação", () => {
  assert.equal(adminMayCreateProducts({ isPrimary: true }), true);
  assert.equal(adminMayCreateProducts({ isPrimary: false }), false);
  assert.equal(adminMayCreateProducts({ isPrimary: false, canEditOrders: true }), false);
  assert.equal(adminMayCreateProducts({ isPrimary: false, canCreateProducts: 1 }), false);
  assert.equal(adminMayCreateProducts({ isPrimary: false, canCreateProducts: true }), true);
  assert.equal(adminMayCreateProducts(null), false);
});

test("edição limitada não coloca produto oculto novo no pedido", () => {
  const catalog = new Map<string, { isActive?: boolean | null }>([
    ["ativo", { isActive: true }],
    ["oculto", { isActive: false }],
  ]);
  const base = { previousProductIds: ["oculto-antigo"], catalog: new Map([...catalog, ["oculto-antigo", { isActive: false }]]) };
  assert.equal(limitedEditAddsHiddenProduct({ ...base, isPrimary: false, incomingIds: ["ativo"] }), false);
  assert.equal(limitedEditAddsHiddenProduct({ ...base, isPrimary: false, incomingIds: ["oculto-antigo"] }), false);
  assert.equal(limitedEditAddsHiddenProduct({ ...base, isPrimary: false, incomingIds: ["ativo", "oculto"] }), true);
  assert.equal(limitedEditAddsHiddenProduct({ ...base, isPrimary: true, incomingIds: ["oculto"] }), false);
  assert.equal(limitedEditAddsHiddenProduct({ ...base, isPrimary: false, incomingIds: ["fora-do-catalogo"] }), false);
});

async function statusOf(session: Record<string, unknown> | null, route: "edit" | "product" = "edit"): Promise<number> {
  const api = express();
  api.use((req, _res, next) => {
    if (session) (req as express.Request & { adminSession?: unknown }).adminSession = session;
    next();
  });
  api.patch("/admin/orders/:id/edit", requireOrderEditGrant, (_req, res) => { res.json({ ok: true }); });
  api.post("/admin/products", requireProductCreateGrant, (_req, res) => { res.json({ ok: true }); });
  const server = http.createServer(api);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const res = route === "edit"
      ? await fetch(`http://127.0.0.1:${port}/admin/orders/1/edit`, { method: "PATCH" })
      : await fetch(`http://127.0.0.1:${port}/admin/products`, { method: "POST" });
    return res.status;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("rota de editar pedido: 403 sem a liberação, 200 com ela", async () => {
  assert.equal(await statusOf(null), 403);
  assert.equal(await statusOf({ isPrimary: true, role: "admin" }), 200);
  assert.equal(await statusOf({ isPrimary: false, role: "admin" }), 403);
  assert.equal(await statusOf({ isPrimary: false, role: "admin", canEditOrders: true }), 200);
  assert.equal(await statusOf({ isPrimary: false, role: "vendedora" }), 403);
  assert.equal(await statusOf({ isPrimary: false, role: "vendedora", canEditOrders: true }), 200);
  assert.equal(await statusOf({ isPrimary: false, role: "vendedora", canCreateProducts: true }), 403);
});

test("rota de cadastrar produto: 403 sem a liberação, 200 com ela", async () => {
  assert.equal(await statusOf(null, "product"), 403);
  assert.equal(await statusOf({ isPrimary: true }, "product"), 200);
  assert.equal(await statusOf({ isPrimary: false, role: "vendedora" }, "product"), 403);
  assert.equal(await statusOf({ isPrimary: false, role: "vendedora", canEditOrders: true }, "product"), 403);
  assert.equal(await statusOf({ isPrimary: false, role: "vendedora", canCreateProducts: true }, "product"), 200);
  assert.equal(await statusOf({ isPrimary: false, role: "admin", canCreateProducts: true }, "product"), 200);
});

test("plano da edição: vendedora com liberação segue a regra do limitado", () => {
  const blocked = planSellerOrderItemEdit({
    actor: { role: "vendedora", isPrimary: false, canEditOrders: false },
    currentStatus: "pending",
    previousTotal: 80,
    newTotal: 120,
    paidAmount: null,
  });
  assert.equal(blocked.allowed, false);
  const granted = planSellerOrderItemEdit({
    actor: { role: "vendedora", isPrimary: false, canEditOrders: true },
    currentStatus: "pending",
    previousTotal: 80,
    newTotal: 120,
    paidAmount: null,
  });
  const limited = planSellerOrderItemEdit({
    actor: { role: "admin", isPrimary: false },
    currentStatus: "pending",
    previousTotal: 80,
    newTotal: 120,
    paidAmount: null,
  });
  assert.equal(granted.allowed, true);
  assert.deepEqual(granted, limited);
});

test("código: edição usa a liberação, sessão leva a liberação, Motoboy fica com o admin", () => {
  const orders = readFileSync(path.join(here, "../routes/orders.ts"), "utf8");
  assert.match(orders, /router\.patch\("\/admin\/orders\/:id\/edit", requireAdminAuth, requireOrderEditGrant, async/);
  const start = orders.indexOf('router.patch("/admin/orders/:id/edit"');
  const end = orders.indexOf("\nrouter.", start + 10);
  const editRoute = orders.slice(start, end);
  assert.match(editRoute, /editActor\.role === "vendedora" && convertMotoboyToNormal === true/);
  // Desconto, e-mail e CPF continuam só do admin principal.
  assert.match(editRoute, /resolveOrderEditDiscount\(\{\s*isPrimary: isPrimaryEditor/);
  assert.match(editRoute, /resolveOrderEditContactWrite\(\{\s*isPrimary: isPrimaryEditor/);
  // Outras rotas de pedido seguem bloqueadas para a vendedora.
  assert.match(orders, /router\.post\("\/admin\/orders\/:id\/difference-charge", requireAdminAuth, forbidSellerStaff/);
  assert.match(orders, /router\.patch\("\/admin\/orders\/:id\/status", requireAdminAuth, forbidSellerStaff/);

  const auth = readFileSync(path.join(here, "../routes/admin-auth.ts"), "utf8");
  assert.match(auth, /sellerStaffMayAccess\(req\.method, path, grants\)/);
  assert.match(auth, /router\.patch\("\/admin\/users\/:id\/permissions", requirePrimaryAdmin/);
  // A troca de uma liberação grava só a coluna enviada (não regrava a outra com o que leu antes).
  const permRoute = auth.slice(auth.indexOf('router.patch("/admin/users/:id/permissions"'));
  assert.match(permRoute, /onDuplicateKeyUpdate\(\{ set: \{ \.\.\.changed,/);
  assert.doesNotMatch(permRoute.slice(0, permRoute.indexOf("\nrouter.")), /before\.canEditOrders|before\.canCreateProducts/);
  assert.match(editRoute, /limitedEditAddsHiddenProduct\(\{\s*isPrimary: isPrimaryEditor/);

  const products = readFileSync(path.join(here, "../routes/products.ts"), "utf8");
  for (const route of [
    'router.get("/admin/products", requireAdminAuth, requireProductCreateGrant,',
    'router.post("/admin/products", requireAdminAuth, requireProductCreateGrant,',
    'router.post("/admin/products/upload-image", requireAdminAuth, requireProductCreateGrant,',
    'router.patch("/admin/products/:id", requireAdminAuth, requireProductCreateGrant,',
    'router.delete("/admin/products/:id", requireAdminAuth, requireProductCreateGrant,',
    'router.get("/admin/products/:id/cost-history", requireAdminAuth, requireProductCreateGrant,',
    'router.get("/admin/products/saved-brands", requireAdminAuth, requireProductCreateGrant,',
    'router.put("/admin/products/saved-brands", requireAdminAuth, requireProductCreateGrant,',
  ]) {
    assert.ok(products.includes(route), route);
  }
  // Backup e restaurar do catálogo seguem só do admin principal.
  assert.match(products, /router\.get\("\/admin\/products\/export-backup", requirePrimaryAdmin/);
  assert.match(products, /router\.post\("\/admin\/products\/export-backup", requirePrimaryAdmin/);
  assert.match(products, /router\.post\("\/admin\/products\/restore-backup", requirePrimaryAdmin/);
  // Quem não é o principal fica na auditoria ao criar, editar ou excluir.
  assert.match(products, /auditCatalogChange\(req, "product_create"/);
  assert.match(products, /auditCatalogChange\(req, "product_update"/);
  assert.match(products, /auditCatalogChange\(req, "product_delete"/);
});
