/**
 * Imagem do estoque do dia: o que sobrou em cada produto e o que saiu hoje, e para quem.
 * Só lê saldos e movimentações; não mexe em baixa nenhuma.
 */

export type StockImageBalance = {
  productId: string;
  name: string;
  image: string;
  quantity: number;
};

export type StockImageMovement = {
  productId: string;
  name: string;
  image: string;
  quantity: number;
  clientName?: string | null;
  reason?: string | null;
  isUndo?: boolean;
};

export type StockImageExitClient = {
  /** Nome do cliente, ou "Saída manual" quando a saída não tem cliente. */
  label: string;
  orderLabel: string | null;
  quantity: number;
};

export type StockImageExitRow = {
  productId: string;
  name: string;
  image: string;
  quantity: number;
  clients: StockImageExitClient[];
};

export type StockImageRemainingRow = StockImageBalance & { low: boolean };

export type StockImageReport = {
  remaining: StockImageRemainingRow[];
  exits: StockImageExitRow[];
  totals: {
    remainingProducts: number;
    remainingUnits: number;
    exitUnits: number;
    exitDestinations: number;
  };
  /** Veio o máximo de movimentações: saídas mais antigas do dia podem ter ficado de fora. */
  exitsMayBeIncomplete: boolean;
};

/** Saldo igual ou abaixo disso sai marcado como estoque baixo. */
export const STOCK_IMAGE_LOW_THRESHOLD = 2;

/** Dia civil em Brasília (YYYY-MM-DD). */
export function stockImageTodayYmd(now: Date = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
}

/**
 * Número do pedido a partir do motivo: "... pedido #1234" vira "#1234";
 * "Baixa etiqueta KA #1234" (pedido da Ka) vira "KA #1234". Senão null.
 */
export function orderLabelFromReason(reason: string | null | undefined): string | null {
  const text = String(reason || "");
  const ka = /etiqueta\s+ka\s+#([A-Za-z0-9_-]{1,64})/i.exec(text);
  if (ka) return `KA #${ka[1]}`;
  const match = /pedido\s+#(\d+)/i.exec(text);
  return match ? `#${match[1]}` : null;
}

/** A API manda no máximo este tanto de movimentações por estoque num dia. */
export const STOCK_IMAGE_MOVEMENT_CAP = 500;

function stripUndoPrefix(reason: string): string {
  return reason.replace(/^\s*desfazer:\s*/i, "").trim();
}

/** Entrada que devolve uma saída de pedido (liberar reserva, estorno, desfazer saída). */
function isOffsetEntry(m: StockImageMovement): boolean {
  if (!(Number(m.quantity) > 0)) return false;
  if (m.isUndo) return true;
  return /^\s*(libera[cç][aã]o|estorno)/i.test(String(m.reason || ""));
}

/** Saída que conta como "saiu hoje". Desfazer uma entrada não é saída para ninguém. */
function isCountedExit(m: StockImageMovement): boolean {
  if (!(Number(m.quantity) < 0)) return false;
  if (!m.isUndo) return true;
  // Desfazer de uma liberação de pedido volta a baixar para o cliente; o resto é correção de entrada.
  return /pedido/i.test(stripUndoPrefix(String(m.reason || "")));
}

function exitKey(m: StockImageMovement): { key: string; label: string; orderLabel: string | null } {
  const reason = String(m.reason || "").trim();
  const orderLabel = orderLabelFromReason(reason);
  const client = String(m.clientName || "").trim();
  if (orderLabel) {
    return { key: `${m.productId}|o:${orderLabel}`, label: client || "Cliente", orderLabel };
  }
  if (client) {
    return { key: `${m.productId}|c:${client.toLowerCase()}`, label: client, orderLabel: null };
  }
  const base = stripUndoPrefix(reason);
  const manualDefault = !base || /^sa[ií]da manual/i.test(base);
  return {
    key: `${m.productId}|m:${manualDefault ? "" : base.toLowerCase()}`,
    label: manualDefault ? "Saída manual" : `Saída manual: ${base}`,
    orderLabel: null,
  };
}

