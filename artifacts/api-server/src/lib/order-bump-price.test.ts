import assert from "node:assert/strict";
import test from "node:test";

import {
  checkoutLineQuantity,
  checkoutLineSentPrice,
  priceChangeLineMarker,
  resolveCheckoutLineUnitPrice,
  type OrderBumpPriceConfig,
} from "./order-bump-price";

function bump(overrides: Partial<OrderBumpPriceConfig> = {}): OrderBumpPriceConfig {
  return {
    id: "bump-1",
    productId: "anchor",
    offerProductId: "offer",
    discountType: "percent",
    discountValue: 10,
    buyQuantity: null,
    getQuantity: null,
    tiers: [],
    isActive: true,
    ...overrides,
  };
}

function price(overrides: Partial<Parameters<typeof resolveCheckoutLineUnitPrice>[0]> = {}) {
  return resolveCheckoutLineUnitPrice({
    quantity: 1,
    sentUnitPrice: 90,
    claimedBump: true,
    lineProductId: "offer",
    bumpOfferId: "bump-1",
    bumpAnchorProductId: "anchor",
    bumpTierQty: null,
    anchorProductIds: new Set(["anchor"]),
    bumps: [bump()],
    listPrice: 100,
    catalogUnitPrice: 100,
    chargeListPrice: false,
    flash: null,
    ...overrides,
  });
}

test("bump válido cobra o preço do servidor, não o enviado", () => {
  const matched = price({ sentUnitPrice: 90 });
  assert.equal(matched.ok, true);
  if (!matched.ok) return;
  assert.equal(matched.isBump, true);
  assert.equal(matched.serverUnitPrice, 90);
  assert.equal(matched.priceChanged, false);

  const forged = price({ sentUnitPrice: 0.01 });
  assert.equal(forged.ok, true);
  if (!forged.ok) return;
  assert.equal(forged.isBump, true);
  assert.equal(forged.serverUnitPrice, 90);
  assert.notEqual(forged.serverUnitPrice, 0.01);
  assert.equal(forged.priceChanged, true);
});

test("faixa, fixo e leve/pague usam a conta da oferta", () => {
  const tiers = price({
    sentUnitPrice: 10,
    quantity: 3,
    bumpTierQty: 4,
    bumps: [bump({
      discountType: "quantity_tiers",
      discountValue: null,
      tiers: [{ qty: 4, price: 30 }],
    })],
  });
  assert.equal(tiers.ok && tiers.segments.length, 1);
  assert.equal(tiers.ok && tiers.serverUnitPrice, 10);
  assert.equal(tiers.ok && tiers.priceChanged, false);

  const fixed = price({
    sentUnitPrice: 85,
    bumps: [bump({ discountType: "fixed", discountValue: 15 })],
  });
  assert.equal(fixed.ok && fixed.serverUnitPrice, 85);

  const bundle = price({
    sentUnitPrice: 50,
    quantity: 2,
    bumps: [bump({ discountType: "buy_x_get_y", discountValue: null, buyQuantity: 1, getQuantity: 2 })],
  });
  assert.equal(bundle.ok && bundle.serverUnitPrice, 50);
});

test("bump forjado com 0,01 sem oferta cai no catálogo", () => {
  const decision = price({
    sentUnitPrice: 0.01,
    claimedBump: true,
    lineProductId: "caro",
    bumpOfferId: null,
    bumpAnchorProductId: null,
    bumps: [],
    listPrice: 80,
    catalogUnitPrice: 80,
  });
  assert.equal(decision.ok, true);
  if (!decision.ok) return;
  assert.equal(decision.isBump, false);
  assert.equal(decision.serverUnitPrice, 80);
  assert.equal(decision.priceChanged, true);
});

