import test from "node:test";
import assert from "node:assert/strict";
import {
  buildStockImageReport,
  layoutStockImagePages,
  orderLabelFromReason,
  stockImageExitHeight,
  stockImageFileName,
  stockImageRenderScale,
  stockImageTodayYmd,
  STOCK_IMAGE_MAX_CANVAS_AREA,
  STOCK_IMAGE_MAX_CANVAS_SIDE,
  STOCK_IMAGE_MOVEMENT_CAP,
  type StockImageMovement,
} from "./stock-image";

const mv = (p: Partial<StockImageMovement>): StockImageMovement => ({
  productId: "p1",
  name: "Produto 1",
  image: "",
  quantity: -1,
  clientName: null,
  reason: null,
  isUndo: false,
  ...p,
});

test("número do pedido vem do motivo", () => {
  assert.equal(orderLabelFromReason("Saída Santa Catarina por envio do pedido #3844"), "#3844");
  assert.equal(orderLabelFromReason("Reserva Motoboy pedido #12"), "#12");
  assert.equal(orderLabelFromReason("Saida manual estoque Minas"), null);
  assert.equal(orderLabelFromReason(null), null);
  assert.equal(orderLabelFromReason("Baixa etiqueta KA #4521"), "KA #4521");
  assert.equal(orderLabelFromReason("Desfazer: Baixa etiqueta KA #4521"), "KA #4521");
});

test("baixa de etiqueta da Ka mostra o pedido e não junta pedidos do mesmo cliente", () => {
  const report = buildStockImageReport([], [
    mv({ quantity: -1, clientName: "Maria", reason: "Baixa etiqueta KA #10" }),
    mv({ quantity: -2, clientName: "Maria", reason: "Baixa etiqueta KA #11" }),
    mv({ quantity: 1, clientName: "Maria", reason: "Desfazer: Baixa etiqueta KA #11", isUndo: true }),
  ]);
  assert.deepEqual(report.exits[0].clients, [
    { label: "Maria", orderLabel: "KA #10", quantity: 1 },
    { label: "Maria", orderLabel: "KA #11", quantity: 1 },
  ]);
  assert.equal(report.totals.exitDestinations, 2);
});

test("500 movimentações no dia avisa que pode faltar saída", () => {
  const many = Array.from({ length: STOCK_IMAGE_MOVEMENT_CAP }, (_, i) => mv({ clientName: `C${i}`, reason: `Reserva pedido #${i + 1}` }));
  const full = buildStockImageReport([], many);
  assert.equal(full.exitsMayBeIncomplete, true);
  const pages = layoutStockImagePages(full);
  assert.ok(pages.flatMap((p) => p.blocks).some((b) => b.kind === "warning"));
  assert.equal(pages.length, 1);
  const few = buildStockImageReport([], many.slice(0, 10));
  assert.equal(few.exitsMayBeIncomplete, false);
  assert.ok(!layoutStockImagePages(few).flatMap((p) => p.blocks).some((b) => b.kind === "warning"));
});

test("dia em Brasília", () => {
  assert.equal(stockImageTodayYmd(new Date("2027-01-02T02:30:00Z")), "2027-01-01");
  assert.equal(stockImageTodayYmd(new Date("2027-01-02T03:30:00Z")), "2027-01-02");
});

test("saldo: só com estoque, maior primeiro, baixo marcado", () => {
  const report = buildStockImageReport(
    [
      { productId: "a", name: "B", image: "", quantity: 2 },
      { productId: "b", name: "A", image: "", quantity: 10 },
      { productId: "c", name: "C", image: "", quantity: 0 },
      { productId: "d", name: "A2", image: "", quantity: 2 },
    ],
    [],
  );
  assert.deepEqual(report.remaining.map((r) => r.productId), ["b", "d", "a"]);
  assert.deepEqual(report.remaining.map((r) => r.low), [false, true, true]);
  assert.equal(report.totals.remainingUnits, 14);
  assert.equal(report.totals.remainingProducts, 3);
});

