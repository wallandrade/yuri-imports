import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import { planSellerOrderItemEdit } from "./order-edit-surplus-policy";
import { adminMayEditOrders, orderEditGrantFromRow, requireOrderEditGrant, sellerStaffMayAccess } from "./seller-staff-access";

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

test("linha do banco: só 1/true libera", () => {
  assert.equal(orderEditGrantFromRow(undefined), false);
  assert.equal(orderEditGrantFromRow(null), false);
  assert.equal(orderEditGrantFromRow({}), false);
  assert.equal(orderEditGrantFromRow({ can_edit_orders: 0 }), false);
  assert.equal(orderEditGrantFromRow({ can_edit_orders: null }), false);
  assert.equal(orderEditGrantFromRow({ can_edit_orders: "0" }), false);
  assert.equal(orderEditGrantFromRow({ can_edit_orders: 1 }), true);
  assert.equal(orderEditGrantFromRow({ can_edit_orders: true }), true);
  assert.equal(orderEditGrantFromRow({ can_edit_orders: "1" }), true);
});

async function statusOf(session: Record<string, unknown> | null): Promise<number> {
  const api = express();
  api.use((req, _res, next) => {
    if (session) (req as express.Request & { adminSession?: unknown }).adminSession = session;
    next();
  });
  api.patch("/admin/orders/:id/edit", requireOrderEditGrant, (_req, res) => { res.json({ ok: true }); });
  const server = http.createServer(api);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/admin/orders/1/edit`, { method: "PATCH" });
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
  assert.match(auth, /sellerStaffMayAccess\(req\.method, path, \{ canEditOrders \}\)/);
  assert.match(auth, /router\.patch\("\/admin\/users\/:id\/order-edit", requirePrimaryAdmin/);

  const products = readFileSync(path.join(here, "../routes/products.ts"), "utf8");
  assert.match(products, /router\.post\("\/admin\/products", requirePrimaryAdmin/);
});