test("oferta inativa devolve o catálogo com a chave da linha e o retry passa", () => {
  const inactive = bump({ isActive: false });
  const first = price({ sentUnitPrice: 90, bumps: [inactive] });
  assert.equal(first.ok && first.isBump, false);
  assert.equal(first.ok && first.priceChanged, true);
  assert.equal(first.ok && first.serverUnitPrice, 100);
  assert.equal(first.ok && first.segments.length, 1);
  assert.deepEqual(priceChangeLineMarker(true, "bump_oferta"), { lineKey: "bump_oferta", bumpLine: true });

  const retry = price({
    sentUnitPrice: first.ok ? first.serverUnitPrice : 0,
    bumps: [inactive],
  });
  assert.equal(retry.ok && retry.priceChanged, false);
  assert.equal(retry.ok && retry.serverUnitPrice, 100);

  const overflow = price({ sentUnitPrice: 90, quantity: 6, bumps: [inactive] });
  assert.equal(overflow.ok && overflow.priceChanged, true);
  assert.equal(overflow.ok && overflow.segments.length, 1);
  assert.equal(overflow.ok && overflow.segments[0]?.quantity, 6);
  assert.equal(overflow.ok && overflow.segments[0]?.serverUnitPrice, 100);
  const overflowRetry = price({
    sentUnitPrice: 100,
    quantity: 6,
    bumps: [inactive],
  });
  assert.equal(overflowRetry.ok && overflowRetry.priceChanged, false);
});

test("produto com isBump sem bump configurado para o carrinho paga o catálogo", () => {
  const inactive = price({
    sentUnitPrice: 0.01,
    bumps: [bump({ isActive: false })],
  });
  assert.equal(inactive.ok && inactive.isBump, false);
  assert.equal(inactive.ok && inactive.serverUnitPrice, 100);

  const missingAnchor = price({
    sentUnitPrice: 0.01,
    anchorProductIds: new Set(["outro"]),
  });
  assert.equal(missingAnchor.ok && missingAnchor.isBump, false);
  assert.equal(missingAnchor.ok && missingAnchor.serverUnitPrice, 100);

  const wrongOffer = price({
    sentUnitPrice: 0.01,
    lineProductId: "outro-produto",
    bumps: [bump({ offerProductId: "offer" })],
  });
  assert.equal(wrongOffer.ok && wrongOffer.isBump, false);
  assert.equal(wrongOffer.ok && wrongOffer.serverUnitPrice, 100);
});

test("preço negativo, zero e quantidade quebrada são recusados", () => {
  assert.equal(checkoutLineSentPrice(-1), null);
  assert.equal(checkoutLineSentPrice(0), null);
  assert.equal(checkoutLineSentPrice(0.01), 0.01);
  assert.equal(checkoutLineQuantity(1.5), null);
  assert.equal(checkoutLineQuantity(0), null);
  assert.equal(checkoutLineQuantity(-2), null);
  assert.equal(checkoutLineQuantity(2), 2);

  const negative = price({ sentUnitPrice: -5 });
  assert.equal(negative.ok, false);
  if (negative.ok) return;
  assert.equal(negative.reason, "invalid_price");

  const fraction = price({ quantity: 1.5, sentUnitPrice: 90 });
  assert.equal(fraction.ok, false);
  if (fraction.ok) return;
  assert.equal(fraction.reason, "invalid_quantity");
});

test("desconto que zera o unitário não vira item grátis", () => {
  const decision = price({
    sentUnitPrice: 100,
    bumps: [bump({ discountType: "percent", discountValue: 100 })],
  });
  assert.equal(decision.ok, true);
  if (!decision.ok) return;
  assert.equal(decision.isBump, false);
  assert.equal(decision.serverUnitPrice, 100);
  assert.equal(decision.priceChanged, false);
});

test("checkout normal sem bump continua no preço de catálogo", () => {
  const same = price({
    claimedBump: false,
    lineProductId: "normal",
    bumpOfferId: null,
    bumpAnchorProductId: null,
    sentUnitPrice: 40,
    listPrice: 50,
    catalogUnitPrice: 40,
    bumps: [bump()],
  });
  assert.equal(same.ok, true);
  if (!same.ok) return;
  assert.equal(same.isBump, false);
  assert.equal(same.serverUnitPrice, 40);
  assert.equal(same.priceChanged, false);

  const diverged = price({
    claimedBump: false,
    lineProductId: "normal",
    bumpOfferId: null,
    bumpAnchorProductId: null,
    sentUnitPrice: 0.01,
    catalogUnitPrice: 40,
    bumps: [],
  });
  assert.equal(diverged.ok && diverged.serverUnitPrice, 40);
  assert.equal(diverged.ok && diverged.priceChanged, true);
  assert.equal(diverged.ok && diverged.isBump, false);
});

