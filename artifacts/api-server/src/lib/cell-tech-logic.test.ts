import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { GestaoClickError, gestaoDreQuery, loadCashMonthReports, loadGestaoDre, loadGestaoSituations, setGestaoRequestTimeout, type CellTechCredentials } from "./cell-tech-client";
import {
  buildDailyReport,
  buildMonthlyReport,
  cellTechWebhookBody,
  dailyReportDue,
  filterCellTechOrders,
  monthlyReportDue,
  normalizeCellTechWebhookUrl,
  buildCashCloseMessage,
  buildMonthCloseMessage,
  buildWeekCloseMessage,
  CellTechDreIncompleteError,
  cellTechAutomaticCloses,
  deliverMonthClose,
  dreMonthClose,
  isLastDayOfMonth,
  isSaturday,
  monthCloseDue,
  monthClosePeriodKey,
  monthCloseShouldSend,
  monthCloseMoney,
  weekBounds,
  weekCloseFromReports,
  weekCloseMoney,
  buildCreatedMessage,
  buildDeadlineMissedMessage,
  buildFinishedMessage,
  buildNextDayReminder,
  buildCellTechQueueMessage,
  buildCellTechStalledMessage,
  cellTechOnReminderTrack,
  cellTechQueueDue,
  cellTechStalledDue,
  cellTechStalledMinDays,
  cellTechWebhookAccepted,
  planCellTechSituationState,
  selectStalledOrders,
  type CellTechOrder,
  cellTechAutomaticGroupSendCount,
  cellTechAutomaticGroupSendOpen,
  cellTechGroupSendFromMinutes,
  CELL_TECH_GROUP_SEND_FROM_MINUTES_DEFAULT,
  CELL_TECH_GROUP_SEND_UNTIL_MINUTES,
  cellTechOrderMoney,
  cashDayTotals,
  closedCashBoxes,
  parseGestaoMoney,
  openAlerts,
  parseCellTechOrder,
  situationIsWorking,
  saoPauloClock,
  unwrapRows,
} from "./cell-tech-logic";

const flags = { doneSituationIds: [], workingSituationIds: [] };
const morning = saoPauloClock(new Date("2026-11-04T11:05:00.000Z"));

test("8h30 em Brasília", () => {
  assert.equal(morning.dayKey, "2026-11-04");
  assert.equal(morning.minutes, 8 * 60 + 5);
  assert.equal(dailyReportDue(morning, false), false);
  const reportAt = saoPauloClock(new Date("2026-11-04T11:30:00.000Z"));
  assert.equal(reportAt.minutes, 8 * 60 + 30);
  assert.equal(dailyReportDue(reportAt, false), true);
  assert.equal(dailyReportDue(reportAt, true), false);
  assert.equal(monthlyReportDue(reportAt, false), false);
  const first = saoPauloClock(new Date("2026-11-01T11:30:00.000Z"));
  assert.equal(monthlyReportDue(first, false), true);
  assert.equal(dailyReportDue(saoPauloClock(new Date("2026-11-04T11:29:00.000Z")), false), false);
});

test("cores do prazo", () => {
  const open = parseCellTechOrder({
    id: "9",
    codigo: "45",
    nome_cliente: "Ana",
    nome_tecnico: "Carlos",
    nome_situacao: "Em execução",
    previsao_entrega: "2026-11-04",
    servicos: [{ nome_servico: "Troca de tela" }],
  }, flags, morning);
  assert.equal(open?.tone, "yellow");
  assert.equal(open?.dueToday, true);
  assert.equal(open?.overdue, false);
  assert.equal(open?.working, true);
  assert.deepEqual(open?.services, ["Troca de tela"]);

  const late = parseCellTechOrder({
    id: "8",
    previsao_entrega: "2026-11-03 15:00",
    nome_situacao: "Aguardando peça",
  }, flags, morning);
  assert.equal(late?.tone, "red");
  assert.equal(late?.overdue, true);
  assert.equal(late?.working, false);

  const soon = parseCellTechOrder({
    id: "7",
    previsao_entrega: "2026-11-04 18:00",
    nome_situacao: "Aberta",
  }, flags, morning);
  assert.equal(soon?.tone, "yellow");

  const passedHour = parseCellTechOrder({
    id: "6",
    previsao_entrega: "2026-11-04 07:00",
    nome_situacao: "Aberta",
  }, flags, morning);
  assert.equal(passedHour?.tone, "red");

  const later = parseCellTechOrder({
    id: "5",
    previsao_entrega: "2026-11-06",
    nome_situacao: "Aberta",
  }, flags, morning);
  assert.equal(later?.tone, "green");

  const none = parseCellTechOrder({ id: "4", previsao_entrega: "0000-00-00", nome_situacao: "Aberta" }, flags, morning);
  assert.equal(none?.tone, "gray");

  const done = parseCellTechOrder({
    id: "3",
    previsao_entrega: "2026-11-01",
    data_conclusao: "2026-11-03",
    nome_situacao: "Finalizada",
  }, flags, morning);
  assert.equal(done?.finished, true);
  assert.equal(done?.overdue, false);
  assert.equal(done?.finishedDay, "2026-11-03");

  const forecast = parseCellTechOrder({
    id: "2",
    data_saida: "2026-11-06",
    nome_situacao: "Em execução",
    servicos: [{ servico: { nome: "Troca de tela" } }],
  }, flags, morning);
  assert.equal(forecast?.finished, false);
  assert.equal(forecast?.tone, "green");
  assert.equal(forecast?.deadlineLabel, "06/11/2026");
  assert.deepEqual(forecast?.services, ["Troca de tela"]);

  const concretizada = parseCellTechOrder({
    id: "1",
    nome_situacao: "CONCRETIZADO O.S",
    data_saida: "2026-11-02",
  }, flags, morning);
  assert.equal(concretizada?.finished, true);
  assert.equal(concretizada?.overdue, false);
});

test("filtro e relatório", () => {
  const rows = unwrapRows({
    data: [
      { id: "1", nome_cliente: "Ana Lima", tecnico_id: "2", nome_tecnico: "Carlos", previsao_entrega: "2026-11-04", nome_situacao: "Aberta", servicos: [{ nome_servico: "Bateria" }] },
      { id: "2", nome_cliente: "Bruno", tecnico_id: "9", nome_tecnico: "Lia", previsao_entrega: "2026-11-01", nome_situacao: "Aberta", servicos: [{ nome_servico: "Tela" }] },
      { id: "3", nome_cliente: "Caio", data_conclusao: "2026-11-03", nome_situacao: "Finalizada", servicos: [{ nome_servico: "Bateria" }] },
    ],
  });
  const orders = rows.map((row) => parseCellTechOrder(row, flags, morning)).filter((order) => order != null);
  const filtered = filterCellTechOrders(orders, { technicianId: "2", service: "bateria", scope: "open" });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]?.code, "1");
  const daily = buildDailyReport(orders, morning);
  assert.match(daily, /Para fechar hoje/);
  assert.match(daily, /Ana Lima/);
  assert.match(daily, /Atrasadas/);
  assert.match(daily, /Bruno/);
  assert.match(daily, /Finalizadas desde ontem/);
  assert.match(daily, /Caio/);
  const monthly = buildMonthlyReport(orders, saoPauloClock(new Date("2026-12-01T11:00:00.000Z")));
  assert.match(monthly, /novembro de 2026/);
  assert.match(monthly, /Caio/);
  assert.deepEqual(cellTechWebhookBody("daily", "oi"), { source: "cell-tech", kind: "daily", message: "oi", text: "oi" });
});

test("situação e nome do serviço", () => {
  assert.equal(situationIsWorking("EM ANDAMENTO"), true);
  assert.equal(situationIsWorking("EM REPARO"), true);
  assert.equal(situationIsWorking("SEM REPARO"), false);
  const noRepair = parseCellTechOrder({
    id: "11",
    nome_situacao: "SEM REPARO",
    nome_tecnico: "CASSIO",
    servicos: [{ servico_id: "4", nome: "", detalhes: "Troca de tela" }],
  }, flags, morning);
  assert.equal(noRepair?.working, false);
  assert.deepEqual(noRepair?.services, ["Troca de tela"]);
  const running = parseCellTechOrder({
    id: "12",
    nome_situacao: "EM ANDAMENTO",
    itens_servicos: [{ nome_servico: "Bateria" }],
  }, flags, morning);
  assert.equal(running?.working, true);
  assert.deepEqual(running?.services, ["Bateria"]);
});

