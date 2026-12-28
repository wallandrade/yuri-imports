import test from "node:test";
import assert from "node:assert/strict";
import { buildCategoryMenu, OTHER_CATEGORIES_TITLE, parseCategoryGroups } from "./category-menu";

const store = ["Emagrecimento", "Skincare", "Cabelos", "Acessórios"];

test("sem grupos, mostra a lista simples como hoje", () => {
  assert.deepEqual(buildCategoryMenu([], store), [{ title: null, categories: store }]);
  assert.deepEqual(buildCategoryMenu([], []), []);
});

test("agrupa, usa o nome da loja e manda o resto para Outras categorias", () => {
  const groups = parseCategoryGroups(JSON.stringify([
    { title: "Cosméticos", categories: ["skincare ", "Cabelos", "Perfumes"] },
    { title: "Vazio", categories: ["Não existe"] },
    { title: "Saúde", categories: ["Emagrecimento", "Cabelos"] },
  ]));
  assert.deepEqual(buildCategoryMenu(groups, store), [
    { title: "Cosméticos", categories: ["Skincare", "Cabelos"] },
    { title: "Saúde", categories: ["Emagrecimento"] },
    { title: OTHER_CATEGORIES_TITLE, categories: ["Acessórios"] },
  ]);
});

test("grupos que não batem com nada voltam para a lista simples", () => {
  const groups = [{ title: "X", categories: ["Nada"] }];
  assert.deepEqual(buildCategoryMenu(groups, store), [{ title: null, categories: store }]);
});

test("grupo chamado Outras categorias recebe o resto, sem cabeçalho repetido", () => {
  const groups = [{ title: "Cosméticos", categories: ["Skincare"] }, { title: "outras categorias", categories: ["Cabelos"] }];
  assert.deepEqual(buildCategoryMenu(groups, store), [
    { title: "Cosméticos", categories: ["Skincare"] },
    { title: "outras categorias", categories: ["Cabelos", "Emagrecimento", "Acessórios"] },
  ]);
});

test("valor salvo estranho não quebra o menu", () => {
  for (const raw of ["", "{", "{}", "null", "[1, null, {\"title\": \"\"}]", undefined]) {
    assert.deepEqual(parseCategoryGroups(raw), [], String(raw));
  }
  assert.deepEqual(parseCategoryGroups('[{"title":"A","categories":["B",3," "]}]'), [{ title: "A", categories: ["B"] }]);
});
