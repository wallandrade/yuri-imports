import assert from "node:assert/strict";
import test from "node:test";
import {
  catalogAnabolicReason,
  catalogBaseUnitPrice,
  catalogCategoryCards,
  catalogPdfLines,
  catalogProductUrl,
  catalogRevision,
  catalogTierLine,
  catalogUnitPrice,
  catalogHostname,
  catalogPinAddress,
  catalogImageUpdateAllowed,
  catalogRestoreImage,
  catalogSavedImageAllowed,
  takeCatalogRate,
  CATALOG_PDF_MAX,
  isPrivateCatalogIp,
  isPublicImageUrl,
  isStoreCatalogProduct,
  parseCatalogCategories,
  parseCatalogPriceMode,
  pdfSafeText,
  type CatalogSourceProduct,
} from "./store-catalog";

const now = new Date("2026-12-18T12:00:00.000Z");

function product(partial: Partial<CatalogSourceProduct> & Pick<CatalogSourceProduct, "id" | "name">): CatalogSourceProduct {
  return {
    category: "Peptídeo",
    brand: "INDUFAR",
    price: 100,
    isActive: true,
    isSoldOut: false,
    image: "https://pub-f5d30eebc4f5447c8dbace71b8e690f3.r2.dev/produtos/foto.jpg",
    ...partial,
  };
}

test("categoria Ergogenicos inteira fica de fora, e o esteroide em Medicamento também", () => {
  assert.match(catalogAnabolicReason({ name: "Whey qualquer", category: "Ergogenicos" }) ?? "", /categoria/i);
  assert.match(catalogAnabolicReason({ name: "Whey qualquer", category: "Ergogênicos" }) ?? "", /categoria/i);
  assert.equal(isStoreCatalogProduct(product({ id: "e1", name: "Clembuterol 0.04mg", category: "Ergogenicos" })), false);
  assert.match(catalogAnabolicReason({ name: "Durateston Plus 250 mg/mL – Landerlan Diamond", category: "Medicamento" }) ?? "", /durateston/i);
  assert.equal(isStoreCatalogProduct(product({ id: "m1", name: "Durateston Plus 250 mg/mL", category: "Medicamento" })), false);
  for (const name of ["Trembolona Acetato 100mg", "Oxandrolona 10mg", "Hemogenin 50mg", "Stanozolol 10mg"]) {
    assert.ok(catalogAnabolicReason({ name, category: "Medicamento" }), name);
  }
  assert.equal(catalogAnabolicReason({ name: "TG Tirzepatida 15mg 4 frascos", category: "Tirzepatida" }), null);
  assert.equal(catalogAnabolicReason({
    name: "SUPLEMENTO LANDERFIT GLP-1 SUPPORT 450GR",
    category: "Medicamento",
    brand: "Landerlan",
  }), null);
  assert.equal(catalogAnabolicReason({
    name: "GHK-CU 100MG",
    category: "Peptídeo",
    description: "O GHK-Cu nao e um hormonio nem um esteroide anabolizante.",
  }), null);
  assert.ok(catalogAnabolicReason({
    name: "Nao e vitamina. Anavar 10mg",
    category: "Medicamento",
  }));
  assert.equal(catalogAnabolicReason({
    name: "Peptideo X",
    category: "Peptídeo",
    description: "Nao e vitamina. Este produto e um esteroide anabolizante.",
  }), null);
  assert.ok(catalogAnabolicReason({
    name: "Peptideo X",
    category: "Peptídeo",
    description: "Nao e vitamina. O frasco e Anavar 10mg.",
  }));
  assert.ok(catalogAnabolicReason({ name: "Esteroide anabolizante", category: "Medicamento" }));
  assert.ok(catalogAnabolicReason({ name: "Mesterol 50mg", category: "Medicamento" }));
  assert.ok(catalogAnabolicReason({ name: "Primabol 100mg", category: "Peptídeo" }));
  assert.equal(catalogImageUpdateAllowed("http://10.0.0.1/antiga.jpg", "http://10.0.0.1/antiga.jpg"), true);
  assert.equal(catalogImageUpdateAllowed("http://10.0.0.1/antiga.jpg", "http://127.0.0.1/nova.jpg"), false);
  assert.equal(catalogImageUpdateAllowed("http://10.0.0.1/antiga.jpg", "https://cdn.example.com/nova.jpg"), true);
  assert.equal(catalogRestoreImage("https://cdn.example.com/atual.jpg", "https://cdn.example.com/atual.jpg"), "https://cdn.example.com/atual.jpg");
  assert.equal(catalogRestoreImage("https://cdn.example.com/atual.jpg", "http://127.0.0.1/nova.jpg"), "https://cdn.example.com/atual.jpg");
  assert.equal(catalogRestoreImage("https://cdn.example.com/atual.jpg", "data:image/jpeg;base64,aaa"), "data:image/jpeg;base64,aaa");
  assert.equal(catalogRestoreImage(null, "http://10.0.0.1/nova.jpg"), null);
  assert.equal(catalogRestoreImage(null, "https://cdn.example.com/nova.jpg"), "https://cdn.example.com/nova.jpg");
  assert.equal(isStoreCatalogProduct(product({ id: "off", name: "TG 15mg", isActive: false })), false);
  assert.equal(isStoreCatalogProduct(product({ id: "out", name: "TG 15mg", isSoldOut: true })), true);
});