test("avisos da OS no grupo", () => {
  const fresh = parseCellTechOrder({
    id: "20",
    codigo: "1400",
    nome_cliente: "Ana",
    nome_tecnico: "Cassio",
    nome_situacao: "Em andamento",
    data: "2026-11-04",
    previsao_entrega: "2026-11-04 18:00",
    servicos: [{ detalhes: "Troca de tela" }],
  }, flags, morning);
  assert.ok(fresh);
  assert.deepEqual(openAlerts(fresh, morning, { created: false, deadline: false }), ["created"]);
  assert.match(buildCreatedMessage(fresh), /OS cadastrada/);
  assert.match(buildCreatedMessage(fresh), /Troca de Tela/);
  assert.match(buildCreatedMessage(fresh), /18:00/);

  const missed = parseCellTechOrder({
    ...{
      id: "21",
      codigo: "1401",
      nome_cliente: "Ana",
      nome_tecnico: "Cassio",
      nome_situacao: "Em andamento",
      data: "2026-11-03",
      previsao_entrega: "2026-11-04 07:00",
    },
  }, flags, morning);
  assert.ok(missed);
  assert.deepEqual(openAlerts(missed, morning, { created: false, deadline: false }), ["deadline"]);
  assert.match(buildDeadlineMissedMessage(missed), /não foi feito/);
  assert.deepEqual(openAlerts(missed, morning, { created: true, deadline: true }), []);

  const nextDay = saoPauloClock(new Date("2026-11-05T11:00:00.000Z"));
  const stillOpen = parseCellTechOrder({
    id: "21",
    nome_situacao: "Em andamento",
    data: "2026-11-03",
    previsao_entrega: "2026-11-04 07:00",
  }, flags, nextDay);
  assert.ok(stillOpen);
  assert.deepEqual(openAlerts(stillOpen, nextDay, { created: true, deadline: true }), ["reminder"]);
  assert.match(buildNextDayReminder(stillOpen), /serviço de ontem não saiu/);

  const done = parseCellTechOrder({
    id: "22",
    nome_situacao: "CONCRETIZADO O.S",
    data: "2026-11-04",
    previsao_entrega: "2026-11-04 07:00",
  }, flags, morning);
  assert.ok(done);
  assert.deepEqual(openAlerts(done, morning, { created: false, deadline: false }), []);

  const closedToday = parseCellTechOrder({
    id: "23",
    codigo: "13716",
    nome_cliente: "Hudson Jose dos Santos",
    nome_tecnico: "Cassio",
    nome_situacao: "CONCRETIZADO O.S",
    data: "2026-11-03",
    previsao_entrega: "2026-11-04",
    modificado_em: "2026-11-04",
    servicos: [{ detalhes: "Troca de tela" }],
  }, flags, morning);
  assert.ok(closedToday);
  assert.equal(closedToday.finishedDay, "2026-11-04");
  assert.deepEqual(openAlerts(closedToday, morning, { created: false, deadline: false }), ["finished"]);
  assert.match(buildFinishedMessage(closedToday), /OS concretizada/);
  assert.match(buildFinishedMessage(closedToday), /Hudson Jose dos Santos/);
  assert.match(buildFinishedMessage(closedToday), /Custo das peças: não veio/);
  const priced = cellTechOrderMoney({
    produtos: [{ quantidade: 2, valor_custo: "10.00", valor_total: "80.00", nome_produto: "Tela" }],
    servicos: [{ valor_total: "50.00", nome_servico: "Mão de obra" }],
  });
  assert.equal(priced.partsCost, 20);
  assert.equal(priced.profit, 110);
  const header = cellTechOrderMoney({
    valor_total: "200.00",
    produtos: [{ quantidade: 1, valor_custo: "40.00", valor_venda: "100.00" }],
  });
  assert.equal(header.partsCost, 40);
  assert.equal(header.profit, 160);
  const serviceOnly = cellTechOrderMoney({ valor_total: "90.00", servicos: [{ nome_servico: "Formatação" }] });
  assert.equal(serviceOnly.partsCost, 0);
  assert.equal(serviceOnly.profit, 90);
  assert.match(buildFinishedMessage({ ...closedToday, partsCost: 20, profit: 110 }), /Lucro da OS: R\$\s*110,00/);
  assert.deepEqual(openAlerts(closedToday, morning, { created: false, deadline: false, finished: true }), []);

  const cancelled = parseCellTechOrder({
    id: "24",
    nome_situacao: "Cancelada",
    modificado_em: "2026-11-04",
  }, flags, morning);
  assert.ok(cancelled);
  assert.deepEqual(openAlerts(cancelled, morning, { created: false, deadline: false }), ["finished"]);
  assert.match(buildFinishedMessage(cancelled), /OS cancelada/);

  const closedYesterday = parseCellTechOrder({
    id: "25",
    nome_situacao: "CONCRETIZADO O.S",
    modificado_em: "2026-11-03",
  }, flags, morning);
  assert.ok(closedYesterday);
  assert.deepEqual(openAlerts(closedYesterday, morning, { created: false, deadline: false }), []);

  const oldClosed = parseCellTechOrder({
    id: "26",
    codigo: "900",
    nome_cliente: "Ana",
    nome_situacao: "CONCRETIZADO O.S",
    data: "2026-10-01",
    data_conclusao: "2026-10-02",
    modificado_em: "2026-11-04",
  }, flags, morning);
  assert.ok(oldClosed);
  assert.equal(oldClosed.finishedDay, "2026-10-02");
  assert.deepEqual(openAlerts(oldClosed, morning, { created: false, deadline: false }), []);
});

test("SEM REPARO não entra no relatório do dia nem do mês", () => {
  const feita = parseCellTechOrder({
    id: "60",
    codigo: "2001",
    nome_cliente: "Lia Pronta",
    nome_situacao: "CONCRETIZADO O.S",
    data_conclusao: "2026-11-03",
  }, flags, morning);
  const semReparoHoje = parseCellTechOrder({
    id: "61",
    codigo: "2002",
    nome_cliente: "Nando Sem",
    nome_situacao: "SEM REPARO",
    modificado_em: "2026-11-04",
  }, flags, morning);
  const semReparoMes = parseCellTechOrder({
    id: "62",
    codigo: "2003",
    nome_cliente: "Otto Sem",
    nome_situacao: "Sem Reparo",
    data_conclusao: "2026-11-02",
  }, flags, morning);
  const semReparoSemData = parseCellTechOrder({
    id: "63",
    codigo: "2004",
    nome_cliente: "Pia Sem",
    nome_situacao: "sem reparo",
  }, flags, morning);
  const emReparo = parseCellTechOrder({
    id: "64",
    codigo: "2005",
    nome_cliente: "Eva Aberta",
    nome_situacao: "EM REPARO",
  }, flags, morning);
  const orders = [feita, semReparoHoje, semReparoMes, semReparoSemData, emReparo].filter((order) => order != null);
  const daily = buildDailyReport(orders, morning);
  assert.match(daily, /Finalizadas desde ontem\* · 1/);
  assert.match(daily, /Lia Pronta/);
  assert.doesNotMatch(daily, /Nando Sem|Otto Sem|Pia Sem/);
  const monthly = buildMonthlyReport(orders, morning);
  assert.match(monthly, /Feitas em novembro de 2026\* · 1/);
  assert.match(monthly, /Lia Pronta/);
  assert.match(monthly, /Ainda abertas\* · 1/);
  assert.match(monthly, /Eva Aberta/);
  assert.doesNotMatch(monthly, /Nando Sem|Otto Sem|Pia Sem|Finalizadas sem data/);
});

test("concretizada entra no mês em que foi atualizada", () => {
  const clock = saoPauloClock(new Date("2026-11-06T12:30:00.000Z"));
  const order = parseCellTechOrder({
    id: "30",
    codigo: "100",
    nome_cliente: "Ana",
    nome_situacao: "CONCRETIZADO O.S",
    modificado_em: "2026-10-15",
  }, flags, clock);
  assert.equal(order?.finished, true);
  assert.equal(order?.finishedDay, "2026-10-15");
  const report = buildMonthlyReport(order ? [order] : [], clock);
  assert.match(report, /Feitas em outubro de 2026\* · 1/);
  assert.match(report, /Ana/);
});

