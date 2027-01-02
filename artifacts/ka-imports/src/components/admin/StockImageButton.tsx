import { useEffect, useState } from "react";
import { Download, ImageIcon, Loader2, Share2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  buildStockImageReport,
  layoutStockImagePages,
  stockImageExitLines,
  stockImageFileName,
  stockImageTodayYmd,
  STOCK_IMAGE_CARD_H,
  STOCK_IMAGE_COLS,
  STOCK_IMAGE_EXIT_BASE_H,
  STOCK_IMAGE_EXIT_LINE_H,
  STOCK_IMAGE_FOOTER_H,
  STOCK_IMAGE_GAP,
  STOCK_IMAGE_HEADER_H,
  STOCK_IMAGE_INCOMPLETE_TEXT,
  STOCK_IMAGE_PAD,
  STOCK_IMAGE_WARNING_H,
  STOCK_IMAGE_WIDTH,
  type StockImageBalance,
  type StockImageMovement,
  type StockImagePage,
  type StockImageReport,
} from "@/lib/stock-image";

type Props = {
  poolLabel: string;
  /** Saldo atual e movimentações de hoje (Brasília) do estoque, lidos na hora. */
  loadData: (todayYmd: string) => Promise<{ balances: StockImageBalance[]; movements: StockImageMovement[] }>;
  /** Busca a foto pelo próprio painel, quando o site da foto não deixa desenhar direto. */
  fetchProductImage: (url: string) => Promise<Response>;
};

type Generated = { file: File; url: string };

const FONT = "'Plus Jakarta Sans', 'Outfit', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
const COLORS = {
  bg: "#f1f5f9",
  card: "#ffffff",
  border: "#e2e8f0",
  text: "#0f172a",
  muted: "#64748b",
  green: "#166534",
  greenBg: "#dcfce7",
  low: "#92400e",
  lowBg: "#fef3c7",
  lowBorder: "#f59e0b",
  out: "#b91c1c",
  outBg: "#fee2e2",
  photoBg: "#ffffff",
};

const IMAGE_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

function loadImgElement(src: string, anonymous: boolean): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (anonymous) img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("load"));
    img.src = src;
  });
}

async function loadPhoto(
  src: string,
  fetchProductImage: Props["fetchProductImage"],
): Promise<CanvasImageSource | null> {
  const value = String(src || "").trim();
  if (!value) return null;
  if (/^data:image\/(png|jpe?g|webp|gif);/i.test(value)) {
    return withTimeout(loadImgElement(value, false), IMAGE_TIMEOUT_MS).catch(() => null);
  }
  if (!/^https:\/\//i.test(value)) return null;
  try {
    return await withTimeout(loadImgElement(value, true), IMAGE_TIMEOUT_MS);
  } catch {
    // Sem permissão de desenhar direto: passa pelo painel (só fotos de produto do R2).
  }
  try {
    const res = await withTimeout(fetchProductImage(value), IMAGE_TIMEOUT_MS);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.type.startsWith("image/")) return null;
    return await createImageBitmap(blob);
  } catch {
    return null;
  }
}

