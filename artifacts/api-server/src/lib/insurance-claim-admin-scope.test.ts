import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { decideInsuranceClaimAdminAccess } from "./insurance-claim-admin-scope";

const here = path.dirname(fileURLToPath(import.meta.url));

const primary = { role: "admin" as const, hasGlobalAccess: true, sellerCode: null };
const sellerAna = { role: "admin" as const, hasGlobalAccess: false, sellerCode: "ana" };
const sellerStaff = { role: "vendedora" as const, hasGlobalAccess: true, sellerCode: null };

test("admin principal mexe no seguro de qualquer pedido", () => {
  assert.deepEqual(decideInsuranceClaimAdminAccess(primary, { sellerCode: "ana" }), { ok: true });
  assert.deepEqual(decideInsuranceClaimAdminAccess(primary, { sellerCode: "bia" }), { ok: true });
  assert.deepEqual(decideInsuranceClaimAdminAccess(primary, { sellerCode: null }), { ok: true });
});

test("admin com seller só mexe no seguro dos próprios pedidos", () => {
  assert.deepEqual(decideInsuranceClaimAdminAccess(sellerAna, { sellerCode: "ana" }), { ok: true });
  assert.deepEqual(decideInsuranceClaimAdminAccess(sellerAna, { sellerCode: " ANA " }), { ok: true });
  const other = decideInsuranceClaimAdminAccess(sellerAna, { sellerCode: "bia" });
  assert.equal(other.ok, false);
  assert.equal(!other.ok && other.status, 404);
  const noSeller = decideInsuranceClaimAdminAccess(sellerAna, { sellerCode: null });
  assert.equal(!noSeller.ok && noSeller.status, 404);
});

test("vendedora nunca mexe no seguro, nem em pedido com o seller dela", () => {
  const own = decideInsuranceClaimAdminAccess(sellerStaff, { sellerCode: "ana" });
  assert.equal(!own.ok && own.status, 403);
  const scopedStaff = decideInsuranceClaimAdminAccess({ ...sellerStaff, hasGlobalAccess: false, sellerCode: "ana" }, { sellerCode: "ana" });
  assert.equal(!scopedStaff.ok && scopedStaff.status, 403);
});

test("sem sessão, sem seller vinculado ou sem pedido não passa", () => {
  const noSession = decideInsuranceClaimAdminAccess(null, { sellerCode: "ana" });
  assert.equal(!noSession.ok && noSession.status, 401);
  const unbound = decideInsuranceClaimAdminAccess({ role: "admin", hasGlobalAccess: false, sellerCode: null }, { sellerCode: null });
  assert.equal(!unbound.ok && unbound.status, 403);
  const missing = decideInsuranceClaimAdminAccess(primary, undefined);
  assert.equal(!missing.ok && missing.status, 404);
});

test("rota do admin bloqueia a vendedora e confere o seller antes de qualquer ação do seguro", () => {
  const route = readFileSync(path.join(here, "../routes/insurance.ts"), "utf8");
  const start = route.indexOf('router.post("/admin/orders/:id/insurance-claim"');
  assert.notEqual(start, -1, "rota do sinistro do admin não encontrada");
  const end = route.indexOf("\nrouter.", start + 1);
  const block = route.slice(start, end === -1 ? route.indexOf("export default", start) : end);
  const declaration = block.slice(0, block.indexOf("=>"));
  assert.match(declaration, /requireAdminAuth\s*,\s*forbidSellerStaff\s*,/);

  const guard = block.indexOf("decideInsuranceClaimAdminAccess(getAdminScope(req)");
  assert.notEqual(guard, -1, "rota não confere o seller do pedido");
  for (const call of [
    "markFirstLost(",
    "chooseInsuranceReship(",
    "chooseProductRefund(",
    "markSecondLost(",
    "grantInsuranceCashbackIfEligible(",
    "insurancePixRefundDone: true",
  ]) {
    const at = block.indexOf(call);
    assert.notEqual(at, -1, `ação ${call} não encontrada`);
    assert.ok(guard < at, `${call} roda antes da checagem do seller`);
  }
  const between = block.slice(guard, block.indexOf("markFirstLost("));
  assert.match(between, /if \(!access\.ok\)[\s\S]*return;/);
});
