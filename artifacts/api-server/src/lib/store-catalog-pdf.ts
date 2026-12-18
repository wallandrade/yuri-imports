import PDFDocument from "pdfkit";
import {
  catalogPdfTitle,
  groupCatalogLines,
  pdfSafeText,
  type CatalogPdfLine,
} from "./store-catalog";

export type CatalogPdfPalette = {
  bar: string;
  accent: string;
  ink: string;
  muted: string;
  line: string;
  zebra: string;
  soft: string;
};

const LEFT = 28;
const RIGHT = 28;
const FOOTER = 34;

export async function buildStoreCatalogPdf(input: {
  lines: CatalogPdfLine[];
  selectedAll: boolean;
  siteName: string;
  generatedAt: Date;
  priceModeLabel: string;
  palette: CatalogPdfPalette;
  logo?: Buffer | null;
  images?: Map<string, Buffer>;
  compress?: boolean;
}): Promise<{ pdf: Buffer; pages: number }> {
  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 28, bottom: FOOTER, left: LEFT, right: RIGHT },
    bufferPages: true,
    autoFirstPage: false,
    compress: input.compress !== false,
    info: {
      Title: pdfSafeText(catalogPdfTitle(input.lines, input.selectedAll ? "all" : input.lines.map((line) => line.category))),
      Author: pdfSafeText(input.siteName || "Yury"),
    },
  });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const title = catalogPdfTitle(input.lines, input.selectedAll ? "all" : input.lines.map((line) => line.category));
  const when = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(input.generatedAt);
  const subtitle = pdfSafeText(
    `${input.lines.length} produtos · ${input.priceModeLabel} · Atualizado em ${when} · preços em R$`,
  );
  const groups = groupCatalogLines(input.lines);
  const width = () => doc.page.width - LEFT - RIGHT;

  const drawColumnBar = (y: number) => {
    doc.fillColor(input.palette.bar).rect(LEFT, y, width(), 16).fill();
    doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(8);
    doc.text("PRODUTO", LEFT + 8, y + 4, { width: width() - 90, lineBreak: false });
    doc.text("PREÇO", LEFT + width() - 78, y + 4, { width: 70, align: "right", lineBreak: false });
    return y + 16;
  };

  const drawFirstHeader = () => {
    doc.addPage();
    let y = 26;
    const name = pdfSafeText(input.siteName || "Yury");
    if (input.logo) {
      try {
        doc.image(input.logo, LEFT, y, { fit: [92, 28] });
      } catch {
        doc.fillColor(input.palette.ink).font("Helvetica-Bold").fontSize(14).text(name, LEFT, y + 6, { width: 120, lineBreak: false });
      }
    } else {
      doc.fillColor(input.palette.ink).font("Helvetica-Bold").fontSize(16).text(name, LEFT, y + 4, { width: 140, lineBreak: false });
    }
    doc.fillColor(input.palette.ink).font("Helvetica-Bold").fontSize(16);
    doc.text(pdfSafeText(title), LEFT + 150, y, { width: width() - 150, align: "right", lineBreak: false, ellipsis: true });
    doc.fillColor(input.palette.muted).font("Helvetica").fontSize(8);
    doc.text(subtitle, LEFT + 150, y + 20, { width: width() - 150, align: "right", lineBreak: false, ellipsis: true });
    return drawColumnBar(y + 40);
  };

  const drawNextHeader = () => {
    doc.addPage();
    doc.fillColor(input.palette.ink).font("Helvetica-Bold").fontSize(9);
    doc.text(pdfSafeText(`${input.siteName || "Yury"} · ${title}`), LEFT, 24, { width: width(), lineBreak: false, ellipsis: true });
    return drawColumnBar(38);
  };

  let y = input.lines.length === 0 ? drawFirstHeader() : drawFirstHeader();
  const room = () => doc.page.height - FOOTER;

  const breakPage = (need: number) => {
    if (y + need <= room()) return;
    y = drawNextHeader();
  };

  if (groups.length === 0) {
    doc.fillColor(input.palette.muted).font("Helvetica").fontSize(11);
    doc.text("Nenhum produto nesta escolha.", LEFT, y + 24, { width: width() });
  }

  groups.forEach((group, groupIndex) => {
    breakPage(36);
    if (groupIndex > 0) y += 8;
    doc.fillColor(input.palette.accent).rect(LEFT, y, width(), 18).fill();
    doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(8);
    doc.text(pdfSafeText(group.category).toUpperCase(), LEFT + 8, y + 5, { width: width() - 16, lineBreak: false, ellipsis: true });
    y += 18;

    for (const brand of group.brands) {
      breakPage(28);
      y += 7;
      doc.fillColor(input.palette.accent).font("Helvetica-Bold").fontSize(7.5);
      doc.text(pdfSafeText(brand.brand).toUpperCase(), LEFT, y, { width: width(), lineBreak: false, ellipsis: true });
      y += 12;

      brand.products.forEach((product, index) => {
        const rowH = product.tierLine ? 42 : 32;
        breakPage(rowH + 2);
        if (index % 2 === 0) {
          doc.fillColor(input.palette.zebra).rect(LEFT, y, width(), rowH).fill();
        }
        const image = input.images?.get(product.id);
        if (image) {
          try {
            doc.image(image, LEFT + 4, y + 4, { fit: [24, 24] });
          } catch {
            // Foto ilegível não impede o restante da linha.
          }
        } else {
          doc.fillColor("#e7e5e4").rect(LEFT + 4, y + 4, 24, 24).fill();
        }
        const textX = LEFT + 34;
        const textW = width() - 34 - 78;
        doc.fillColor("#1c1917").font("Helvetica-Bold").fontSize(8);
        doc.text(pdfSafeText(product.name), textX, y + 4, { width: textW, height: 11, ellipsis: true, lineBreak: false });
        doc.fillColor(input.palette.muted).font("Helvetica").fontSize(7);
        doc.text(pdfSafeText(`${product.brand} · SKU ${product.id}`), textX, y + 16, { width: textW, height: 10, ellipsis: true, lineBreak: false });
        if (product.tierLine) {
          doc.fillColor(input.palette.ink).font("Helvetica").fontSize(6.5);
          doc.text(pdfSafeText(product.tierLine), textX, y + 28, { width: width() - 40, height: 10, ellipsis: true, lineBreak: false });
        }
        doc.fillColor(input.palette.ink).font("Helvetica-Bold").fontSize(9);
        doc.text(pdfSafeText(product.priceLabel), LEFT + width() - 74, y + 8, { width: 66, align: "right", lineBreak: false });
        doc.link(LEFT, y, width(), rowH, product.url);
        doc.fillColor(input.palette.line).rect(LEFT, y + rowH - 0.4, width(), 0.4).fill();
        y += rowH;
      });
    }
  });

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i += 1) {
    doc.switchToPage(range.start + i);
    const footerY = doc.page.height - 22;
    const previousBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.fillColor(input.palette.muted).font("Helvetica").fontSize(7.5);
    doc.text(
      "www.compras-yu.com  ·  Toque no produto para comprar  ·  Preços sujeitos a alteração",
      LEFT,
      footerY,
      { width: doc.page.width - LEFT - RIGHT - 48, height: 10, lineBreak: false, ellipsis: true },
    );
    doc.text(`${i + 1} / ${range.count}`, doc.page.width - RIGHT - 42, footerY, { width: 42, height: 10, align: "right", lineBreak: false });
    doc.page.margins.bottom = previousBottom;
  }
  doc.end();
  const pdf = await done;
  return { pdf, pages: range.count };
}