async function loadAllPhotos(
  report: StockImageReport,
  fetchProductImage: Props["fetchProductImage"],
): Promise<Map<string, CanvasImageSource | null>> {
  const urls = [...new Set([...report.remaining.map((r) => r.image), ...report.exits.map((r) => r.image)].filter(Boolean))];
  const out = new Map<string, CanvasImageSource | null>();
  let index = 0;
  const worker = async () => {
    while (index < urls.length) {
      const url = urls[index++];
      out.set(url, await loadPhoto(url, fetchProductImage));
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, urls.length) }, worker));
  return out;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function fillRound(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, fill: string, stroke?: string) {
  roundRect(ctx, x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}

function ellipsize(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo).trimEnd()}…`;
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (let i = 0; i < words.length; i++) {
    const next = current ? `${current} ${words[i]}` : words[i];
    if (ctx.measureText(next).width <= maxWidth || !current) {
      current = next;
      continue;
    }
    lines.push(current);
    current = words[i];
    if (lines.length === maxLines - 1) {
      current = words.slice(i).join(" ");
      break;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, maxLines).map((line) => ellipsize(ctx, line, maxWidth));
}

function drawPhoto(
  ctx: CanvasRenderingContext2D,
  photo: CanvasImageSource | null | undefined,
  x: number,
  y: number,
  w: number,
  h: number,
) {
  fillRound(ctx, x, y, w, h, 12, COLORS.photoBg, COLORS.border);
  if (!photo) {
    ctx.fillStyle = COLORS.muted;
    ctx.font = `500 ${Math.max(14, Math.round(h / 8))}px ${FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("sem foto", x + w / 2, y + h / 2);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    return;
  }
  const iw = (photo as { width: number }).width || 1;
  const ih = (photo as { height: number }).height || 1;
  const scale = Math.min((w - 12) / iw, (h - 12) / ih);
  const dw = iw * scale;
  const dh = ih * scale;
  ctx.save();
  roundRect(ctx, x, y, w, h, 12);
  ctx.clip();
  ctx.drawImage(photo, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  ctx.restore();
}

function drawPill(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, fg: string, bg: string, align: "left" | "right" = "left") {
  ctx.font = `700 24px ${FONT}`;
  const w = ctx.measureText(text).width + 32;
  const px = align === "right" ? x - w : x;
  fillRound(ctx, px, y, w, 42, 21, bg);
  ctx.fillStyle = fg;
  ctx.textBaseline = "middle";
  ctx.fillText(text, px + 16, y + 22);
  ctx.textBaseline = "alphabetic";
}