export function buildStockImageReport(
  balances: StockImageBalance[],
  todayMovements: StockImageMovement[],
): StockImageReport {
  const remaining = balances
    .filter((row) => Number(row.quantity) > 0)
    .map((row) => ({ ...row, quantity: Number(row.quantity), low: Number(row.quantity) <= STOCK_IMAGE_LOW_THRESHOLD }))
    .sort((a, b) => (b.quantity - a.quantity) || a.name.localeCompare(b.name, "pt-BR"));

  type Acc = { productId: string; name: string; image: string; label: string; orderLabel: string | null; out: number };
  const byKey = new Map<string, Acc>();
  const touch = (m: StockImageMovement, delta: number) => {
    const info = exitKey(m);
    const current = byKey.get(info.key);
    if (current) {
      current.out += delta;
      if (current.label === "Cliente" && info.label !== "Cliente") current.label = info.label;
      if (!current.image && m.image) current.image = m.image;
      return;
    }
    byKey.set(info.key, {
      productId: m.productId,
      name: m.name,
      image: m.image,
      label: info.label,
      orderLabel: info.orderLabel,
      out: delta,
    });
  };
  for (const m of todayMovements) {
    const qty = Number(m.quantity) || 0;
    if (isCountedExit(m)) touch(m, Math.abs(qty));
    else if (isOffsetEntry(m)) touch(m, -qty);
  }

  const byProduct = new Map<string, StockImageExitRow>();
  for (const acc of byKey.values()) {
    if (acc.out <= 0) continue;
    const row = byProduct.get(acc.productId) || {
      productId: acc.productId,
      name: acc.name,
      image: acc.image,
      quantity: 0,
      clients: [],
    };
    row.quantity += acc.out;
    if (!row.image && acc.image) row.image = acc.image;
    row.clients.push({ label: acc.label, orderLabel: acc.orderLabel, quantity: acc.out });
    byProduct.set(acc.productId, row);
  }
  const exits = [...byProduct.values()]
    .map((row) => ({
      ...row,
      clients: row.clients.sort((a, b) => a.label.localeCompare(b.label, "pt-BR") || String(a.orderLabel).localeCompare(String(b.orderLabel))),
    }))
    .sort((a, b) => (b.quantity - a.quantity) || a.name.localeCompare(b.name, "pt-BR"));

  const destinations = new Set<string>();
  for (const row of exits) {
    for (const client of row.clients) destinations.add(client.orderLabel || client.label.toLowerCase());
  }

  return {
    remaining,
    exits,
    exitsMayBeIncomplete: todayMovements.length >= STOCK_IMAGE_MOVEMENT_CAP,
    totals: {
      remainingProducts: remaining.length,
      remainingUnits: remaining.reduce((sum, row) => sum + row.quantity, 0),
      exitUnits: exits.reduce((sum, row) => sum + row.quantity, 0),
      exitDestinations: destinations.size,
    },
  };
}

/* ---------- Páginas (imagens) ---------- */

export const STOCK_IMAGE_WIDTH = 1080;
/** Sem limite: tudo sai numa imagem só. A escala abaixo garante que o celular consiga desenhar. */
export const STOCK_IMAGE_MAX_HEIGHT = Number.POSITIVE_INFINITY;
export const STOCK_IMAGE_PAD = 32;
export const STOCK_IMAGE_HEADER_H = 170;
export const STOCK_IMAGE_FOOTER_H = 56;
export const STOCK_IMAGE_SECTION_H = 64;
export const STOCK_IMAGE_COLS = 5;
export const STOCK_IMAGE_GAP = 14;
export const STOCK_IMAGE_CARD_H = 280;
/** Cabe o nome do produto em até 2 linhas antes do primeiro cliente. */
export const STOCK_IMAGE_EXIT_BASE_H = 92;
export const STOCK_IMAGE_EXIT_LINE_H = 32;
export const STOCK_IMAGE_EMPTY_H = 70;
export const STOCK_IMAGE_WARNING_H = 64;
export const STOCK_IMAGE_INCOMPLETE_TEXT = "Dia com mais de 500 movimentações: saídas mais antigas podem ter ficado de fora.";

export type StockImageBlock =
  | { kind: "section"; title: string; y: number }
  | { kind: "cards"; rows: StockImageRemainingRow[]; y: number; height: number }
  | { kind: "exit"; row: StockImageExitRow; y: number; height: number }
  | { kind: "empty"; text: string; y: number }
  | { kind: "warning"; text: string; y: number };

export type StockImagePage = { height: number; blocks: StockImageBlock[] };

/** Mais que isso numa linha de produto vira "+ N outros" para caber na página. */
export const STOCK_IMAGE_EXIT_MAX_LINES = 40;

export function stockImageExitLines(row: StockImageExitRow): { shown: StockImageExitClient[]; hidden: number } {
  if (row.clients.length <= STOCK_IMAGE_EXIT_MAX_LINES) return { shown: row.clients, hidden: 0 };
  const shown = row.clients.slice(0, STOCK_IMAGE_EXIT_MAX_LINES - 1);
  return { shown, hidden: row.clients.length - shown.length };
}

