import assert from "node:assert/strict";
import test from "node:test";
import { limitedLineDiscountsForEdit } from "./line-discount";

test("a prévia do limitado usa o mesmo desconto que o servidor grava", () => {
  const stored = [
    { id: "a", lineDiscount: 10, selectedVariants: [{ groupName: "Dose", option: "5mg" }] },
    { id: "a", lineDiscount: 0, selectedVariants: [{ groupName: "Dose", option: "10mg" }] },
    { id: "b", lineDiscount: 4 },
  ];
  assert.deepEqual(limitedLineDiscountsForEdit(stored, [
    { id: "a", selectedVariants: [{ groupName: "Dose", option: "5mg" }] },
    { id: "a", selectedVariants: [{ groupName: "Dose", option: "10mg" }] },
    { id: "b" },
  ]), [10, 0, 4]);
  assert.deepEqual(limitedLineDiscountsForEdit(
    [{ id: "a", lineDiscount: 10 }, { id: "a", lineDiscount: 0 }],
    [{ id: "a" }, { id: "a" }],
  ), [10, 0]);
  assert.deepEqual(limitedLineDiscountsForEdit(stored, [
    { id: "a", selectedVariants: [{ groupName: "Dose", option: "15mg" }] },
  ]), [0]);
  assert.deepEqual(limitedLineDiscountsForEdit(
    [{ id: "a", lineDiscount: 10 }, { id: "a", lineDiscount: 0 }],
    [{ id: "a" }],
  ), [0]);
});