test("caixa fechado manda os quatro números do dia", () => {
  const rows = [
    { id: "1", nome: "Balcão", situacao: "Aberto", data_abertura: "2026-11-07" },
    { id: "2", nome: "Loja", situacao: "Fechado", data_fechamento: "2026-11-06" },
    { id: "3", nome: "Turno da tarde", situacao: "Fechado", data_fechamento: "2026-11-07" },
  ];
  assert.deepEqual(closedCashBoxes(rows, "2026-11-07").map((box) => box.id), ["3"]);
  const openedBefore = closedCashBoxes([
    { id: "4", nome: "Manhã", situacao: "Fechado", data_abertura: "2026-11-06", modificado_em: "2026-11-07", aberto: 0 },
  ], "2026-11-07");
  assert.deepEqual(openedBefore.map((box) => box.id), ["4"]);
  const screen = closedCashBoxes([
    { id: "9", funcionario: "CAIXA", situacao: "Fechado", aberto_em: "07/11/2026 08:15:06", fechado_em: "07/11/2026 15:12:04", saldo: "429.99" },
    { id: "8", funcionario: "CAIXA", situacao: "Fechado", aberto_em: "05/11/2026 08:43:32", fechado_em: "05/11/2026 18:01:10", saldo: "0" },
  ], "2026-11-07");
  assert.deepEqual(screen.map((box) => box.id), ["9"]);
  assert.equal(parseGestaoMoney("1.500,50"), 1500.5);
  const totals = cashDayTotals(
    { totais: { valor_total: "2000.00" }, data: [{ valor_total: "9.00", lucro: "1.00" }] },
    { data: { totais: { lucro: "640.25" }, registros: [] } },
    { totais: { valor_total: "800.00", lucro_liquido: "210.00" } },
  );
  assert.equal(totals.sales, 2000);
  assert.equal(totals.salesProfit, 640.25);
  assert.equal(totals.osSales, 800);
  assert.equal(totals.osProfit, 210);
  const fromCost = cashDayTotals(
    { totais: { valor_total: "15079.89", custo_total: "10000.00" } },
    null,
    { totais: { valor_total: "580.00", custo: "200.00" } },
  );
  assert.equal(fromCost.sales, 15079.89);
  assert.equal(fromCost.salesProfit, 5079.89);
  assert.equal(fromCost.osSales, 580);
  assert.equal(fromCost.osProfit, 380);
  const fromCards = cashDayTotals(
    { totais: [{ nome: "Valor total", valor: "100.00" }, { nome: "Lucro", valor: "25.50" }] },
    null,
    null,
  );
  assert.equal(fromCards.sales, 100);
  assert.equal(fromCards.salesProfit, 25.5);
  const message = buildCashCloseMessage("2026-11-07", "Turno da tarde", totals);
  assert.match(message, /Caixa fechado/);
  assert.match(message, /Vendas de balcão do dia: R\$\s*2\.000,00/);
  assert.match(message, /Lucro bruto de balcão do dia: R\$\s*640,25/);
  assert.match(message, /Vendas de OS do dia: R\$\s*800,00/);
  assert.match(message, /Lucro bruto de OS do dia: R\$\s*210,00/);
  assert.match(message, /Lucro bruto do dia:/);
  assert.doesNotMatch(message, /Lucro líquido do dia: R\$/);
  assert.match(message, /Lucro líquido do dia: não apurado/);
  const missing = buildCashCloseMessage("2026-11-07", "Turno da tarde", {
    sales: null, salesProfit: null, osSales: null, osProfit: null,
    daySales: null, costs: null, fees: null, expenses: null, grossProfit: null, netProfit: null,
    feesKnown: false, expensesKnown: false, incomplete: false,
  });
  assert.match(missing, /não veio no relatório/);
  assert.equal(isLastDayOfMonth("2026-11-30"), true);
  assert.equal(isLastDayOfMonth("2026-11-07"), false);
  assert.equal(isLastDayOfMonth("2024-02-29"), true);
  const month = monthCloseMoney(
    { totais: { valor_total: "30000.00", custo_total: "12000.00" } },
    null,
  );
  assert.equal(month.sales, 30000);
  assert.equal(month.cost, 12000);
  assert.equal(month.profit, 18000);
  const monthMessage = buildMonthCloseMessage("2026-11", {
    receita: 30000,
    comissoes: -100,
    custo: -12000,
    despesas: -50,
    taxas: -10,
    lucro: 18000,
  }, {
    receita: 20000,
    comissoes: null,
    custo: null,
    despesas: null,
    taxas: null,
    lucro: 10000,
  });
  assert.match(monthMessage, /Mês fechado/);
  assert.match(monthMessage, /novembro de 2026/);
  assert.match(monthMessage, /Receita bruta: R\$\s*30\.000,00/);
  assert.match(monthMessage, /Comissões: R\$\s*100,00/);
  assert.match(monthMessage, /Custo: R\$\s*12\.000,00/);
  assert.match(monthMessage, /Lucro líquido: R\$\s*18\.000,00/);
  assert.match(monthMessage, /Fechamos R\$\s*8\.000,00 positivo em relação ao mês anterior/);
  assert.equal(isSaturday("2026-11-07"), true);
  assert.equal(isSaturday("2026-11-06"), false);
  assert.deepEqual(weekBounds("2026-11-07"), { from: "2026-11-02", to: "2026-11-07" });
  const weekMessage = buildWeekCloseMessage(
    "2026-11-07",
    { sales: 10000, cost: 4000, profit: 6000 },
    { sales: 8000, cost: 3000, profit: 7500 },
  );
  assert.match(weekMessage, /Semana fechada/);
  assert.match(weekMessage, /02\/11\/2026 a 07\/11\/2026/);
  assert.match(weekMessage, /Lucro bruto \(venda − custo\): R\$\s*6\.000,00/);
  assert.doesNotMatch(weekMessage, /Lucro líquido/);
  assert.match(weekMessage, /Fechamos R\$\s*1\.500,00 negativo em relação à semana anterior/);
  const better = buildWeekCloseMessage(
    "2026-11-07",
    { sales: 10000, cost: 4000, profit: 8000 },
    { sales: 8000, cost: 3000, profit: 6000 },
  );
  assert.match(better, /Fechamos R\$\s*2\.000,00 positivo em relação à semana anterior/);
});

test("envio automático ao grupo fica entre 08:00 e 19:00 em Brasília", () => {
  const from = CELL_TECH_GROUP_SEND_FROM_MINUTES_DEFAULT;
  const at = (iso: string) => saoPauloClock(new Date(iso));
  const open = (iso: string) => cellTechAutomaticGroupSendOpen(at(iso), from);
  const evening = at("2026-11-08T21:59:00.000Z");
  const cutoff = at("2026-11-08T22:00:00.000Z");
  const after = at("2026-11-08T22:01:00.000Z");
  const late = at("2026-11-09T02:59:00.000Z");
  const midnight = at("2026-11-09T03:00:00.000Z");
  const beforeOpen = at("2026-11-09T10:59:00.000Z");
  const opening = at("2026-11-09T11:00:00.000Z");

  assert.equal(evening.minutes, 18 * 60 + 59);
  assert.equal(cutoff.minutes, CELL_TECH_GROUP_SEND_UNTIL_MINUTES);
  assert.equal(late.dayKey, "2026-11-08");
  assert.equal(late.minutes, 23 * 60 + 59);
  assert.equal(midnight.dayKey, "2026-11-09");
  assert.equal(midnight.minutes, 0);
  assert.equal(beforeOpen.minutes, 7 * 60 + 59);
  assert.equal(opening.minutes, from);
  assert.equal(new Date("2026-11-09T03:00:00.000Z").getUTCHours(), 3);
  assert.equal(new Date("2026-11-09T11:00:00.000Z").getUTCHours(), 11);

  assert.equal(open("2026-11-08T21:59:00.000Z"), true);
  assert.equal(open("2026-11-08T22:00:00.000Z"), false);
  assert.equal(open("2026-11-08T22:01:00.000Z"), false);
  assert.equal(open("2026-11-09T02:59:00.000Z"), false);
  assert.equal(open("2026-11-09T03:00:00.000Z"), false);
  assert.equal(open("2026-11-09T10:59:00.000Z"), false);
  assert.equal(open("2026-11-09T11:00:00.000Z"), true);

  const reportAt = at("2026-11-04T11:30:00.000Z");
  assert.equal(reportAt.minutes, 8 * 60 + 30);
  assert.equal(cellTechAutomaticGroupSendOpen(reportAt, from), true);
  assert.equal(dailyReportDue(reportAt, false), true);
  assert.equal(dailyReportDue(evening, false), false);

  assert.equal(cellTechAutomaticGroupSendCount([evening, cutoff, midnight]), 1);
  assert.equal(cellTechAutomaticGroupSendCount([opening, evening, cutoff]), 2);
  assert.equal(cellTechAutomaticGroupSendCount([beforeOpen, opening]), 0);
  assert.equal(cellTechAutomaticGroupSendCount([cutoff, midnight]), 0);
  assert.equal(cellTechGroupSendFromMinutes(""), from);
  assert.equal(cellTechGroupSendFromMinutes("07:30"), 7 * 60 + 30);
  assert.equal(cellTechGroupSendFromMinutes("25:00"), from);
  assert.equal(cellTechGroupSendFromMinutes("00:00"), from);
  assert.equal(cellTechGroupSendFromMinutes("19:00"), from);
});

