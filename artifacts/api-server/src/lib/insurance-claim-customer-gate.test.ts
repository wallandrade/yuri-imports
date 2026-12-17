import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertCustomerInsuranceChoiceAllowed,
  InsuranceClaimError,
  insuranceChoiceStatusesFor,
} from "./insurance-claims-policy";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, "..");

function code(expected: string) {
  return (err: unknown) => err instanceof InsuranceClaimError && err.code === expected;
}

const fullOrder = {
  userId: "cliente-1",
  parentOrderId: null,
  includeInsurance: true,
  insurancePlan: "full",
  insuranceReshipCount: 0,
};

test("cliente nao pede estorno sem o admin marcar o extravio", () => {
  for (const status of [null, "", "none"]) {
    assert.throws(
      () => assertCustomerInsuranceChoiceAllowed({ ...fullOrder, insuranceClaimStatus: status }, "cliente-1", "choose_refund"),
      code("LOSS_NOT_CONFIRMED"),
    );
  }
});

test("cliente nao pede reenvio sem o admin marcar o extravio", () => {
  assert.throws(
    () => assertCustomerInsuranceChoiceAllowed({ ...fullOrder, insuranceClaimStatus: "none" }, "cliente-1", "choose_reship"),
    code("LOSS_NOT_CONFIRMED"),
  );
});

test("depois do extravio marcado o cliente escolhe estorno ou reenvio", () => {
  const order = { ...fullOrder, insuranceClaimStatus: "first_lost" };
  assert.equal(assertCustomerInsuranceChoiceAllowed(order, "cliente-1", "choose_refund"), "choose_refund");
  assert.equal(assertCustomerInsuranceChoiceAllowed(order, "cliente-1", "choose_reship"), "choose_reship");
});

test("pedido de outro cliente parece inexistente", () => {
  assert.throws(
    () => assertCustomerInsuranceChoiceAllowed({ ...fullOrder, insuranceClaimStatus: "first_lost" }, "cliente-2", "choose_refund"),
    code("NOT_FOUND"),
  );
  assert.throws(
    () => assertCustomerInsuranceChoiceAllowed({ ...fullOrder, userId: null, insuranceClaimStatus: "first_lost" }, "", "choose_refund"),
    code("NOT_FOUND"),
  );
  assert.throws(() => assertCustomerInsuranceChoiceAllowed(null, "cliente-1", "choose_refund"), code("NOT_FOUND"));
});

test("cliente nao escolhe pelo pedido de reenvio", () => {
  assert.throws(
    () => assertCustomerInsuranceChoiceAllowed(
      { ...fullOrder, parentOrderId: "pai", insuranceClaimStatus: "first_lost" },
      "cliente-1",
      "choose_refund",
    ),
    code("USE_PARENT"),
  );
});

test("cliente nao repete a escolha", () => {
  assert.throws(
    () => assertCustomerInsuranceChoiceAllowed({ ...fullOrder, insuranceClaimStatus: "refund_product" }, "cliente-1", "choose_refund"),
    code("ALREADY_REFUNDED"),
  );
  assert.throws(
    () => assertCustomerInsuranceChoiceAllowed({ ...fullOrder, insuranceClaimStatus: "reship_sent", insuranceReshipCount: 1 }, "cliente-1", "choose_reship"),
    code("RESHIP_LIMIT"),
  );
  assert.throws(
    () => assertCustomerInsuranceChoiceAllowed({ ...fullOrder, insuranceClaimStatus: "reship_pending" }, "cliente-1", "choose_refund"),
    code("RESHIP_LIMIT"),
  );
});

test("seguro reduzido continua sem estorno para o cliente", () => {
  assert.throws(
    () => assertCustomerInsuranceChoiceAllowed(
      { ...fullOrder, insurancePlan: "reduced", insuranceClaimStatus: "first_lost" },
      "cliente-1",
      "choose_refund",
    ),
    code("REDUCED_NO_REFUND"),
  );
});

test("acao desconhecida e recusada", () => {
  assert.throws(
    () => assertCustomerInsuranceChoiceAllowed({ ...fullOrder, insuranceClaimStatus: "first_lost" }, "cliente-1", "grant_cashback"),
    code("INVALID_INPUT"),
  );
});

test("a trava no banco aceita so first_lost para o cliente", () => {
  assert.deepEqual(insuranceChoiceStatusesFor({ requireConfirmedLoss: true }), ["first_lost"]);
  assert.deepEqual(insuranceChoiceStatusesFor(), ["none", "first_lost"]);
});

test("rota do cliente confere o extravio antes de mexer no pedido", () => {
  const route = readFileSync(path.join(srcRoot, "routes/insurance.ts"), "utf8");
  const customerRoute = route.slice(
    route.indexOf('router.post("/me/orders/:id/insurance-claim"'),
    route.indexOf('router.get("/admin/store-credits"'),
  );
  assert.ok(customerRoute.length > 0);
  const gate = customerRoute.indexOf("assertCustomerInsuranceChoiceAllowed(");
  assert.ok(gate > 0, "a rota do cliente chama a regra");
  assert.ok(gate < customerRoute.indexOf("chooseInsuranceReship("));
  assert.ok(gate < customerRoute.indexOf("chooseProductRefund("));
  assert.equal(customerRoute.match(/requireConfirmedLoss: true/g)?.length, 2);
});

test("chamado aberto pelo cliente nao marca o extravio sozinho", () => {
  const support = readFileSync(path.join(srcRoot, "routes/support.ts"), "utf8");
  assert.equal(/markFirstLost\s*\(/.test(support), false);
});

test("reenvio e estorno travam o pedido antes de agir", () => {
  const claims = readFileSync(path.join(here, "insurance-claims.ts"), "utf8");
  const reship = claims.slice(claims.indexOf("export async function chooseInsuranceReship"), claims.indexOf("export async function chooseProductRefund"));
  assert.ok(reship.indexOf("claimInsuranceStatus(") > 0);
  assert.ok(reship.indexOf("claimInsuranceStatus(") < reship.indexOf("createReshipmentChildOrder("));
  const refund = claims.slice(claims.indexOf("export async function chooseProductRefund"), claims.indexOf("export async function markSecondLost"));
  assert.ok(refund.indexOf("lockOrderForWallet(") > 0);
  assert.ok(refund.indexOf("lockOrderForWallet(") < refund.indexOf("applyStoreCredit("));
});