test("cartão com bump válido cobra a tabela, não o desconto nem 0,01", () => {
  const card = price({ sentUnitPrice: 100, chargeListPrice: true });
  assert.equal(card.ok && card.isBump, true);
  assert.equal(card.ok && card.serverUnitPrice, 100);
  assert.equal(card.ok && card.priceChanged, false);

  const tampered = price({ sentUnitPrice: 0.01, chargeListPrice: true });
  assert.equal(tampered.ok && tampered.serverUnitPrice, 100);
  assert.equal(tampered.ok && tampered.priceChanged, true);
});

test("isBump forjado não toma o preço da oferta relâmpago do cliente", () => {
  const decision = price({
    sentUnitPrice: 0.01,
    claimedBump: true,
    lineProductId: "offer",
    bumpOfferId: null,
    bumps: [],
    catalogUnitPrice: 80,
    flash: {
      planProductId: "offer",
      unitPrice: 15,
      lineMarkedFlash: true,
      anyLineMarkedFlash: false,
    },
  });
  assert.equal(decision.ok, true);
  if (!decision.ok) return;
  assert.equal(decision.isBump, false);
  assert.equal(decision.isFlashLine, true);
  assert.equal(decision.serverUnitPrice, 15);
  assert.equal(decision.priceChanged, true);
});

test("quantidade 500, faixa errada e linha duplicada não multiplicam o desconto", () => {
  const many = price({ quantity: 500, sentUnitPrice: 90 });
  assert.equal(many.ok, true);
  if (!many.ok) return;
  assert.deepEqual(many.segments.map((segment) => ({
    quantity: segment.quantity,
    serverUnitPrice: segment.serverUnitPrice,
    isBump: segment.isBump,
  })), [
    { quantity: 1, serverUnitPrice: 90, isBump: true },
    { quantity: 499, serverUnitPrice: 100, isBump: false },
  ]);
  assert.equal(many.priceChanged, true);

  const wrongTier = price({
    quantity: 100,
    sentUnitPrice: 10,
    bumpTierQty: 99,
    bumps: [bump({
      discountType: "quantity_tiers",
      discountValue: null,
      tiers: [{ qty: 5, price: 40 }],
    })],
  });
  assert.equal(wrongTier.ok, true);
  if (!wrongTier.ok) return;
  assert.equal(wrongTier.isBump, false);
  assert.equal(wrongTier.segments.length, 1);
  assert.equal(wrongTier.serverUnitPrice, 100);
  assert.equal(wrongTier.segments[0]?.quantity, 100);
  assert.equal(wrongTier.priceChanged, true);

  const tierOverflow = price({
    quantity: 100,
    sentUnitPrice: 10,
    bumpTierQty: 5,
    bumps: [bump({
      discountType: "quantity_tiers",
      discountValue: null,
      tiers: [{ qty: 5, price: 40 }],
    })],
  });
  assert.equal(tierOverflow.ok, true);
  if (!tierOverflow.ok) return;
  assert.deepEqual(tierOverflow.segments.map((segment) => ({
    quantity: segment.quantity,
    serverUnitPrice: segment.serverUnitPrice,
    isBump: segment.isBump,
  })), [
    { quantity: 4, serverUnitPrice: 10, isBump: true },
    { quantity: 96, serverUnitPrice: 100, isBump: false },
  ]);
  assert.equal(tierOverflow.priceChanged, true);

  const used = new Set<string>();
  const first = price({ quantity: 1, sentUnitPrice: 90, usedBumpIds: used });
  const second = price({ quantity: 1, sentUnitPrice: 90, usedBumpIds: used });
  assert.equal(first.ok && first.isBump, true);
  assert.equal(first.ok && first.serverUnitPrice, 90);
  assert.equal(second.ok && second.isBump, false);
  assert.equal(second.ok && second.serverUnitPrice, 100);
  assert.equal(second.ok && second.priceChanged, true);
});