test("nome comercial e abreviação fora de Ergogenicos ficam de fora do catálogo e do PDF", () => {
  const names = [
    "Anavar 10mg",
    "Deposteron 200mg",
    "Nebido 1000mg",
    "Testex 200mg",
    "Superdrol 10mg",
    "Testo",
    "Testo E 250mg",
    "Test P 100mg",
    "T.E. 250mg",
    "Blend hormonal 250mg",
    "Undecanoato de testosterona",
    "Ment 50mg",
  ];
  for (const category of ["Medicamento", "Peptídeo"]) {
    for (const name of names) {
      assert.ok(catalogAnabolicReason({ name, category, brand: "Lab", description: "frasco" }), `${category} ${name}`);
      const rows = [product({ id: "x", name, category, brand: "Lab", description: "frasco" })];
      assert.equal(catalogCategoryCards(rows).length, 0, `card ${name}`);
      assert.equal(catalogPdfLines(rows, "all", "normal", now).length, 0, `pdf ${name}`);
    }
  }
});

test("Oxitoland e a grafia antiga colada ficam de fora em Medicamento", () => {
  const oxitoland = [
    { name: "Oxitoland 50mg", brand: "Lab", description: "frasco" },
    { name: "Comprimido oral 50mg", brand: "Oxitoland", description: "frasco" },
    { name: "Comprimido oral 50mg", brand: "Lab", description: "Linha Oxitoland 50mg" },
    { name: "xxOxitolandyy", brand: "Lab", description: "frasco" },
  ];
  for (const row of oxitoland) {
    const item = product({ id: "x", category: "Medicamento", price: 10, ...row });
    assert.ok(catalogAnabolicReason(item), `${row.name} ${row.brand} ${row.description}`);
    assert.equal(catalogCategoryCards([item]).length, 0);
    assert.equal(catalogPdfLines([item], "all", "normal", now).length, 0);
  }
  const glued = [
    "xxlanderlan",
    "Stanozoland",
    "Cipionatoxx",
    "xxEnantato",
    "Propionatox",
    "Decanoatoxx",
    "Clostebolx",
    "Turinabolx",
    "Halotestx",
    "Mesterolonyy",
    "Trestolonx",
    "Provironx",
    "Androlicx",
    "Primogenx",
    "Primabolx",
    "Masterogenx",
    "Masterbolicx",
    "Trembolenex",
    "Parabolanx",
    "Decalandx",
    "Testobolx",
    "Testolandx",
    "Enanbolicx",
    "Oxanbolicx",
    "Susobolicx",
    "Nanbolicx",
    "Clembuterx",
    "Clenbuterx",
    "Drostonolx",
  ];
  for (const name of glued) {
    assert.ok(catalogAnabolicReason({ name, category: "Medicamento" }), name);
  }
  assert.equal(catalogAnabolicReason({ name: "SUPLEMENTO LANDERFIT GLP-1", category: "Medicamento", brand: "Landerlan" }), null);
  assert.equal(catalogAnabolicReason({ name: "HCG 5000", category: "Medicamento" }), null);
  assert.equal(catalogAnabolicReason({ name: "Somatropina 10 UI", category: "Medicamento" }), null);
  assert.equal(catalogAnabolicReason({ name: "Anastrozol 1mg", category: "Medicamento" }), null);
  assert.equal(catalogAnabolicReason({ name: "Tamoxifeno 20mg", category: "Medicamento" }), null);
});

test("nome de esteroide fora da categoria Ergogenicos continua de fora", () => {
  assert.ok(catalogAnabolicReason({ name: "Clembuterol clorhidrato 0.04mg", category: "Medicamento" }));
  assert.ok(catalogAnabolicReason({ name: "Trestolona Acetato 50mg", category: "Medicamento" }));
  assert.ok(catalogAnabolicReason({ name: "Landerlan Oxitolan 50mg", category: "Medicamento" }));
  assert.ok(catalogAnabolicReason({ name: "Landerlan HCG Gold", category: "Ergogenicos" }));
});