test("webhook só https", () => {
  assert.equal(normalizeCellTechWebhookUrl("http://wallandrade.app.n8n.cloud/webhook/cell"), "");
  assert.equal(
    normalizeCellTechWebhookUrl("https://wallandrade.app.n8n.cloud/webhook/cell"),
    "https://wallandrade.app.n8n.cloud/webhook/cell",
  );
});

test("webhook da Cell Tech só conta 2xx", () => {
  assert.equal(cellTechWebhookAccepted(200), true);
  assert.equal(cellTechWebhookAccepted(204), true);
  assert.equal(cellTechWebhookAccepted(299), true);
  assert.equal(cellTechWebhookAccepted(409), false);
  assert.equal(cellTechWebhookAccepted(500), false);
  assert.equal(cellTechWebhookAccepted(199), false);
});

function queueOrder(partial: Partial<CellTechOrder> & Pick<CellTechOrder, "id" | "code">): CellTechOrder {
  const deadlineDay = partial.deadlineDay === undefined ? "2026-11-12" : partial.deadlineDay;
  return {
    id: partial.id,
    code: partial.code,
    clientName: partial.clientName ?? "Ana",
    technicianId: partial.technicianId ?? "1",
    technicianName: partial.technicianName ?? "Cassio",
    situationId: partial.situationId ?? "10",
    situationName: partial.situationName ?? "Em andamento",
    priority: "",
    services: partial.services ?? ["Troca de tela"],
    equipment: partial.equipment ?? "",
    entryDay: partial.entryDay ?? "2026-11-01",
    deadlineDay,
    finishedDay: partial.finishedDay ?? null,
    changedDay: partial.changedDay === undefined ? null : partial.changedDay,
    deadlineLabel: partial.deadlineLabel ?? (deadlineDay ? "12/11/2026" : "Sem prazo"),
    finished: partial.finished ?? false,
    partsCost: partial.partsCost === undefined ? 40 : partial.partsCost,
    profit: partial.profit === undefined ? 1234.56 : partial.profit,
    working: partial.working ?? true,
    tone: partial.tone ?? "green",
    overdue: partial.overdue ?? false,
    dueToday: partial.dueToday ?? false,
    statusLabel: partial.statusLabel ?? "No prazo",
  };
}

test("fila da manhã ordena, limita e não leva valor", () => {
  const clock = saoPauloClock(new Date("2026-11-10T11:00:00.000Z"));
  const orders = [
    queueOrder({ id: "1", code: "10", clientName: "ana paula", overdue: true, deadlineDay: "2026-11-01", deadlineLabel: "01/11/2026", tone: "red", statusLabel: "Atraso de 9 dias" }),
    queueOrder({ id: "2", code: "11", clientName: "bia", overdue: true, deadlineDay: "2026-11-08", deadlineLabel: "08/11/2026", tone: "red" }),
    queueOrder({ id: "3", code: "12", clientName: "caio", dueToday: true, deadlineDay: "2026-11-10", deadlineLabel: "10/11/2026 18:00", tone: "yellow", statusLabel: "Vence hoje" }),
    queueOrder({ id: "4", code: "13", clientName: "dora", deadlineDay: "2026-11-20", deadlineLabel: "20/11/2026" }),
    queueOrder({ id: "5", code: "14", clientName: "elias", deadlineDay: null, deadlineLabel: "Sem prazo", tone: "gray", statusLabel: "Sem prazo" }),
    queueOrder({ id: "6", code: "15", clientName: "fabio", deadlineDay: "2026-11-18", deadlineLabel: "18/11/2026" }),
    queueOrder({ id: "7", code: "20", clientName: "guto", technicianId: "", technicianName: "Sem técnico", deadlineDay: null, deadlineLabel: "Sem prazo", tone: "gray", statusLabel: "Sem prazo" }),
    queueOrder({ id: "8", code: "30", clientName: "helena", technicianId: "2", technicianName: "bruno", dueToday: true, deadlineDay: "2026-11-10", deadlineLabel: "10/11/2026", tone: "yellow" }),
    queueOrder({ id: "9", code: "99", clientName: "igor cancelado", situationName: "Cancelada", finished: true, tone: "green" }),
    queueOrder({ id: "10", code: "98", clientName: "julia pronta", situationName: "CONCRETIZADO O.S", finished: true, tone: "green", partsCost: 40, profit: 1234.56 }),
  ];
  const message = buildCellTechQueueMessage(orders, clock);
  const bruno = message.indexOf("*Bruno*");
  const cassio = message.indexOf("*Cassio*");
  const sem = message.indexOf("Sem técnico");
  assert.ok(bruno >= 0 && cassio > bruno && sem > cassio);
  const cassioBlock = message.slice(cassio, sem);
  const at = (code: string) => cassioBlock.indexOf(`OS ${code}`);
  assert.ok(at("10") < at("11") && at("11") < at("12") && at("12") < at("15") && at("15") < at("13"));
  assert.equal(at("14"), -1);
  assert.match(cassioBlock, /⚠️ 📱 \*OS 10\* · Ana Paula/);
  assert.match(cassioBlock, /6 abertas/);
  assert.match(cassioBlock, /📌 \+ 1 no painel/);
  assert.doesNotMatch(cassioBlock, /Elias|OS 14/);
  assert.match(message, /Sem técnico\* · 1 aberta/);
  assert.match(message, /OS 20/);
  assert.match(message, /Sem prazo/);
  assert.match(message, /📅 18\/11\/2026/);
  assert.match(message, /🛠️ \*Fila da Cell Tech\*/);
  assert.match(message, /📅 10\/11\/2026/);
  assert.doesNotMatch(message, /igor cancelado|julia pronta|OS 99|OS 98|R\$|lucro|custo|1234/);
});

test("fila e OS parada esperam 08:00 e recuperam dentro da janela", () => {
  const from = CELL_TECH_GROUP_SEND_FROM_MINUTES_DEFAULT;
  const at = (iso: string) => saoPauloClock(new Date(iso));
  assert.equal(at("2026-11-10T10:59:00.000Z").minutes, 7 * 60 + 59);
  assert.equal(at("2026-11-10T11:00:00.000Z").minutes, 8 * 60);
  assert.equal(at("2026-11-10T18:00:00.000Z").minutes, 15 * 60);
  assert.equal(cellTechQueueDue(at("2026-11-10T10:59:00.000Z"), false, from), false);
  assert.equal(cellTechStalledDue(at("2026-11-10T03:00:00.000Z"), false, from), false);
  assert.equal(cellTechQueueDue(at("2026-11-10T11:00:00.000Z"), false, from), true);
  assert.equal(cellTechStalledDue(at("2026-11-10T11:00:00.000Z"), false, from), true);
  assert.equal(cellTechQueueDue(at("2026-11-10T18:00:00.000Z"), false, from), true);
  assert.equal(cellTechQueueDue(at("2026-11-10T18:00:00.000Z"), true, from), false);
  assert.equal(cellTechStalledDue(at("2026-11-10T21:59:00.000Z"), false, from), true);
  assert.equal(cellTechStalledDue(at("2026-11-10T22:00:00.000Z"), false, from), false);
  assert.equal(at("2026-11-10T11:00:00.000Z").dayKey, "2026-11-10");
  assert.notEqual(at("2026-11-10T11:00:00.000Z").dayKey, at("2026-11-11T11:00:00.000Z").dayKey);
  assert.equal(cellTechStalledMinDays(""), 3);
  assert.equal(cellTechStalledMinDays("0"), 3);
  assert.equal(cellTechStalledMinDays("4"), 4);
  assert.equal(cellTechStalledMinDays("abc"), 3);
});

