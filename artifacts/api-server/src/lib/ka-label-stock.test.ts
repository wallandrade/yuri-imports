import assert from "node:assert/strict";
import test from "node:test";
import { kaLabelLane, kaLabelQueueLane, kaLabelReferenceId, parseKaPendingLabels } from "./ka-label-stock";

test("etiqueta da KA entra no depósito certo e São Paulo não vira pool", () => {
  assert.equal(kaLabelLane("loja"), "loja");
  assert.equal(kaLabelLane("motoboy"), "motoboy");
  assert.equal(kaLabelLane("minas"), "minas");
  assert.equal(kaLabelLane("santa_catarina"), "santa_catarina");
  assert.equal(kaLabelLane("sao_paulo"), null);
  assert.equal(kaLabelLane("foz"), null);
});

test("a lista da KA ignora linha sem depósito da Yuri", () => {
  const rows = parseKaPendingLabels({
    labels: [
      {
        labelId: "pkg-1",
        orderNumber: 90,
        customerName: "Ana",
        status: "Etiqueta gerada",
        code: "AB123",
        warehouse: "santa_catarina",
        products: [{ productId: "p1", name: "Tirze", quantity: 2 }],
      },
      {
        labelId: "pkg-2",
        warehouse: "sao_paulo",
        products: [{ productId: "p1", name: "Tirze", quantity: 1 }],
      },
    ],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.labelId, "pkg-1");
  assert.equal(rows[0]?.warehouse, "santa_catarina");
  assert.equal(rows[0]?.products[0]?.quantity, 2);
  assert.equal(kaLabelReferenceId("pkg-1"), "ka-label:pkg-1");
});

test("pedido da KA de São Paulo vai para a aba São Paulo e abate o saldo Motoboy", () => {
  const rows = parseKaPendingLabels({
    labels: [
      { labelId: "o-sp", orderNumber: 10, warehouse: "motoboy", lane: "sao_paulo", products: [{ productId: "p1", name: "Tirze", quantity: 1 }] },
      { labelId: "o-moto", orderNumber: 11, warehouse: "motoboy", lane: "motoboy", products: [] },
      { labelId: "o-old", orderNumber: 12, warehouse: "minas", products: [] },
      { labelId: "o-bad", orderNumber: 13, warehouse: "minas", lane: "sao_paulo", products: [] },
    ],
  });
  assert.deepEqual(rows.map((row) => [row.labelId, row.warehouse, row.lane]), [
    ["o-sp", "motoboy", "sao_paulo"],
    ["o-moto", "motoboy", "motoboy"],
    ["o-old", "minas", "minas"],
    ["o-bad", "minas", "minas"],
  ]);
  assert.equal(kaLabelQueueLane("motoboy", "sao_paulo"), "sao_paulo");
  assert.equal(kaLabelQueueLane("santa_catarina", "sao_paulo"), "santa_catarina");
  assert.equal(kaLabelQueueLane("motoboy", "loja"), "motoboy");
  assert.equal(kaLabelQueueLane("motoboy", undefined), "motoboy");
});

test("pedido da KA de Foz Guaçu vai para a aba Foz e abate o saldo Foz da Yuri", () => {
  const rows = parseKaPendingLabels({
    labels: [{ labelId: "o-foz", orderNumber: 20, warehouse: "loja", lane: "loja", products: [{ productId: "p1", name: "Tirze", quantity: 1 }] }],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.warehouse, "loja");
  assert.equal(rows[0]?.lane, "loja");
  assert.equal(kaLabelQueueLane("loja", "sao_paulo"), "loja");
});