test("preço normal usa promoção ativa e a faixa só na quantidade dela", () => {
  const promo = product({
    id: "p",
    name: "Lipoless",
    price: 100,
    promoPrice: 80,
    promoEndsAt: "2026-12-31T00:00:00.000Z",
  });
  assert.equal(catalogUnitPrice(promo, 1, now), 80);
  const expired = product({
    id: "e",
    name: "Lipoless",
    price: 100,
    promoPrice: 80,
    promoEndsAt: "2026-12-01T00:00:00.000Z",
  });
  assert.equal(catalogBaseUnitPrice(expired, now), 100);
  const stockOut = product({
    id: "s",
    name: "Lipoless",
    price: 100,
    promoPrice: 70,
    promoUntilStock: true,
    promoStockLeft: 0,
  });
  assert.equal(catalogUnitPrice(stockOut, 1, now), 100);
  const pageClosed = product({
    id: "pg",
    name: "Lipoless",
    price: 100,
    promoPrice: 70,
    showPageStock: true,
    pageStockAvailable: 0,
  });
  assert.equal(catalogUnitPrice(pageClosed, 1, now), 100);
  const tiers = product({
    id: "t",
    name: "Nabota",
    price: 120,
    promoPrice: 90,
    promoEndsAt: "2026-12-31T00:00:00.000Z",
    bulkDiscountEnabled: true,
    bulkDiscountTiers: [
      { minQty: 1, maxQty: 1, unitPrice: 65, label: "1cx" },
      { minQty: 2, maxQty: 2, unitPrice: 60, label: "2cx" },
      { minQty: 3, maxQty: 3, unitPrice: 55, label: "3cx" },
      { minQty: 4, maxQty: null, unitPrice: 50, label: "4cx+" },
    ],
  });
  assert.equal(catalogUnitPrice(tiers, 1, now), 65);
  assert.equal(catalogUnitPrice(tiers, 4, now), 50);
  assert.equal(catalogTierLine(tiers, now), "1cx 65,00 · 2cx 60,00 · 3cx 55,00 · 4cx+ 50,00");
  assert.equal(catalogTierLine(promo, now), null);
});

test("o PDF leva esgotado, esconde anabolizante e o link aponta para a loja", () => {
  const rows = [
    product({ id: "nabota", name: "Nabota 100UI", category: "Botox", brand: "Nabota", isSoldOut: true, price: 39 }),
    product({ id: "dura", name: "Durateston Plus 250 mg", category: "Medicamento", price: 50 }),
    product({ id: "ergo", name: "Oxandrolona 10mg", category: "Ergogenicos", price: 40 }),
    product({ id: "fit", name: "SUPLEMENTO LANDERFIT GLP-1 SUPPORT 450GR", category: "Medicamento", brand: "Landerlan", price: 90 }),
  ];
  const lines = catalogPdfLines(rows, "all", "normal", now);
  assert.deepEqual(lines.map((line) => line.id), ["nabota", "fit"]);
  assert.equal(lines[0]?.url, catalogProductUrl("nabota"));
  assert.match(lines[0]?.url ?? "", /^https:\/\/www\.compras-yu\.com\/produto\/nabota$/);
  assert.equal(lines[0]?.priceLabel, "39,00");
  const faixas = catalogPdfLines([
    product({
      id: "box",
      name: "Nabota caixa",
      bulkDiscountEnabled: true,
      bulkDiscountTiers: [{ minQty: 4, maxQty: null, unitPrice: 30, label: "4cx+" }],
      price: 39,
    }),
  ], "all", "faixas", now);
  assert.match(faixas[0]?.tierLine ?? "", /4cx\+ 30,00/);
  assert.equal(faixas[0]?.priceLabel, "39,00");
  const onlyBotox = catalogPdfLines(rows, ["botox"], "normal", now);
  assert.deepEqual(onlyBotox.map((line) => line.id), ["nabota"]);
  const cards = catalogCategoryCards(rows);
  assert.equal(cards.find((card) => card.name === "Ergogenicos"), undefined);
  assert.equal(cards.find((card) => card.name === "Botox")?.count, 1);
});

test("escolha de faixa e de categoria", () => {
  assert.equal(parseCatalogPriceMode(undefined), "normal");
  assert.equal(parseCatalogPriceMode("faixas"), "faixas");
  assert.equal(parseCatalogPriceMode("atacado"), null);
  assert.equal(parseCatalogCategories(""), "all");
  assert.equal(parseCatalogCategories("completo"), "all");
  assert.deepEqual(parseCatalogCategories("Botox, Peptídeo"), ["Botox", "Peptídeo"]);
});