function renderPage(
  page: StockImagePage,
  pageIndex: number,
  pageCount: number,
  report: StockImageReport,
  photos: Map<string, CanvasImageSource | null>,
  meta: { poolLabel: string; when: string },
): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = STOCK_IMAGE_WIDTH;
  canvas.height = page.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas");
  const innerW = STOCK_IMAGE_WIDTH - STOCK_IMAGE_PAD * 2;

  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Topo
  fillRound(ctx, STOCK_IMAGE_PAD, 24, innerW, STOCK_IMAGE_HEADER_H - 48, 24, COLORS.card, COLORS.border);
  ctx.fillStyle = COLORS.text;
  ctx.font = `800 44px ${FONT}`;
  ctx.fillText(ellipsize(ctx, `Estoque ${meta.poolLabel}`, innerW - 220), STOCK_IMAGE_PAD + 28, 88);
  ctx.fillStyle = COLORS.muted;
  ctx.font = `500 24px ${FONT}`;
  ctx.fillText(meta.when, STOCK_IMAGE_PAD + 28, 126);
  const t = report.totals;
  const summary = `${t.remainingProducts} produtos · ${t.remainingUnits} un em estoque · saiu hoje ${t.exitUnits} un`;
  ctx.fillText(ellipsize(ctx, summary, innerW - 56), STOCK_IMAGE_PAD + 28, 156);
  if (pageCount > 1) {
    drawPill(ctx, `${pageIndex + 1}/${pageCount}`, STOCK_IMAGE_PAD + innerW - 28, 56, COLORS.text, COLORS.bg, "right");
  }

  const colW = (innerW - STOCK_IMAGE_GAP * (STOCK_IMAGE_COLS - 1)) / STOCK_IMAGE_COLS;
  for (const block of page.blocks) {
    if (block.kind === "section") {
      ctx.fillStyle = COLORS.text;
      ctx.font = `800 32px ${FONT}`;
      ctx.fillText(ellipsize(ctx, block.title, innerW), STOCK_IMAGE_PAD, block.y + 46);
      continue;
    }
    if (block.kind === "warning") {
      fillRound(ctx, STOCK_IMAGE_PAD, block.y, innerW, STOCK_IMAGE_WARNING_H - 14, 14, COLORS.lowBg, COLORS.lowBorder);
      ctx.fillStyle = COLORS.low;
      ctx.font = `600 22px ${FONT}`;
      ctx.fillText(ellipsize(ctx, block.text, innerW - 32), STOCK_IMAGE_PAD + 16, block.y + 33);
      continue;
    }
    if (block.kind === "empty") {
      ctx.fillStyle = COLORS.muted;
      ctx.font = `500 26px ${FONT}`;
      ctx.fillText(block.text, STOCK_IMAGE_PAD, block.y + 40);
      continue;
    }
    if (block.kind === "cards") {
      block.rows.forEach((row, i) => {
        const x = STOCK_IMAGE_PAD + i * (colW + STOCK_IMAGE_GAP);
        const y = block.y;
        fillRound(ctx, x, y, colW, STOCK_IMAGE_CARD_H, 20, COLORS.card, row.low ? COLORS.lowBorder : COLORS.border);
        drawPhoto(ctx, photos.get(row.image), x + 14, y + 14, colW - 28, 200);
        ctx.fillStyle = COLORS.text;
        ctx.font = `600 22px ${FONT}`;
        wrapLines(ctx, row.name, colW - 28, 3).forEach((line, li) => {
          ctx.fillText(line, x + 14, y + 246 + li * 29);
        });
        const label = row.low ? `${row.quantity} un · baixo` : `${row.quantity} un`;
        drawPill(ctx, label, x + 14, y + STOCK_IMAGE_CARD_H - 58, row.low ? COLORS.low : COLORS.green, row.low ? COLORS.lowBg : COLORS.greenBg);
      });
      continue;
    }
    // Saída do dia
    const { row } = block;
    const x = STOCK_IMAGE_PAD;
    const y = block.y;
    fillRound(ctx, x, y, innerW, block.height, 20, COLORS.card, COLORS.border);
    drawPhoto(ctx, photos.get(row.image), x + 14, y + 14, 76, 76);
    ctx.font = `700 24px ${FONT}`;
    const qtyText = `−${row.quantity} un`;
    const qtyW = ctx.measureText(qtyText).width + 32;
    ctx.fillStyle = COLORS.text;
    wrapLines(ctx, row.name, innerW - 120 - qtyW - 20, 2).forEach((line, li) => {
      ctx.fillText(line, x + 106, y + 44 + li * 30);
    });
    drawPill(ctx, qtyText, x + innerW - 16, y + 18, COLORS.out, COLORS.outBg, "right");
    const { shown, hidden } = stockImageExitLines(row);
    ctx.font = `500 22px ${FONT}`;
    const lineTop = y + STOCK_IMAGE_EXIT_BASE_H - 2;
    shown.forEach((client, li) => {
      const parts = [client.label, client.orderLabel].filter(Boolean).join(" · ");
      const text = `• ${parts} — ${client.quantity} un`;
      ctx.fillStyle = client.orderLabel ? COLORS.text : COLORS.muted;
      ctx.fillText(ellipsize(ctx, text, innerW - 120), x + 106, lineTop + li * STOCK_IMAGE_EXIT_LINE_H);
    });
    if (hidden > 0) {
      ctx.fillStyle = COLORS.muted;
      ctx.fillText(`+ ${hidden} outros`, x + 106, lineTop + shown.length * STOCK_IMAGE_EXIT_LINE_H);
    }
  }

  // Rodapé
  ctx.fillStyle = COLORS.muted;
  ctx.font = `500 20px ${FONT}`;
  ctx.textAlign = "center";
  const footer = pageCount > 1 ? `Página ${pageIndex + 1} de ${pageCount} · ${meta.when}` : meta.when;
  ctx.fillText(footer, STOCK_IMAGE_WIDTH / 2, page.height - STOCK_IMAGE_FOOTER_H / 2 + 8);
  ctx.textAlign = "left";
  return canvas;
}

function canvasToFile(canvas: HTMLCanvasElement, name: string): Promise<File> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error("blob"));
        return;
      }
      resolve(new File([blob], name, { type: "image/png" }));
    }, "image/png");
  });
}