test("faixa e leve/pague abaixo do pacote pagam o catálogo", () => {
  const tierOffer = bump({
    discountType: "quantity_tiers",
    discountValue: null,
    tiers: [{ qty: 5, price: 40 }],
  });
  const one = price({
    quantity: 1,
    sentUnitPrice: 10,
    bumpTierQty: 5,
    bumps: [tierOffer],
  });
  assert.equal(one.ok && one.isBump, false);
  assert.equal(one.ok && one.serverUnitPrice, 100);
  assert.equal(one.ok && one.segments.length, 1);
  assert.equal(one.ok && one.priceChanged, true);

  const three = price({
    quantity: 3,
    sentUnitPrice: 10,
    bumpTierQty: 5,
    bumps: [tierOffer],
  });
  assert.equal(three.ok && three.isBump, false);
  assert.equal(three.ok && three.serverUnitPrice, 100);
  assert.equal(three.ok && three.segments[0]?.quantity, 3);
  assert.equal(three.ok && three.priceChanged, true);

  const exact = price({
    quantity: 4,
    sentUnitPrice: 10,
    bumpTierQty: 5,
    bumps: [tierOffer],
  });
  assert.equal(exact.ok && exact.isBump, true);
  assert.equal(exact.ok && exact.segments.length, 1);
  assert.equal(exact.ok && exact.serverUnitPrice, 10);
  assert.equal(exact.ok && exact.priceChanged, false);

  const shortBundle = price({
    quantity: 1,
    sentUnitPrice: 50,
    bumps: [bump({
      discountType: "buy_x_get_y",
      discountValue: null,
      buyQuantity: 1,
      getQuantity: 2,
    })],
  });
  assert.equal(shortBundle.ok && shortBundle.isBump, false);
  assert.equal(shortBundle.ok && shortBundle.serverUnitPrice, 100);
  assert.equal(shortBundle.ok && shortBundle.priceChanged, true);
});

test("quantidade abaixo da faixa pedida cai na maior faixa que cabe", () => {
  const decision = price({
    quantity: 3,
    sentUnitPrice: 10,
    bumpTierQty: 5,
    bumps: [bump({
      discountType: "quantity_tiers",
      discountValue: null,
      tiers: [
        { qty: 3, price: 60 },
        { qty: 5, price: 40 },
      ],
    })],
  });
  assert.equal(decision.ok, true);
  if (!decision.ok) return;
  assert.deepEqual(decision.segments.map((segment) => ({
    quantity: segment.quantity,
    serverUnitPrice: segment.serverUnitPrice,
    isBump: segment.isBump,
  })), [
    { quantity: 2, serverUnitPrice: 30, isBump: true },
    { quantity: 1, serverUnitPrice: 100, isBump: false },
  ]);
  assert.equal(decision.priceChanged, true);
});

test("leve/pague não estende o preço médio além do pacote", () => {
  const offer = bump({
    discountType: "buy_x_get_y",
    discountValue: null,
    buyQuantity: 1,
    getQuantity: 2,
  });
  const exact = price({
    quantity: 2,
    sentUnitPrice: 50,
    bumps: [offer],
  });
  assert.equal(exact.ok && exact.segments.length, 1);
  assert.equal(exact.ok && exact.serverUnitPrice, 50);

  const overflow = price({
    quantity: 500,
    sentUnitPrice: 50,
    bumps: [offer],
  });
  assert.equal(overflow.ok, true);
  if (!overflow.ok) return;
  assert.deepEqual(overflow.segments.map((segment) => ({
    quantity: segment.quantity,
    serverUnitPrice: segment.serverUnitPrice,
  })), [
    { quantity: 2, serverUnitPrice: 50 },
    { quantity: 498, serverUnitPrice: 100 },
  ]);
  assert.equal(overflow.priceChanged, true);
  assert.equal(exact.ok && exact.priceChanged, false);
});