export function stockImageExitHeight(row: StockImageExitRow): number {
  const { shown, hidden } = stockImageExitLines(row);
  return STOCK_IMAGE_EXIT_BASE_H + (shown.length + (hidden > 0 ? 1 : 0)) * STOCK_IMAGE_EXIT_LINE_H;
}

/**
 * Monta o relatório. Por padrão sai uma página só (uma imagem);
 * com maxHeight finito, corta em páginas dessa altura.
 */
export function layoutStockImagePages(report: StockImageReport, maxHeight = STOCK_IMAGE_MAX_HEIGHT): StockImagePage[] {
  const pages: StockImagePage[] = [];
  const contentTop = STOCK_IMAGE_HEADER_H;
  const limit = maxHeight - STOCK_IMAGE_FOOTER_H;
  let blocks: StockImageBlock[] = [];
  let y = contentTop;

  const newPage = () => {
    pages.push({ height: y + STOCK_IMAGE_FOOTER_H, blocks });
    blocks = [];
    y = contentTop;
  };
  const fits = (h: number) => y + h <= limit;
  const place = (h: number) => {
    if (!fits(h) && blocks.length > 0) newPage();
  };

  const section = (title: string, firstHeight: number) => {
    place(STOCK_IMAGE_SECTION_H + firstHeight);
    blocks.push({ kind: "section", title, y });
    y += STOCK_IMAGE_SECTION_H;
  };

  // Saldo atual em grade.
  const rowH = STOCK_IMAGE_CARD_H + STOCK_IMAGE_GAP;
  section(`Saldo atual (${report.totals.remainingProducts} produtos, ${report.totals.remainingUnits} un)`, rowH);
  if (report.remaining.length === 0) {
    blocks.push({ kind: "empty", text: "Nenhum produto com saldo.", y });
    y += STOCK_IMAGE_EMPTY_H;
  } else {
    for (let i = 0; i < report.remaining.length; i += STOCK_IMAGE_COLS) {
      place(rowH);
      blocks.push({ kind: "cards", rows: report.remaining.slice(i, i + STOCK_IMAGE_COLS), y, height: STOCK_IMAGE_CARD_H });
      y += rowH;
    }
  }

  // Saiu hoje.
  const firstExitH = report.exits[0] ? stockImageExitHeight(report.exits[0]) + STOCK_IMAGE_GAP : STOCK_IMAGE_EMPTY_H;
  y += 10;
  section(`Saiu hoje (${report.totals.exitUnits} un)`, firstExitH + (report.exitsMayBeIncomplete ? STOCK_IMAGE_WARNING_H : 0));
  if (report.exitsMayBeIncomplete) {
    blocks.push({ kind: "warning", text: STOCK_IMAGE_INCOMPLETE_TEXT, y });
    y += STOCK_IMAGE_WARNING_H;
  }
  if (report.exits.length === 0) {
    blocks.push({ kind: "empty", text: "Nenhuma saída registrada hoje.", y });
    y += STOCK_IMAGE_EMPTY_H;
  } else {
    for (const row of report.exits) {
      const h = stockImageExitHeight(row);
      place(h + STOCK_IMAGE_GAP);
      blocks.push({ kind: "exit", row, y, height: h });
      y += h + STOCK_IMAGE_GAP;
    }
  }
  newPage();
  return pages;
}

/** Celulares (Safari) não desenham canvas acima de ~16,7 milhões de pixels nem muito altos. */
export const STOCK_IMAGE_MAX_CANVAS_AREA = 16_000_000;
export const STOCK_IMAGE_MAX_CANVAS_SIDE = 16_000;

/** Quanto reduzir a imagem inteira para caber no limite do celular (1 = tamanho normal). */
export function stockImageRenderScale(height: number, width = STOCK_IMAGE_WIDTH): number {
  const h = Math.max(1, Number(height) || 1);
  const w = Math.max(1, Number(width) || 1);
  const byArea = Math.sqrt(STOCK_IMAGE_MAX_CANVAS_AREA / (w * h));
  const bySide = STOCK_IMAGE_MAX_CANVAS_SIDE / Math.max(w, h);
  return Math.min(1, byArea, bySide);
}

/** Nome do arquivo: estoque-santa-catarina-2027-01-02.png (com -N quando há mais de uma). */
export function stockImageFileName(poolLabel: string, ymd: string, page: number): string {
  const slug = poolLabel
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "estoque";
  return page > 0 ? `estoque-${slug}-${ymd}-${page}.png` : `estoque-${slug}-${ymd}.png`;
}
