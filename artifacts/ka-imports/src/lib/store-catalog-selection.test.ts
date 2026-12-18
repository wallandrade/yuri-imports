import assert from "node:assert/strict";
import test from "node:test";
import {
  catalogCategoryOn,
  catalogSelectedNames,
  catalogSelectionAll,
  catalogToggleCategory,
} from "./store-catalog-selection";

const all = ["Botox", "Peptídeo", "Tirzepatida"];

test("Completo junta tudo e um card passa a escolher só aquela categoria", () => {
  const start = catalogSelectionAll();
  assert.deepEqual(catalogSelectedNames(start, all), all);
  assert.equal(catalogCategoryOn(start, "Botox"), true);
  const botox = catalogToggleCategory(start, "Botox", all);
  assert.equal(botox.all, false);
  assert.deepEqual(catalogSelectedNames(botox, all), ["Botox"]);
  const two = catalogToggleCategory(botox, "Peptídeo", all);
  assert.deepEqual(catalogSelectedNames(two, all), ["Botox", "Peptídeo"]);
  const back = catalogToggleCategory(catalogToggleCategory(two, "Botox", all), "Peptídeo", all);
  assert.equal(back.all, true);
  const every = ["Peptídeo", "Tirzepatida"].reduce((current, name) => catalogToggleCategory(current, name, all), botox);
  assert.equal(every.all, true);
});
