declare module "pdfkit" {
  import { Readable } from "node:stream";

  interface PdfTextOptions {
    width?: number;
    height?: number;
    align?: "left" | "right" | "center" | "justify";
    ellipsis?: boolean | string;
    lineBreak?: boolean;
  }

  class PDFDocument extends Readable {
    constructor(options?: {
      size?: string;
      margin?: number;
      margins?: { top: number; bottom: number; left: number; right: number };
      bufferPages?: boolean;
      autoFirstPage?: boolean;
      compress?: boolean;
      info?: { Title?: string; Author?: string };
    });
    page: {
      width: number;
      height: number;
      margins: { top: number; bottom: number; left: number; right: number };
    };
    x: number;
    y: number;
    addPage(): this;
    font(name: string): this;
    fontSize(size: number): this;
    fillColor(color: string): this;
    text(text: string, x?: number, y?: number, options?: PdfTextOptions): this;
    rect(x: number, y: number, w: number, h: number): this;
    fill(): this;
    image(src: Buffer, x: number, y: number, options?: { width?: number; height?: number; fit?: [number, number] }): this;
    link(x: number, y: number, w: number, h: number, url: string): this;
    bufferedPageRange(): { start: number; count: number };
    switchToPage(n: number): this;
    end(): void;
  }

  export default PDFDocument;
}