test("OS parada usa a data, a situação e fica fora do lembrete", () => {
  const clock = saoPauloClock(new Date("2026-11-10T11:00:00.000Z"));
  const late = parseCellTechOrder({
    id: "1",
    codigo: "10",
    nome_cliente: "Ana",
    nome_tecnico: "Cassio",
    tecnico_id: "1",
    nome_situacao: "Em andamento",
    situacao_id: "10",
    previsao_entrega: "2026-11-04",
    modificado_em: "2026-11-07",
    servicos: [{ detalhes: "Troca de tela" }],
    produtos: [{ quantidade: 1, valor_custo: "40.00", valor_total: "80.00" }],
  }, flags, clock);
  assert.ok(late);
  assert.equal(late.changedDay, "2026-11-07");
  assert.equal(late.overdue, true);
  assert.equal(cellTechOnReminderTrack(late, clock, { created: true, deadline: true }), true);
  assert.equal(cellTechOnReminderTrack(late, clock, { created: true, deadline: false }), false);
  const reminded = new Map([[late.id, { created: true, deadline: true }]]);
  assert.equal(selectStalledOrders([late], clock, {
    minDays: 3,
    situationIds: [],
    sinceByOs: new Map(),
    sentByOs: reminded,
  }).length, 0);
  const firstDeadline = selectStalledOrders([late], clock, {
    minDays: 3,
    situationIds: [],
    sinceByOs: new Map(),
    sentByOs: new Map([[late.id, { created: true, deadline: false }]]),
  });
  assert.equal(firstDeadline.length, 1);
  assert.equal(firstDeadline[0]?.days, 3);
  assert.equal(selectStalledOrders([late], clock, {
    minDays: 3,
    situationIds: ["99"],
    sinceByOs: new Map(),
    sentByOs: new Map(),
  }).length, 0);

  const young = queueOrder({
    id: "2",
    code: "11",
    changedDay: "2026-11-08",
    overdue: true,
    deadlineDay: "2026-11-04",
    deadlineLabel: "04/11/2026",
  });
  assert.equal(selectStalledOrders([young], clock, {
    minDays: 3,
    situationIds: [],
    sinceByOs: new Map([["2", "2026-11-01"]]),
    sentByOs: new Map(),
  }).length, 0);

  const undated = queueOrder({
    id: "3",
    code: "12",
    clientName: "bia",
    technicianId: "",
    technicianName: "Sem técnico",
    changedDay: null,
    situationId: "10",
    situationName: "Bancada",
    services: ["Bateria"],
  });
  const tracked = selectStalledOrders([undated], clock, {
    minDays: 1,
    situationIds: [],
    sinceByOs: new Map([["3", "2026-11-09"]]),
    sentByOs: new Map(),
  });
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0]?.days, 1);
  const text = buildCellTechStalledMessage(tracked, clock);
  assert.match(text, /⏳ \*OS parada\*/);
  assert.match(text, /📅 10\/11\/2026/);
  assert.match(text, /📱 \*OS 12\* · Bia/);
  assert.match(text, /🔧 Bateria · 👨‍🔧 Sem técnico/);
  assert.match(text, /📌 Está em \*Bancada\* há 1 dia\./);
  assert.doesNotMatch(text, /R\$|lucro|custo|1234/);

  const cancelled = queueOrder({ id: "4", code: "13", situationName: "Cancelada", finished: true, changedDay: "2026-10-01" });
  assert.equal(selectStalledOrders([cancelled], clock, {
    minDays: 3,
    situationIds: [],
    sinceByOs: new Map(),
    sentByOs: new Map(),
  }).length, 0);

  const fresh = planCellTechSituationState([undated], new Map(), clock.dayKey);
  assert.equal(fresh.sinceByOs.get("3"), "2026-11-10");
  assert.equal(fresh.writes[0]?.situationKey, "10");
  const kept = planCellTechSituationState(
    [undated],
    new Map([["3", { situationKey: "10", sinceDay: "2026-11-01" }]]),
    clock.dayKey,
  );
  assert.equal(kept.sinceByOs.get("3"), "2026-11-01");
  assert.equal(kept.writes.length, 0);
  const moved = queueOrder({ id: "3", code: "12", situationId: "20", situationName: "Aguardando peça", technicianId: "", technicianName: "Sem técnico" });
  const reset = planCellTechSituationState(
    [moved],
    new Map([["3", { situationKey: "10", sinceDay: "2026-11-01" }]]),
    clock.dayKey,
  );
  assert.equal(reset.sinceByOs.get("3"), "2026-11-10");
  assert.equal(reset.writes[0]?.situationKey, "20");
  const closed = planCellTechSituationState([cancelled], new Map(), clock.dayKey);
  assert.equal(closed.writes.length, 0);

  const noChange = parseCellTechOrder({
    id: "5",
    codigo: "14",
    nome_situacao: "Em andamento",
  }, flags, clock);
  assert.equal(noChange?.changedDay, null);
});

test("Finalizado fecha mesmo com outras situações marcadas e não gera rajada", () => {
  const marked = { doneSituationIds: ["99"], workingSituationIds: ["3"] };
  const sent = { created: false, deadline: false, finished: false };
  const finalizado = parseCellTechOrder({
    id: "40",
    codigo: "1500",
    nome_cliente: "Ana",
    nome_situacao: "Finalizado",
    situacao_id: "7",
    previsao_entrega: "2026-10-01",
    modificado_em: "2026-10-20",
  }, marked, morning);
  assert.ok(finalizado);
  assert.equal(finalizado.finished, true);
  assert.equal(finalizado.finishedDay, "2026-10-20");
  assert.equal(finalizado.overdue, false);
  assert.deepEqual(openAlerts(finalizado, morning, sent), []);

  const concretizado = parseCellTechOrder({
    id: "41",
    codigo: "1501",
    nome_cliente: "Bia",
    nome_situacao: "CONCRETIZADO O.S",
    situacao_id: "8",
    data_conclusao: "2026-10-02",
    previsao_entrega: "2026-10-01",
  }, marked, morning);
  assert.ok(concretizado);
  assert.equal(concretizado.finished, true);
  assert.equal(concretizado.finishedDay, "2026-10-02");
  assert.deepEqual(openAlerts(concretizado, morning, sent), []);

  const aberta = parseCellTechOrder({
    id: "42",
    codigo: "1502",
    nome_cliente: "Caio",
    nome_situacao: "Em andamento",
    situacao_id: "3",
    previsao_entrega: "2026-11-01",
    nome_tecnico: "Cassio",
    tecnico_id: "1",
  }, marked, morning);
  assert.ok(aberta);
  assert.equal(aberta.finished, false);
  assert.equal(aberta.working, true);
  assert.deepEqual(openAlerts(aberta, morning, { created: true, deadline: true }), ["reminder"]);

  const cancelada = parseCellTechOrder({
    id: "43",
    codigo: "1503",
    nome_situacao: "Cancelada",
    situacao_id: "4",
    modificado_em: "2026-09-01",
  }, marked, morning);
  assert.equal(cancelada?.finished, true);
  assert.deepEqual(openAlerts(cancelada!, morning, sent), []);

  const marcada = parseCellTechOrder({
    id: "46",
    codigo: "1506",
    nome_situacao: "Sem reparo",
    situacao_id: "99",
    modificado_em: "2026-10-11",
  }, marked, morning);
  assert.equal(marcada?.finished, true);
  assert.deepEqual(openAlerts(marcada!, morning, sent), []);

  const semReparoNome = [
    { id: "47", codigo: "1507", nome_situacao: "SEM REPARO", situacao_id: "98", modificado_em: "2026-11-04" },
    { id: "48", codigo: "1508", nome_situacao: "Sem Reparo", situacao_id: "98", data_conclusao: "2026-11-04" },
    { id: "49", codigo: "1509", nome_situacao: "sem reparo", situacao_id: "98", previsao_entrega: "2026-06-01" },
  ].map((row) => parseCellTechOrder(row, flags, morning));
  assert.equal(semReparoNome.every((order) => order?.finished && !order.working), true);
  assert.deepEqual(semReparoNome.flatMap((order) => openAlerts(order!, morning, { created: false, deadline: false, finished: false })), []);
  assert.deepEqual(selectStalledOrders(semReparoNome.map((order) => order!), morning, {
    minDays: 1,
    situationIds: [],
    sinceByOs: new Map(semReparoNome.map((order) => [order!.id, "2026-08-01"])),
    sentByOs: new Map(),
  }), []);
  const emReparo = parseCellTechOrder({ id: "50", codigo: "1510", nome_situacao: "EM REPARO", situacao_id: "97" }, flags, morning);
  assert.equal(emReparo?.finished, false);

  const hoje = parseCellTechOrder({
    id: "44",
    codigo: "1504",
    nome_cliente: "Dora",
    nome_situacao: "Finalizado",
    situacao_id: "7",
    data_conclusao: "2026-11-04",
  }, marked, morning);
  assert.deepEqual(openAlerts(hoje!, morning, sent), ["finished"]);

  const semData = parseCellTechOrder({
    id: "45",
    codigo: "1505",
    nome_situacao: "Finalizado",
    situacao_id: "7",
  }, marked, morning);
  assert.equal(semData?.finished, true);
  assert.equal(semData?.finishedDay, null);
  assert.deepEqual(openAlerts(semData!, morning, sent), []);

  const antigas = [
    { id: "51", codigo: "1601", modificado_em: "2026-08-01" },
    { id: "52", codigo: "1602", data_conclusao: "2026-09-15" },
    { id: "53", codigo: "1603", modificado_em: "2026-10-30", data_conclusao: "2026-10-02" },
    { id: "54", codigo: "1604" },
    { id: "55", codigo: "1605", nome_situacao: "Cancelada", modificado_em: "2026-07-01" },
  ].map((row) => parseCellTechOrder({
    ...row,
    nome_situacao: row.nome_situacao ?? "Finalizado",
    situacao_id: "7",
    previsao_entrega: "2026-06-01",
  }, marked, morning));
  const rajada = antigas.flatMap((order) => openAlerts(order!, morning, sent));
  assert.deepEqual(rajada, []);
  assert.equal(antigas.every((order) => order?.finished), true);

  const fila = buildCellTechQueueMessage([finalizado, concretizado, aberta, cancelada!], morning);
  assert.match(fila, /OS 1502/);
  assert.doesNotMatch(fila, /OS 1500|OS 1501|OS 1503/);
  assert.deepEqual(selectStalledOrders([finalizado, aberta], morning, {
    minDays: 1,
    situationIds: [],
    sinceByOs: new Map([[finalizado.id, "2026-08-01"], [aberta.id, "2026-11-01"]]),
    sentByOs: new Map(),
  }).map((item) => item.order.code), ["1502"]);
});

