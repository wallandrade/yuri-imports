import test from "node:test";
import assert from "node:assert/strict";
import { parseStoreCategoryGroups, STORE_CATEGORY_GROUPS_MAX_GROUPS } from "./store-category-groups";

test("vazio apaga a configuração", () => {
  assert.deepEqual(parseStoreCategoryGroups(""), { ok: true, groups: [] });
  assert.deepEqual(parseStoreCategoryGroups("[]"), { ok: true, groups: [] });
});

test("limpa nomes e deixa cada categoria em um grupo só", () => {
  const parsed = parseStoreCategoryGroups(JSON.stringify([
    { title: "  Cosméticos ", categories: ["Skincare", " Cabelos  ", "skincare", "", 5] },
    { title: "Saúde", categories: ["Cabelos", "Emagrecimento"] },
  ]));
  assert.deepEqual(parsed, {
    ok: true,
    groups: [
      { title: "Cosméticos", categories: ["Skincare", "Cabelos"] },
      { title: "Saúde", categories: ["Emagrecimento"] },
    ],
  });
});

test("recusa formato errado, grupo sem nome, nome repetido e grupos demais", () => {
  for (const raw of ["{", "{}", "[1]", JSON.stringify([{ title: " ", categories: [] }])]) {
    assert.equal(parseStoreCategoryGroups(raw).ok, false, raw);
  }
  assert.equal(parseStoreCategoryGroups(JSON.stringify([{ title: "A" }, { title: "a" }])).ok, false);
  assert.equal(parseStoreCategoryGroups(JSON.stringify([{ title: "x".repeat(41) }])).ok, false);
  const many = Array.from({ length: STORE_CATEGORY_GROUPS_MAX_GROUPS + 1 }, (_, i) => ({ title: `G${i}`, categories: [] }));
  assert.equal(parseStoreCategoryGroups(JSON.stringify(many)).ok, false);
});

test("não mexe nos espaços de dentro do nome da categoria", () => {
  const parsed = parseStoreCategoryGroups(JSON.stringify([{ title: "G", categories: ["  Corpo  e Banho "] }]));
  assert.deepEqual(parsed, { ok: true, groups: [{ title: "G", categories: ["Corpo  e Banho"] }] });
});

test("tira caracteres de controle", () => {
  const parsed = parseStoreCategoryGroups(JSON.stringify([{ title: "Kits\n<b>", categories: ["A\u0000B"] }]));
  assert.deepEqual(parsed, { ok: true, groups: [{ title: "Kits <b>", categories: ["AB"] }] });
});