export function StockImageButton({ poolLabel, loadData, fetchProductImage }: Props) {
  const [busy, setBusy] = useState(false);
  const [images, setImages] = useState<Generated[]>([]);

  useEffect(() => () => {
    images.forEach((img) => URL.revokeObjectURL(img.url));
  }, [images]);

  const close = () => setImages([]);

  const generate = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const today = stockImageTodayYmd();
      const { balances, movements } = await loadData(today);
      const report = buildStockImageReport(balances, movements);
      const pages = layoutStockImagePages(report);
      if (typeof document !== "undefined" && document.fonts?.ready) {
        await document.fonts.ready.catch(() => undefined);
      }
      const photos = await loadAllPhotos(report, fetchProductImage);
      const when = new Date().toLocaleString("pt-BR", {
        timeZone: "America/Sao_Paulo",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      const files: Generated[] = [];
      for (let i = 0; i < pages.length; i++) {
        const canvas = renderPage(pages[i], i, pages.length, report, photos, { poolLabel, when });
        const file = await canvasToFile(canvas, stockImageFileName(poolLabel, today, i + 1));
        files.push({ file, url: URL.createObjectURL(file) });
      }
      setImages(files);
      if (report.exitsMayBeIncomplete) toast.warning(STOCK_IMAGE_INCOMPLETE_TEXT);
      const missing = [...photos.values()].filter((p) => !p).length;
      if (missing > 0) toast.message(`${missing} foto(s) não carregaram e saíram como "sem foto".`);
    } catch (err) {
      console.error("Stock image error:", err);
      toast.error("Não consegui gerar a imagem do estoque. Tente de novo.");
    } finally {
      setBusy(false);
    }
  };

  const canShare = images.length > 0
    && typeof navigator !== "undefined"
    && typeof navigator.canShare === "function"
    && navigator.canShare({ files: images.map((img) => img.file) });

  const share = async () => {
    try {
      await navigator.share({ files: images.map((img) => img.file), title: `Estoque ${poolLabel}` });
    } catch (err) {
      if ((err as { name?: string })?.name !== "AbortError") toast.error("Não deu para compartilhar. Use Baixar.");
    }
  };

  const download = () => {
    images.forEach((img, i) => {
      setTimeout(() => {
        const a = document.createElement("a");
        a.href = img.url;
        a.download = img.file.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }, i * 300);
    });
  };

  return (
    <>
      <button
        type="button"
        title={`Gerar imagem do estoque ${poolLabel}`}
        onClick={generate}
        disabled={busy}
        className="text-xs px-2 py-1 rounded-md border border-border bg-muted hover:bg-accent transition-colors font-medium inline-flex items-center gap-1 disabled:opacity-60"
      >
        {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ImageIcon className="w-3.5 h-3.5" />}
        {busy ? "Gerando..." : "Gerar imagem"}
      </button>
      {images.length > 0 && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-3" onClick={close}>
          <div
            className="bg-white rounded-2xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border">
              <p className="text-sm font-semibold">
                {`Estoque ${poolLabel}`}
                {images.length > 1 ? ` · ${images.length} imagens` : ""}
              </p>
              <button type="button" onClick={close} className="p-1 rounded-md hover:bg-muted" aria-label="Fechar">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-auto p-3 space-y-3 bg-slate-100">
              {images.map((img) => (
                <img key={img.url} src={img.url} alt={img.file.name} className="w-full rounded-lg border border-border bg-white" />
              ))}
            </div>
            <div className="flex flex-wrap justify-end gap-2 px-4 py-3 border-t border-border">
              {canShare && (
                <Button variant="outline" className="h-9 text-slate-900" onClick={share}>
                  <Share2 className="w-4 h-4 mr-1" />
                  Compartilhar
                </Button>
              )}
              <Button className="h-9" onClick={download}>
                <Download className="w-4 h-4 mr-1" />
                {images.length > 1 ? "Baixar imagens" : "Baixar imagem"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