function dreLine(
  id: string,
  nome: string,
  tipo: string,
  pai: string,
  nivel: number,
  months: Record<string, number | string>,
) {
  return { id, nome, tipo, pai, nivel, movimentacoes: months };
}

/** Números reais de out/2026 e nov/2026, sem loja, token ou nome de cliente. */
const DRE_OUT_NOV = {
  code: 200,
  status: "success",
  data: {
    totais: {
      resultado: { "2026-10": 8889.17, "2026-11": 5253.87 },
      resultado_linha: "Lucro/prejuízo",
    },
    itens: [
      dreLine("203004", "Receita bruta", "+", "", 1, { "2026-10": 54823.29, "2026-11": "72765.57" }),
      dreLine("9001", "Receitas de vendas", "+", "203004", 2, { "2026-10": 40000, "2026-11": 50000 }),
      dreLine("203006", "Deduções", "-", "", 1, { "2026-10": -55, "2026-11": -2477 }),
      dreLine("203008", "Comissões sobre vendas", "-", "203006", 2, { "2026-10": -55, "2026-11": -2477 }),
      dreLine("203011", "Custos operacionais", "-", "", 1, { "2026-10": -39596.41, "2026-11": -55610.85 }),
      dreLine("203012", "Custo dos produtos vendidos", "-", "203011", 2, { "2026-10": -39596.41, "2026-11": -55610.85 }),
      dreLine("203013", "Despesas operacionais", "-", "", 1, { "2026-10": -5475, "2026-11": -8075 }),
      dreLine("203014", "Despesas administrativas", "-", "203013", 2, { "2026-10": -5475, "2026-11": -8075 }),
      dreLine("203022", "Despesas financeiras", "-", "", 1, { "2026-10": -807.71, "2026-11": -1348.85 }),
      dreLine("203026", "Taxas/tarifas bancárias", "-", "203022", 2, { "2026-10": -807.71, "2026-11": -1348.85 }),
      dreLine("203031", "Lucro/prejuízo", "=", "", 1, { "2026-10": 8889.17, "2026-11": 5253.87 }),
    ],
  },
};

const DRE_NULL = {
  receita: null,
  comissoes: null,
  custo: null,
  despesas: null,
  taxas: null,
  lucro: null,
};

test("o DRE gerencial fecha novembro e outubro com os mesmos números da tela", () => {
  const nov = dreMonthClose(DRE_OUT_NOV, "2026-11");
  const out = dreMonthClose(DRE_OUT_NOV, "2026-10");
  assert.deepEqual(nov, {
    receita: 72765.57,
    comissoes: -2477,
    custo: -55610.85,
    despesas: -8075,
    taxas: -1348.85,
    lucro: 5253.87,
  });
  assert.deepEqual(out, {
    receita: 54823.29,
    comissoes: -55,
    custo: -39596.41,
    despesas: -5475,
    taxas: -807.71,
    lucro: 8889.17,
  });
  assert.equal(nov.lucro, 5253.87);
  assert.equal(out.lucro, 8889.17);

  const semTaxas = {
    data: {
      ...DRE_OUT_NOV.data,
      itens: DRE_OUT_NOV.data.itens.filter((item) => item.nome !== "Taxas/tarifas bancárias"),
    },
  };
  const faltou = dreMonthClose(semTaxas, "2026-11");
  assert.equal(faltou.taxas, null);
  assert.equal(faltou.receita, 72765.57);
  assert.equal(faltou.lucro, 5253.87);

  const peloNome = {
    data: {
      itens: [
        dreLine("203004", "Outra linha", "+", "", 1, { "2026-11": 1 }),
        dreLine("abc", "Receita Bruta", "+", "", 1, { "2026-11": 72765.57 }),
        dreLine("zzz", "Comissões sobre vendas", "-", "pai", 2, { "2026-11": -2477 }),
      ],
    },
  };
  const nome = dreMonthClose(peloNome, "2026-11");
  assert.equal(nome.receita, 72765.57);
  assert.equal(nome.comissoes, -2477);

  const peloId = dreMonthClose({
    data: { itens: [dreLine("203012", "CMV", "-", "", 2, { "2026-11": -55610.85 })] },
  }, "2026-11");
  assert.equal(peloId.custo, -55610.85);

  const nivel1 = dreMonthClose({
    data: {
      itens: [
        dreLine("sub", "Despesas administrativas", "-", "203014", 2, { "2026-11": -100 }),
        dreLine("203014", "Despesas administrativas", "-", "", 1, { "2026-11": -8075 }),
      ],
    },
  }, "2026-11");
  assert.equal(nivel1.despesas, -8075);

  const paiMaior = dreMonthClose({
    data: {
      itens: [
        dreLine("203013", "Despesas operacionais", "-", "", 1, { "2026-11": -9000 }),
        dreLine("203014", "Despesas administrativas", "-", "203013", 2, { "2026-11": -8075 }),
      ],
    },
  }, "2026-11");
  assert.equal(paiMaior.despesas, -8075);

  const soTotal = dreMonthClose({
    data: { totais: { resultado: { "2026-10": 8889.17, "2026-11": 5253.87 } }, itens: [] },
  }, "2026-11");
  assert.equal(soTotal.lucro, 5253.87);
  assert.equal(soTotal.receita, null);
  const linhaGanha = dreMonthClose({
    data: {
      totais: { resultado: { "2026-11": 1 } },
      itens: [dreLine("203031", "Lucro/prejuízo", "=", "", 1, { "2026-11": 5253.87 })],
    },
  }, "2026-11");
  assert.equal(linhaGanha.lucro, 5253.87);

  assert.deepEqual(dreMonthClose(null, "2026-11"), DRE_NULL);
  assert.deepEqual(dreMonthClose({ data: { itens: "nao" } }, "2026-11"), { ...DRE_NULL, lucro: null });
  assert.deepEqual(dreMonthClose({ data: { itens: [null, 4, { nome: "" }] } }, "2026-11"), DRE_NULL);
  assert.equal(dreMonthClose(DRE_OUT_NOV, "mes").receita, null);

  const brl = (digits: string) => `R$\u00a0${digits}`;
  const message = buildMonthCloseMessage("2026-11", nov, out);
  assert.equal(message, [
    "📊 *Mês fechado*",
    "📅 novembro de 2026",
    "",
    `Receita bruta: ${brl("72.765,57")}`,
    `Comissões: ${brl("2.477,00")}`,
    `Custo: ${brl("55.610,85")}`,
    `Despesas: ${brl("8.075,00")}`,
    `Taxas bancárias: ${brl("1.348,85")}`,
    `Lucro líquido: ${brl("5.253,87")}`,
    "",
    `Fechamos ${brl("3.635,30")} negativo em relação ao mês anterior.`,
  ].join("\n"));
  const positive = buildMonthCloseMessage("2026-10", out, nov);
  assert.match(positive, /Fechamos R\$\s*3\.635,30 positivo em relação ao mês anterior/);

  const week = weekCloseMoney(
    { totais: { valor_total: "1000.00", custo_total: "400.00" } },
    null,
    { totais: { valor_total: "200.00", custo: "50.00" } },
  );
  assert.equal(week.sales, 1200);
  assert.equal(week.cost, 450);
  assert.equal(week.profit, 750);
  const withoutOs = weekCloseMoney(
    { totais: { valor_total: "1000.00", custo_total: "400.00" } },
    null,
    null,
  );
  assert.equal(withoutOs.sales, 1000);
  assert.equal(withoutOs.cost, 400);
  assert.equal(withoutOs.profit, 600);
  const osWithoutCost = weekCloseMoney(
    { totais: { valor_total: "1000.00", custo_total: "400.00" } },
    null,
    { totais: { valor_total: "200.00", lucro_liquido: "150.00" } },
  );
  assert.equal(osWithoutCost.sales, 1200);
  assert.equal(osWithoutCost.cost, 450);
  assert.equal(osWithoutCost.profit, 750);
  const once = weekCloseMoney(
    { totais: { valor_total: "1000.00", custo_total: "400.00" } },
    null,
    {
      totais: { valor_total: "200.00", custo_total: "50.00", lucro_liquido: "150.00" },
      data: { totais: { valor_total: "200.00", custo_total: "50.00", lucro_liquido: "150.00" } },
    },
  );
  assert.equal(once.sales, 1200);
  assert.equal(once.cost, 450);
  assert.equal(once.profit, 750);
  assert.equal(once.profit, Math.round(((once.sales ?? 0) - (once.cost ?? 0)) * 100) / 100);
  const vendas = { totais: { valor_total: "1000.00", custo_total: "400.00" } };
  const osOk = { totais: { valor_total: "200.00", custo_total: "50.00", lucro_liquido: "150.00" } };
  const ready = { vendas, produtos: null, os: osOk, osFailed: false };
  const broken = { vendas, produtos: null, os: null, osFailed: true };
  for (const [current, previous] of [[ready, broken], [broken, ready]] as const) {
    const pair = weekCloseFromReports(current, previous);
    assert.equal(pair.osLeftOut, true);
    assert.equal(pair.current.sales, 1000);
    assert.equal(pair.current.cost, 400);
    assert.equal(pair.current.profit, 600);
    assert.equal(pair.previous.sales, 1000);
    assert.equal(pair.previous.cost, 400);
    assert.equal(pair.previous.profit, 600);
    const message = buildWeekCloseMessage("2026-11-07", pair.current, pair.previous, pair.osLeftOut);
    assert.match(message, /As OS ficaram de fora\./);
    assert.match(message, /Fechamos igual à semana anterior/);
  }
});