test("foto interna não entra no PDF", () => {
  assert.equal(isPublicImageUrl("https://pub-f5d30eebc4f5447c8dbace71b8e690f3.r2.dev/a.jpg"), true);
  assert.equal(isPublicImageUrl("https://fc.example.com/a.jpg"), true);
  assert.equal(isPublicImageUrl("http://127.0.0.1/admin"), false);
  assert.equal(isPublicImageUrl("http://localhost./admin"), false);
  assert.equal(isPublicImageUrl("http://169.254.169.254/latest"), false);
  assert.equal(isPublicImageUrl("http://10.0.0.5/foto.jpg"), false);
  assert.equal(isPublicImageUrl("http://[::1]/admin"), false);
  assert.equal(isPublicImageUrl("http://[::ffff:127.0.0.1]/admin"), false);
  assert.equal(isPublicImageUrl("http://[::ffff:169.254.169.254]/latest"), false);
  assert.equal(isPublicImageUrl("http://[fc00::1]/foto"), false);
  assert.equal(catalogHostname("[2001:db8::1]"), "2001:db8::1");
  assert.equal(isPrivateCatalogIp("::ffff:7f00:1"), true);
  assert.equal(isPrivateCatalogIp("::ffff:a9fe:a9fe"), true);
  assert.equal(isPrivateCatalogIp("8.8.8.8"), false);
  assert.equal(isPrivateCatalogIp("::7f00:1"), true);
  assert.equal(isPrivateCatalogIp("64:ff9b::7f00:1"), true);
  assert.equal(isPrivateCatalogIp("64:ff9b::127.0.0.1"), true);
  assert.equal(isPrivateCatalogIp("2002:7f00:1::"), true);
  assert.equal(isPrivateCatalogIp("fec0::1"), true);
  assert.equal(isPrivateCatalogIp("64:ff9b::808:808"), false);
  assert.equal(isPrivateCatalogIp("64:ff9b:1::a9fe:a9fe"), true);
  assert.equal(isPrivateCatalogIp("64:ff9b:1::8.8.8.8"), true);
  assert.equal(isPublicImageUrl("http://[64:ff9b:1::a9fe:a9fe]/a.jpg"), false);
  assert.equal(isPublicImageUrl("http://[::7f00:1]/a"), false);
  assert.equal(isPublicImageUrl("https://cdn.example.com/a.jpg"), true);
  assert.equal(isPublicImageUrl("https://cdn.example.com:443/a.jpg"), true);
  assert.equal(isPublicImageUrl("http://cdn.example.com:80/a.jpg"), true);
  assert.equal(isPublicImageUrl("https://cdn.example.com:8443/a.jpg"), false);
  assert.equal(isPublicImageUrl("http://cdn.example.com:8080/a.jpg"), false);
  assert.equal(catalogSavedImageAllowed(""), true);
  assert.equal(catalogSavedImageAllowed("data:image/jpeg;base64,aaa"), true);
  assert.equal(catalogSavedImageAllowed("https://pub-f5d30eebc4f5447c8dbace71b8e690f3.r2.dev/a.jpg"), true);
  assert.equal(catalogSavedImageAllowed("http://127.0.0.1/a.jpg"), false);
  assert.equal(catalogSavedImageAllowed("https://cdn.example.com:8443/a.jpg"), false);
  const buckets = new Map();
  for (let i = 0; i < CATALOG_PDF_MAX; i += 1) assert.equal(takeCatalogRate(buckets, "pdf|1", 1_000, CATALOG_PDF_MAX, 60_000).ok, true);
  const blocked = takeCatalogRate(buckets, "pdf|1", 1_000, CATALOG_PDF_MAX, 60_000);
  assert.equal(blocked.ok, false);
  assert.deepEqual(catalogPinAddress([{ address: "8.8.8.8", family: 4 }, { address: "1.1.1.1", family: 4 }]), { address: "8.8.8.8", family: 4 });
  assert.equal(catalogPinAddress([{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]), null);
  assert.equal(catalogPinAddress([]), null);
  assert.equal(pdfSafeText("Tirzepatida — 15mg"), "Tirzepatida - 15mg");
});

test("revisão muda quando o preço muda", () => {
  const base = [product({ id: "a", name: "TG", price: 10, updatedAt: "2026-12-18T00:00:00.000Z" })];
  const next = [product({ id: "a", name: "TG", price: 12, updatedAt: "2026-12-18T00:00:00.000Z" })];
  assert.notEqual(catalogRevision(base), catalogRevision(next));
  const hidden = [product({ id: "z", name: "Durateston", category: "Medicamento", price: 1 })];
  assert.equal(catalogRevision(hidden), catalogRevision([]));
});