test("saídas do dia por produto e cliente, liberação e desfazer descontam", () => {
  const report = buildStockImageReport([], [
    mv({ quantity: -2, clientName: "Maria Souza", reason: "Reserva Santa Catarina pedido #100" }),
    mv({ quantity: -1, clientName: "João Lima", reason: "Reserva Santa Catarina pedido #101" }),
    mv({ quantity: 1, clientName: "João Lima", reason: "Liberação reserva Santa Catarina pedido #101" }),
    mv({ quantity: -3, reason: "Saida manual estoque Santa Catarina" }),
    mv({ quantity: 1, reason: "Desfazer: Saida manual estoque Santa Catarina", isUndo: true }),
    mv({ productId: "p2", name: "Produto 2", quantity: -1, clientName: "Ana", reason: "Reserva pedido #102" }),
    // Entrada comum não conta; desfazer de entrada não é saída.
    mv({ quantity: 5, reason: "Entrada manual estoque Santa Catarina" }),
    mv({ quantity: -5, reason: "Desfazer: Entrada manual estoque Santa Catarina", isUndo: true }),
  ]);
  assert.equal(report.exits.length, 2);
  const p1 = report.exits[0];
  assert.equal(p1.productId, "p1");
  assert.equal(p1.quantity, 4);
  assert.deepEqual(p1.clients, [
    { label: "Maria Souza", orderLabel: "#100", quantity: 2 },
    { label: "Saída manual", orderLabel: null, quantity: 2 },
  ]);
  assert.equal(report.exits[1].quantity, 1);
  assert.equal(report.totals.exitUnits, 5);
  assert.equal(report.totals.exitDestinations, 3);
});

test("saída manual com motivo próprio mostra o motivo", () => {
  const report = buildStockImageReport([], [mv({ quantity: -1, reason: "Avaria no transporte" })]);
  assert.equal(report.exits[0].clients[0].label, "Saída manual: Avaria no transporte");
});

test("liberação de saída de ontem não vira saída negativa", () => {
  const report = buildStockImageReport([], [
    mv({ quantity: 2, clientName: "Maria", reason: "Liberação reserva Minas pedido #90" }),
  ]);
  assert.equal(report.exits.length, 0);
  assert.equal(report.totals.exitUnits, 0);
});

test("tudo numa imagem só: 43 produtos e as saídas", () => {
  const balances = Array.from({ length: 43 }, (_, i) => ({ productId: `p${i}`, name: `Produto ${i}`, image: "", quantity: 43 - i }));
  const movements = Array.from({ length: 12 }, (_, i) => mv({ productId: `p${i}`, name: `Produto ${i}`, clientName: `Cliente ${i}`, reason: `Reserva pedido #${200 + i}` }));
  const pages = layoutStockImagePages(buildStockImageReport(balances, movements));
  assert.equal(pages.length, 1);
  const blocks = pages[0].blocks;
  const cards = blocks.flatMap((b) => (b.kind === "cards" ? b.rows : []));
  assert.equal(cards.length, 43);
  assert.equal(blocks.filter((b) => b.kind === "exit").length, 12);
  assert.ok(pages[0].height > 1000);
});

test("ainda corta em páginas quando pedir altura máxima", () => {
  const balances = Array.from({ length: 43 }, (_, i) => ({ productId: `p${i}`, name: `Produto ${i}`, image: "", quantity: 1 }));
  const pages = layoutStockImagePages(buildStockImageReport(balances, []), 1600);
  assert.ok(pages.length >= 2);
  for (const page of pages) assert.ok(page.height <= 1600);
});

test("escala para caber no limite do celular", () => {
  assert.equal(stockImageRenderScale(3000), 1);
  const s = stockImageRenderScale(40000);
  assert.ok(s < 1);
  assert.ok(1080 * s * 40000 * s <= STOCK_IMAGE_MAX_CANVAS_AREA + 1);
  assert.ok(40000 * s <= STOCK_IMAGE_MAX_CANVAS_SIDE + 1);
});

test("produto com muitos clientes vira '+ outros'", () => {
  const movements = Array.from({ length: 80 }, (_, i) => mv({ clientName: `C${i}`, reason: `Reserva pedido #${i + 1}` }));
  const report = buildStockImageReport([], movements);
  assert.ok(stockImageExitHeight(report.exits[0]) < 2000);
});

test("nome do arquivo", () => {
  assert.equal(stockImageFileName("Santa Catarina", "2027-01-02", 1), "estoque-santa-catarina-2027-01-02-1.png");
  assert.equal(stockImageFileName("Santa Catarina", "2027-01-02", 0), "estoque-santa-catarina-2027-01-02.png");
  assert.equal(stockImageFileName("Foz Guaçu", "2027-01-02", 2), "estoque-foz-guacu-2027-01-02-2.png");
});