test("o mês fechado sai no dia 1 dentro da janela, mesmo sem caixa, e não repete", () => {
  const at = (iso: string) => saoPauloClock(new Date(iso));
  const early = at("2026-12-01T10:59:00.000Z");
  const open = at("2026-12-01T11:00:00.000Z");
  const shut = at("2026-12-01T22:00:00.000Z");
  const lastDay = at("2026-11-30T13:00:00.000Z");
  const day2 = at("2026-12-02T11:00:00.000Z");
  const day3 = at("2026-12-03T21:59:00.000Z");
  const day3Shut = at("2026-12-03T22:00:00.000Z");
  const day4 = at("2026-12-04T11:00:00.000Z");

  assert.equal(early.dayKey, "2026-12-01");
  assert.equal(early.minutes, 7 * 60 + 59);
  assert.equal(open.minutes, 8 * 60);
  assert.equal(shut.minutes, 19 * 60);
  assert.equal(lastDay.dayKey, "2026-11-30");
  assert.equal(isLastDayOfMonth(lastDay.dayKey), true);
  assert.equal(isSaturday(open.dayKey), false);

  assert.equal(monthCloseDue(early), false);
  assert.equal(monthCloseDue(open), true);
  assert.equal(monthCloseDue(shut), false);
  assert.equal(monthCloseDue(lastDay), false);
  assert.equal(monthCloseDue(day2), true);
  assert.equal(monthCloseDue(day3), true);
  assert.equal(monthCloseDue(day3Shut), false);
  assert.equal(monthCloseDue(day4), false);

  assert.equal(monthCloseShouldSend(open, false), true);
  assert.equal(monthCloseShouldSend(open, true), false);
  assert.equal(monthCloseShouldSend(day2, false), true);
  assert.equal(monthCloseShouldSend(day2, true), false);
  assert.equal(monthClosePeriodKey("2026-12-01"), "2026-11:mes");
  assert.equal(monthClosePeriodKey("2026-12-02"), "2026-11:mes");
  assert.equal(monthClosePeriodKey("2026-12-03"), "2026-11:mes");

  assert.deepEqual(cellTechAutomaticCloses({ clock: early, monthSent: false, weekSent: false }), { week: false, month: false });
  assert.deepEqual(cellTechAutomaticCloses({ clock: open, monthSent: false, weekSent: false }), { week: false, month: true });
  assert.deepEqual(cellTechAutomaticCloses({ clock: shut, monthSent: false, weekSent: false }), { week: false, month: false });
  assert.deepEqual(cellTechAutomaticCloses({ clock: lastDay, monthSent: false, weekSent: false }), { week: false, month: false });
  assert.deepEqual(cellTechAutomaticCloses({ clock: open, monthSent: true, weekSent: false }), { week: false, month: false });
  assert.deepEqual(cellTechAutomaticCloses({ clock: day2, monthSent: false, weekSent: false }), { week: false, month: true });
});

