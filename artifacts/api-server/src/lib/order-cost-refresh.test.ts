import assert from "node:assert/strict";
import test from "node:test";

import { costRefreshDetail, fillMissingItemCosts, missingCostProductIds } from "./order-cost-refresh";

test("preenche item com custo zero ou ausente", () => {
  const catalog = new Map([["a", 120.5], ["b", 30]]);
  const { items, changes } = fillMissingItemCosts(
    [
      { id: "a", name: "Tirzec", quantity: 5, price: 761, costPrice: 0 },
      { id: "b", name: "Outro", quantity: 1, price: 50 },
    ],
    catalog,
  );
  assert.equal(items[0].costPrice, 120.5);
  assert.equal(items[1].costPrice, 30);
  assert.equal(changes.length, 2);
  assert.match(costRefreshDetail(changes), /5x Tirzec: R\$ 0\.00 → R\$ 120\.50/);
});

test("não troca custo que já existe no pedido", () => {
  const { items, changes } = fillMissingItemCosts(
    [{ id: "a", name: "X", quantity: 1, price: 10, costPrice: 4 }],
    new Map([["a", 9]]),
  );
  assert.equal(items[0].costPrice, 4);
  assert.equal(changes.length, 0);
});

test("sem custo no catálogo ou produto fora do catálogo fica como está", () => {
  const src = [
    { id: "a", name: "X", quantity: 1, price: 10, costPrice: 0 },
    { id: "z", name: "Avulso", quantity: 1, price: 10 },
  ];
  const { items, changes } = fillMissingItemCosts(src, new Map([["a", 0]]));
  assert.deepEqual(items, src);
  assert.equal(changes.length, 0);
});

test("lista só ids sem custo", () => {
  assert.deepEqual(
    missingCostProductIds([
      { id: "a", costPrice: 0 },
      { id: "b", costPrice: 3 },
      { id: "c" },
      { id: "" },
    ]),
    ["a", "c"],
  );
});
