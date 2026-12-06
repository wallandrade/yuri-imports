import assert from "node:assert/strict";
import test from "node:test";

import { mixedBumpUnitPrice, takeBumpPriceRows, type BumpCartLine, type BumpPriceRow } from "./bump-cart-resync";

const variants = [{ groupName: "Cor", option: "Azul" }];

test("âncora e bump do mesmo produto com variante e excedente ficam em uma linha", () => {
  const anchor: BumpCartLine = {
    id: "prod",
    lineKey: "prod:azul",
    isBump: false,
    price: 100,
    quantity: 1,
    selectedVariants: variants,
  };
  const bump: BumpCartLine = {
    id: "bump_oferta",
    lineKey: "bump_oferta",
    isBump: true,
    bumpProductId: "prod",
    price: 10,
    regularPrice: 100,
    quantity: 6,
    bumpMaxQty: 4,
    selectedVariants: variants,
  };
  const rows: BumpPriceRow[] = [
    { id: "prod", sentPrice: 10, currentPrice: 10, quantity: 4, lineKey: "bump_oferta", bumpLine: true },
    { id: "prod", sentPrice: 10, currentPrice: 100, quantity: 2, lineKey: "bump_oferta", bumpLine: true },
  ];
  const pending = rows.map((row) => ({ ...row }));
  const anchorUpdate = takeBumpPriceRows(anchor, pending);
  const bumpUpdate = takeBumpPriceRows(bump, pending);

  assert.equal(anchorUpdate, null);
  assert.equal(pending.length, 0);
  assert.ok(bumpUpdate);
  assert.equal(bumpUpdate.isBump, true);
  assert.equal(bumpUpdate.lineKey, "bump_oferta");
  assert.equal(bumpUpdate.id, "bump_oferta");
  assert.deepEqual(bumpUpdate.selectedVariants, variants);
  assert.equal(bumpUpdate.quantity, 6);
  const displayed = bumpUpdate.price * bumpUpdate.quantity;
  assert.equal(displayed, 4 * 10 + 2 * 100);
  assert.equal(anchor.selectedVariants, variants);
  assert.equal(anchor.price, 100);
  assert.equal(bumpUpdate.bumpOfferQty, 4);
  assert.equal(bumpUpdate.bumpOfferPrice, 10);
  assert.equal(bumpUpdate.bumpExcessPrice, 100);
  assert.equal(mixedBumpUnitPrice({
    quantity: 4,
    offerQty: bumpUpdate.bumpOfferQty,
    offerPrice: bumpUpdate.bumpOfferPrice,
    excessPrice: bumpUpdate.bumpExcessPrice,
    fallback: bumpUpdate.price,
  }) * 4, 40);
  assert.equal(mixedBumpUnitPrice({
    quantity: 3,
    offerQty: bumpUpdate.bumpOfferQty,
    offerPrice: bumpUpdate.bumpOfferPrice,
    excessPrice: bumpUpdate.bumpExcessPrice,
    fallback: bumpUpdate.price,
  }) * 3, 300);
  assert.equal(mixedBumpUnitPrice({
    quantity: 8,
    offerQty: bumpUpdate.bumpOfferQty,
    offerPrice: bumpUpdate.bumpOfferPrice,
    excessPrice: bumpUpdate.bumpExcessPrice,
    fallback: bumpUpdate.price,
  }) * 8, 4 * 10 + 4 * 100);
});