test("a consulta do DRE não manda baixado e aceita no máximo 12 meses", async () => {
  assert.deepEqual(gestaoDreQuery("2026-10", "2026-11"), {
    data_inicio: "2026-10-01",
    data_fim: "2026-11-30",
    tipo_data: "DM",
  });
  assert.equal(Object.hasOwn(gestaoDreQuery("2026-10", "2026-11"), "baixado"), false);
  assert.equal(gestaoDreQuery("2024-02", "2024-02").data_fim, "2024-02-29");
  assert.equal(gestaoDreQuery("2026-01", "2026-12").data_fim, "2026-12-31");
  assert.throws(() => gestaoDreQuery("2025-11", "2026-11"), GestaoClickError);

  const creds: CellTechCredentials = {
    accessToken: "token-teste",
    secretAccessToken: "secret-teste",
    usuarioId: "7",
    lojaId: "3",
  };
  let called = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    called += 1;
    const url = new URL(String(input));
    assert.equal(`${url.origin}${url.pathname}`, "https://api.gestaoclick.com/api/relatorios/dre");
    assert.equal(url.searchParams.get("data_inicio"), "2026-10-01");
    assert.equal(url.searchParams.get("data_fim"), "2026-11-30");
    assert.equal(url.searchParams.get("tipo_data"), "DM");
    assert.equal(url.searchParams.get("loja_id"), "3");
    assert.equal(url.searchParams.get("usuario_id"), "7");
    assert.equal(url.searchParams.has("baixado"), false);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("access-token"), "token-teste");
    assert.equal(headers.get("secret-access-token"), "secret-teste");
    return new Response(JSON.stringify({ data: { itens: [], totais: { resultado: 0 } } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const body = await loadGestaoDre(creds, "2026-10", "2026-11", fetchImpl);
  assert.equal(called, 1);
  assert.equal(dreMonthClose(body, "2026-11").lucro, 0);
  let blocked = 0;
  const failFetch: typeof fetch = async () => {
    blocked += 1;
    return new Response("nao", { status: 500 });
  };
  await assert.rejects(() => loadGestaoDre(creds, "2025-11", "2026-11", failFetch), GestaoClickError);
  assert.equal(blocked, 0);
});

function omitMonth(months: Record<string, number | string>, month: string): Record<string, number | string> {
  return Object.fromEntries(Object.entries(months).filter(([key]) => key !== month));
}

function withoutNovemberColumn(source: typeof DRE_OUT_NOV) {
  const body = structuredClone(source);
  for (const item of body.data.itens) item.movimentacoes = omitMonth(item.movimentacoes, "2026-11");
  body.data.totais.resultado = omitMonth(body.data.totais.resultado, "2026-11") as typeof body.data.totais.resultado;
  return body;
}

test("DRE incompleto não envia, não grava a chave e o tick seguinte envia", async () => {
  const clock = saoPauloClock(new Date("2026-12-01T11:00:00.000Z"));
  const keys = new Map<string, string>();
  const sent: string[] = [];
  let seq = 0;

  async function tick(body: unknown) {
    return deliverMonthClose({
      clock,
      alreadySent: keys.has(monthClosePeriodKey(clock.dayKey)),
      load: async () => body,
      windowOpen: () => true,
      prepareTransport: async () => {},
      claim: async (periodKey) => {
        if (keys.has(periodKey)) return null;
        const id = `marca-${seq += 1}`;
        keys.set(periodKey, id);
        return id;
      },
      release: async (id) => {
        for (const [periodKey, claimId] of keys) {
          if (claimId === id) keys.delete(periodKey);
        }
      },
      send: async (message) => {
        sent.push(message);
      },
    });
  }

  const semReceita = structuredClone(DRE_OUT_NOV);
  const receita = semReceita.data.itens.find((item) => item.nome === "Receita bruta");
  assert.ok(receita);
  receita.movimentacoes = omitMonth(receita.movimentacoes, "2026-11");
  const semLucro = structuredClone(DRE_OUT_NOV);
  const lucro = semLucro.data.itens.find((item) => item.nome === "Lucro/prejuízo");
  assert.ok(lucro);
  lucro.movimentacoes = omitMonth(lucro.movimentacoes, "2026-11");
  semLucro.data.totais.resultado = omitMonth(semLucro.data.totais.resultado, "2026-11") as typeof semLucro.data.totais.resultado;
  const badBodies = ["", "<html><body>erro</body></html>", {}, { data: { itens: [] } }, withoutNovemberColumn(DRE_OUT_NOV), semReceita, semLucro];
  for (const body of badBodies) {
    await assert.rejects(() => tick(body), CellTechDreIncompleteError);
    assert.equal(sent.length, 0);
    assert.equal(keys.size, 0);
  }

  const posted = await tick(DRE_OUT_NOV);
  assert.equal(posted, "sent");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /novembro de 2026/);
  assert.match(sent[0], /Lucro líquido: R\$\s*5\.253,87/);
  assert.deepEqual([...keys.keys()], ["2026-11:mes"]);

  const again = await tick(DRE_OUT_NOV);
  assert.equal(again, "idle");
  assert.equal(sent.length, 1);
  assert.equal(keys.size, 1);

  await assert.rejects(() => deliverMonthClose({
    clock,
    alreadySent: false,
    load: async () => {
      throw new Error("gestao fora");
    },
    windowOpen: () => true,
    prepareTransport: async () => {},
    claim: async () => {
      keys.set("erro", "x");
      return "x";
    },
    release: async () => {},
    send: async () => {
      sent.push("erro");
    },
  }), (error: unknown) => error instanceof Error && error.message === "gestao fora");
  assert.equal(sent.length, 1);
  assert.equal(keys.has("erro"), false);

  const dec5 = saoPauloClock(new Date("2026-12-05T15:00:00.000Z"));
  assert.equal(dec5.dayKey, "2026-12-05");
  assert.equal(monthCloseDue(dec5), false);
  let lateClaim = 0;
  const late = await deliverMonthClose({
    clock: dec5,
    alreadySent: false,
    load: async () => DRE_OUT_NOV,
    windowOpen: () => true,
    prepareTransport: async () => {},
    claim: async () => {
      lateClaim += 1;
      return "nao";
    },
    release: async () => {},
    send: async () => {
      sent.push("tarde");
    },
  });
  assert.equal(late, "closed");
  assert.equal(lateClaim, 0);
  assert.equal(sent.length, 1);
});

test("o corpo que não termina estoura em 30 segundos e o mês não grava a chave", async () => {
  setGestaoRequestTimeout(20);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const creds: CellTechCredentials = {
      accessToken: "token-teste",
      secretAccessToken: "secret-teste",
      usuarioId: "",
      lojaId: "3",
    };
    let cancelled = 0;
    const hangingResponse = () => new Response(
      new ReadableStream({
        cancel() {
          cancelled += 1;
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const fetchImpl: typeof fetch = async (_input, _init) => hangingResponse();
    const lateFetch: typeof fetch = async (_input, init) => {
      await new Promise<void>((resolve) => {
        if (init?.signal?.aborted) resolve();
        else init?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return hangingResponse();
    };
    const clock = saoPauloClock(new Date("2026-12-01T11:00:00.000Z"));
    const keys = new Map<string, string>();
    const sent: string[] = [];
    const caught = <T>(promise: Promise<T>) => promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const pending = caught(deliverMonthClose({
      clock,
      alreadySent: false,
      load: () => loadGestaoDre(creds, "2026-10", "2026-11", fetchImpl),
      windowOpen: () => true,
      prepareTransport: async () => {},
      claim: async (periodKey) => {
        keys.set(periodKey, "marca");
        return "marca";
      },
      release: async () => {},
      send: async (message) => {
        sent.push(message);
      },
    }));
    const closed = await pending;
    assert.equal(closed.ok, false);
    assert.ok(!closed.ok && closed.error instanceof GestaoClickError && closed.error.message === "O Gestão Click não respondeu a tempo.");
    assert.equal(keys.size, 0);
    assert.equal(sent.length, 0);

    const situations = caught(loadGestaoSituations(creds, fetchImpl));
    const listed = await situations;
    assert.equal(listed.ok, false);
    const beforeLate = cancelled;
    const lateBody = caught(loadGestaoDre(creds, "2026-11", "2026-11", lateFetch));
    const late = await lateBody;
    assert.equal(late.ok, false);
    assert.ok(cancelled > beforeLate);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.ok(cancelled >= 3);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    setGestaoRequestTimeout(30_000);
  }
});

test("uma chamada pendurada do Gestão Click estoura em 30 segundos", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const creds: CellTechCredentials = {
      accessToken: "token-teste",
      secretAccessToken: "secret-teste",
      usuarioId: "",
      lojaId: "3",
    };
    const fetchImpl: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("The operation was aborted", "AbortError"));
      });
    });
    const pending = loadGestaoDre(creds, "2026-11", "2026-11", fetchImpl);
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(1_000);
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(30_000);
    await assert.rejects(pending, (error: unknown) => error instanceof GestaoClickError && error.message === "O Gestão Click não respondeu a tempo.");
  } finally {
    mock.timers.reset();
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
});

test("falha do relatório de OS avisa e a semana diz que ficou de fora", async () => {
  const creds: CellTechCredentials = {
    accessToken: "token-teste",
    secretAccessToken: "secret-teste",
    usuarioId: "",
    lojaId: "3",
  };
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("ordens_servicos") || url.includes("ordens_de_servico")) throw new Error("os indisponivel");
    return new Response(JSON.stringify({ totais: { valor_total: "10.00", custo_total: "4.00" } }), { status: 200 });
  };
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const reports = await loadCashMonthReports(creds, "2026-11-02", "2026-11-07", fetchImpl);
    assert.equal(reports.osFailed, true);
    assert.equal(reports.os, null);
    assert.equal(reports.vendas != null, true);
  } finally {
    console.warn = original;
  }
  assert.match(warnings.join("\n"), /relatório de OS da semana ficou de fora/);
  const money = { sales: 10, cost: 4, profit: 6 };
  const message = buildWeekCloseMessage("2026-11-07", money, { sales: 8, cost: 3, profit: 5 }, true);
  assert.match(message, /Lucro bruto \(venda − custo\): R\$\s*6,00/);
  assert.match(message, /As OS ficaram de fora\./);
  assert.doesNotMatch(buildWeekCloseMessage("2026-11-07", money, { sales: 8, cost: 3, profit: 5 }), /ficaram de fora/);
});