test("pacote reduzido e volta ao pacote não divergem do servidor", () => {
  const offer = bump({
    discountType: "quantity_tiers",
    discountValue: null,
    tiers: [{ qty: 5, price: 40 }],
  });
  const short = price({ quantity: 3, sentUnitPrice: 100, bumpTierQty: 5, bumps: [offer] });
  assert.equal(short.ok && short.priceChanged, false);
  assert.equal(short.ok && short.serverUnitPrice, 100);
  assert.equal(short.ok && short.segments[0]?.quantity, 3);

  const exact = price({ quantity: 4, sentUnitPrice: 10, bumpTierQty: 5, bumps: [offer] });
  assert.equal(exact.ok && exact.priceChanged, false);
  assert.equal(exact.ok && exact.serverUnitPrice, 10);
  assert.equal(exact.ok && exact.segments.length, 1);
});

test("mesmo produto com variante: excedente confirma o total misto sem outra linha", () => {
  const offer = bump({
    discountType: "quantity_tiers",
    discountValue: null,
    tiers: [{ qty: 5, price: 40 }],
  });
  const first = price({
    quantity: 6,
    sentUnitPrice: 10,
    bumpTierQty: 5,
    bumps: [offer],
  });
  assert.equal(first.ok && first.priceChanged, true);
  if (!first.ok) return;
  const displayed = first.segments.reduce((sum, segment) => sum + segment.serverUnitPrice * segment.quantity, 0);
  assert.equal(displayed, 4 * 10 + 2 * 100);
  const blended = displayed / 6;
  const confirmed = price({
    quantity: 6,
    sentUnitPrice: blended,
    bumpTierQty: 5,
    bumps: [offer],
  });
  assert.equal(confirmed.ok && confirmed.priceChanged, false);
  assert.equal(confirmed.ok && confirmed.isBump, true);
  if (!confirmed.ok) return;
  const saved = confirmed.segments.reduce((sum, segment) => sum + segment.serverUnitPrice * segment.quantity, 0);
  assert.ok(Math.abs(saved - displayed) < 0.02);
});

test("segunda tentativa acima do pacote grava o total que o carrinho passou a mostrar", () => {
  const first = price({ quantity: 500, sentUnitPrice: 90 });
  assert.equal(first.ok && first.priceChanged, true);
  if (!first.ok) return;
  const offer = first.segments[0];
  const extra = first.segments[1];
  if (!offer || !extra) return;
  const displayed = offer.serverUnitPrice * offer.quantity + extra.serverUnitPrice * extra.quantity;

  const used = new Set<string>();
  const confirmedOffer = price({
    quantity: offer.quantity,
    sentUnitPrice: offer.serverUnitPrice,
    usedBumpIds: used,
  });
  const confirmedExtra = price({
    quantity: extra.quantity,
    sentUnitPrice: extra.serverUnitPrice,
    claimedBump: false,
    lineProductId: "offer",
    bumpOfferId: null,
    bumpAnchorProductId: null,
    usedBumpIds: used,
  });
  assert.equal(confirmedOffer.ok && confirmedOffer.priceChanged, false);
  assert.equal(confirmedExtra.ok && confirmedExtra.priceChanged, false);
  if (!confirmedOffer.ok || !confirmedExtra.ok) return;
  const saved = [...confirmedOffer.segments, ...confirmedExtra.segments]
    .reduce((sum, segment) => sum + segment.serverUnitPrice * segment.quantity, 0);
  assert.equal(saved, displayed);
  assert.equal(saved, 90 + 499 * 100);
});

test("duas ofertas com preços diferentes não deixam o cliente escolher a mais barata", () => {
  const decision = price({
    sentUnitPrice: 50,
    bumpOfferId: null,
    bumps: [
      bump({ id: "a", discountValue: 10 }),
      bump({ id: "b", discountValue: 50 }),
    ],
  });
  assert.equal(decision.ok && decision.isBump, false);
  assert.equal(decision.ok && decision.serverUnitPrice, 100);
  assert.equal(decision.ok && decision.priceChanged, true);

  const chosen = price({
    sentUnitPrice: 50,
    bumpOfferId: "b",
    bumps: [
      bump({ id: "a", discountValue: 10 }),
      bump({ id: "b", discountValue: 50 }),
    ],
  });
  assert.equal(chosen.ok && chosen.isBump, true);
  assert.equal(chosen.ok && chosen.serverUnitPrice, 50);
  assert.equal(chosen.ok && chosen.priceChanged, false);
});
