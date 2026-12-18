import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { catalogPdfLines, catalogPdfPalette, type CatalogSourceProduct } from "./store-catalog";
import { buildStoreCatalogPdf } from "./store-catalog-pdf";

test("o PDF sai em A4 com foto, preço e link, sem anabolizante", async () => {
  const photo = await sharp({
    create: { width: 12, height: 12, channels: 3, background: { r: 20, g: 120, b: 60 } },
  }).jpeg().toBuffer();
  const rows: CatalogSourceProduct[] = [
    {
      id: "nabota",
      name: "Nabota 100UI",
      category: "Botox",
      brand: "Nabota",
      price: 39,
      image: "https://cdn.example/nabota.jpg",
      isActive: true,
      isSoldOut: true,
    },
    {
      id: "dura",
      name: "Durateston Plus 250mg",
      category: "Medicamento",
      brand: "Landerlan",
      price: 80,
      isActive: true,
    },
    {
      id: "anavar",
      name: "Anavar 10mg",
      category: "Medicamento",
      brand: "Lab",
      price: 70,
      isActive: true,
    },
    {
      id: "te",
      name: "T.E. 250mg",
      category: "Peptídeo",
      brand: "Lab",
      price: 60,
      isActive: true,
    },
    ...Array.from({ length: 28 }, (_, index) => ({
      id: `pep-${index}`,
      name: `Peptideo ${index} — 15mg`,
      category: index % 2 === 0 ? "Peptideo" : "Tirzepatida",
      brand: index % 3 === 0 ? "" : "Biogenesis",
      price: 100 + index,
      isActive: true,
    })),
  ];
  const lines = catalogPdfLines(rows, "all", "faixas", new Date("2026-12-18T15:40:00.000Z"));
  assert.equal(lines.some((line) => /durateston|anavar|t\.e\./i.test(line.name)), false);
  const images = new Map<string, Buffer>([["nabota", photo]]);
  const built = await buildStoreCatalogPdf({
    lines,
    selectedAll: true,
    siteName: "Yury",
    generatedAt: new Date("2026-12-18T12:40:00.000Z"),
    priceModeLabel: "preço normal",
    palette: catalogPdfPalette("pharma_compact", "#16a34a"),
    logo: photo,
    images,
    compress: false,
  });
  assert.ok(built.pdf.subarray(0, 5).toString("utf8").startsWith("%PDF"));
  assert.ok(built.pages >= 2);
  const raw = built.pdf.toString("latin1");
  const text = [...raw.matchAll(/<([0-9A-Fa-f]+)>/g)]
    .map((match) => Buffer.from(match[1], "hex").toString("latin1"))
    .join("");
  assert.match(text, /Nabota 100UI/);
  assert.match(text, /39,00/);
  assert.equal(text.includes("Durateston"), false);
  assert.equal(text.includes("Anavar"), false);
  assert.equal(raw.includes("/produto/anavar"), false);
  assert.match(raw, /https:\/\/www\.compras-yu\.com\/produto\/nabota/);
  assert.equal(raw.includes("/produto/dura"), false);
  assert.match(text, /www\.compras-yu\.com/);
  assert.match(raw, /\/Subtype \/Image/);
});
