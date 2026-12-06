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
  }) * 4, 40);
  assert.equal(mixedBumpUnitPrice({
    quantity: 3,
    offerQty: bumpUpdate.bumpOfferQty,
    offerPrice: bumpUpdate.bumpOfferPrice,
    excessPrice: bumpUpdate.bumpExcessPrice,
  }) * 3, 300);
  assert.equal(mixedBumpUnitPrice({
    quantity: 8,
    offerQty: bumpUpdate.bumpOfferQty,
    offerPrice: bumpUpdate.bumpOfferPrice,
    excessPrice: bumpUpdate.bumpExcessPrice,
  }) * 8, 4 * 10 + 4 * 100);
});

test("pacote exato reduzido e excedente de volta ao pacote batem com a tabela e a oferta", () => {
  const parts = { offerQty: 4, offerPrice: 10, excessPrice: 100 };
  assert.equal(mixedBumpUnitPrice({ quantity: 4, ...parts }) * 4, 40);
  assert.equal(mixedBumpUnitPrice({ quantity: 3, ...parts }) * 3, 300);
  assert.equal(mixedBumpUnitPrice({ quantity: 6, ...parts }) * 6, 4 * 10 + 2 * 100);
  assert.equal(mixedBumpUnitPrice({ quantity: 4, ...parts }) * 4, 40);
  assert.equal(mixedBumpUnitPrice({ quantity: 2, offerQty: 4, offerPrice: 10 }), null);
});

test("confirmação abaixo do pacote grava a tabela e preserva a oferta", () => {
  const bump: BumpCartLine = {
    id: "bump_oferta",
    lineKey: "bump_oferta",
    isBump: true,
    bumpProductId: "prod",
    price: 10,
    regularPrice: 100,
    quantity: 3,
    bumpOfferQty: 4,
    bumpOfferPrice: 10,
    bumpExcessPrice: 100,
    selectedVariants: variants,
  };
  const pending: BumpPriceRow[] = [
    { id: "prod", sentPrice: 10, currentPrice: 100, quantity: 3, lineKey: "bump_oferta", bumpLine: true },
  ];
  const updated = takeBumpPriceRows(bump, pending);
  assert.ok(updated);
  assert.equal(updated.quantity, 3);
  assert.equal(updated.price * updated.quantity, 300);
  assert.equal(updated.bumpOfferQty, 4);
  assert.equal(updated.bumpOfferPrice, 10);
  assert.equal(updated.bumpExcessPrice, 100);
  assert.equal(mixedBumpUnitPrice({
    quantity: 4,
    offerQty: updated.bumpOfferQty,
    offerPrice: updated.bumpOfferPrice,
    excessPrice: updated.bumpExcessPrice,
  }) * 4, 40);
});

test("oferta inativa reescreve a linha inteira e o retry manda o catálogo", () => {
  const bump: BumpCartLine = {
    id: "bump_oferta",
    lineKey: "bump_oferta",
    isBump: true,
    bumpProductId: "prod",
    price: 90,
    regularPrice: 100,
    quantity: 6,
    bumpOfferQty: 1,
    bumpOfferPrice: 90,
    bumpExcessPrice: 100,
    selectedVariants: variants,
  };
  const pending: BumpPriceRow[] = [
    { id: "prod", sentPrice: 90, currentPrice: 100, quantity: 6, lineKey: "bump_oferta", bumpLine: true },
  ];
  const updated = takeBumpPriceRows(bump, pending);
  assert.ok(updated);
  assert.equal(updated.quantity, 6);
  assert.equal(updated.price, 100);
  assert.equal(updated.price * updated.quantity, 600);
  assert.equal(updated.bumpOfferPrice, 100);
  assert.equal(pending.length, 0);

  const exact: BumpCartLine = { ...bump, quantity: 1, bumpOfferQty: 1 };
  const exactRow: BumpPriceRow[] = [
    { id: "prod", sentPrice: 90, currentPrice: 100, quantity: 1, lineKey: "bump_oferta", bumpLine: true },
  ];
  const exactUpdate = takeBumpPriceRows(exact, exactRow);
  assert.ok(exactUpdate);
  assert.equal(exactUpdate.price, 100);
  assert.equal(exactUpdate.price * exactUpdate.quantity, 100);
});

test("sync do cartão não sobrescreve o preço PIX da oferta", () => {
  const bump: BumpCartLine = {
    id: "bump_oferta",
    lineKey: "bump_oferta",
    isBump: true,
    bumpProductId: "prod",
    price: 10,
    regularPrice: 100,
    quantity: 4,
    bumpOfferQty: 4,
    bumpOfferPrice: 10,
    bumpExcessPrice: 100,
    selectedVariants: variants,
  };
  const pending: BumpPriceRow[] = [
    { id: "prod", sentPrice: 100, currentPrice: 120, quantity: 4, lineKey: "bump_oferta", bumpLine: true },
  ];
  const updated = takeBumpPriceRows(bump, pending);
  assert.ok(updated);
  assert.equal(updated.bumpOfferPrice, 10);
  assert.equal(updated.price, 10);
  assert.equal(updated.bumpExcessPrice, 100);
  assert.equal(updated.regularPrice, 120);
  assert.deepEqual(updated.selectedVariants, variants);
  const edited = mixedBumpUnitPrice({
    quantity: 5,
    offerQty: updated.bumpOfferQty,
    offerPrice: updated.bumpOfferPrice,
    excessPrice: updated.bumpExcessPrice,
  });
  assert.equal(edited != null && edited * 5, 4 * 10 + 100);
});
