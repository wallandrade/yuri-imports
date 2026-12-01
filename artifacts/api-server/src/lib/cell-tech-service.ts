import {
  buildCashCloseMessage,
  buildFinishedMessage,
  cellTechOrderMoney,
  buildCreatedMessage,
  buildDailyReport,
  buildDeadlineMissedMessage,
  buildMonthlyReport,
  buildNextDayReminder,
  buildCellTechQueueMessage,
  buildCellTechStalledMessage,
  CELL_TECH_QUEUE_SLOT,
  CELL_TECH_STALLED_SLOT,
  cashDayTotals,
  cashTotalsKeyList,
  cellTechAutomaticCloses,
  deliverMonthClose,
  isSaturday,
  monthCloseDue,
  monthClosePeriodKey,
  monthCloseShouldSend,
  previousWeekBounds,
  buildWeekCloseMessage,
  weekBounds,
  weekCloseMoney,
  cellTechCounts,
  cellTechWebhookBody,
  filterCellTechOrders,
  monthKey,
  previousMonthKey,
  cellTechAutomaticGroupSendOpen,
  cellTechQueueDue,
  cellTechStalledDue,
  cellTechWebhookAccepted,
  openAlerts,
  planCellTechSituationState,
  selectStalledOrders,
  reportWindowOpen,
  saoPauloClock,
  type CellTechAlertKind,
  type CellTechListQuery,
  type CellTechOrder,
} from "./cell-tech-logic";
import { clearGestaoCache, GestaoClickError, loadCashDayReports, loadCashMonthReports, loadClosedCashBoxes, loadGestaoDre, loadGestaoOrderDetail, loadGestaoOrders, loadGestaoSituations, ordersFromRows } from "./cell-tech-client";
import {
  CELL_TECH_ZAPI_MISSING_LOG,
  CELL_TECH_ZAPI_MISSING_MESSAGE,
  presentCellTechConnection,
  publicCellTechConnection,
  readCellTechConnectionState,
  recordCellTechWhatsapp,
  recordCellTechWhatsappOutcome,
} from "./cell-tech-status";
import {
  claimCellTechAlert,
  publicCellTechSettings,
  readCellTechAlertIds,
  readCellTechSettings,
  readCellTechSituationLabels,
  readCellTechSituationState,
  readSentCellTechAlerts,
  releaseCellTechAlert,
  saveCellTechSettings,
  writeCellTechSituationState,
  type CellTechSettings,
  type CellTechSettingsInput,
} from "./cell-tech-store";

const ALERT_CAP = 20;

async function cellTechChannel(): Promise<"direto" | "n8n"> {
  const { readWhatsappChannel } = await import("./whatsapp-dispatch");
  return readWhatsappChannel("cell_tech");
}

async function rejectCellTechSend(message: string, log: string): Promise<never> {
  console.warn(log);
  recordCellTechWhatsappOutcome("falhou", message);
  throw new Error(message);
}

async function assertCellTechTransport(settings: CellTechSettings): Promise<void> {
  if ((await cellTechChannel()) === "n8n") {
    if (!settings.webhookUrl) throw new Error("Salve a URL https do webhook do n8n.");
    return;
  }
  const { zapiCredentials } = await import("./zapi-client");
  if (!zapiCredentials("celltech")) {
    await rejectCellTechSend(CELL_TECH_ZAPI_MISSING_MESSAGE, CELL_TECH_ZAPI_MISSING_LOG);
  }
}

async function postCellTech(url: string, kind: string, message: string): Promise<"queued" | "posted"> {
  if ((await cellTechChannel()) !== "n8n") {
    if (!cellTechAutomaticGroupSendOpen(saoPauloClock())) {
      throw new Error("O grupo da Cell Tech só recebe mensagem das 8h às 19h, horário de Brasília.");
    }
    const { zapiCredentials } = await import("./zapi-client");
    const { cellTechDirectQueueDraft } = await import("./cell-tech-zapi");
    const { cellTechZapiGroupId } = await import("./whatsapp-outbound-policy");
    let phone = "";
    try {
      phone = cellTechZapiGroupId();
    } catch (error) {
      const failure = error instanceof Error ? error.message : "Grupo da Cell Tech inválido.";
      return rejectCellTechSend(failure, "[Cell Tech] grupo inválido");
    }
    const plan = cellTechDirectQueueDraft({
      configured: zapiCredentials("celltech") != null,
      phone,
      message,
    });
    if (!plan.ok) return rejectCellTechSend(plan.message, plan.log);
    const instance: string = plan.draft.instance;
    if (instance !== "celltech") {
      return rejectCellTechSend(CELL_TECH_ZAPI_MISSING_MESSAGE, CELL_TECH_ZAPI_MISSING_LOG);
    }
    const { enqueueWhatsappOutbound } = await import("./whatsapp-outbound-queue");
    const queued = await enqueueWhatsappOutbound(plan.draft);
    if (!queued.ok) {
      return rejectCellTechSend("A mensagem da Cell Tech não entrou na fila.", "[Cell Tech] fila indisponível");
    }
    recordCellTechWhatsappOutcome("fila", "Na fila da Z-API. O grupo ainda não recebeu.");
    return "queued";
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cellTechWebhookBody(kind, message)),
      signal: controller.signal,
    });
    if (!cellTechWebhookAccepted(response.status)) throw new Error(`O n8n respondeu ${response.status}.`);
    recordCellTechWhatsapp(true, "");
    return "posted";
  } catch (error) {
    const failure = error instanceof Error && error.name === "AbortError"
      ? "O n8n não respondeu a tempo."
      : error instanceof Error ? error.message : "O n8n não recebeu a mensagem.";
    recordCellTechWhatsapp(false, failure);
    if (error instanceof Error && error.name === "AbortError") throw new Error(failure);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function sendClaimed(
  settings: CellTechSettings,
  kind: string,
  osId: string,
  periodKey: string,
  message: string,
): Promise<"posted" | "queued" | "idle"> {
  await assertCellTechTransport(settings);
  const claim = await claimCellTechAlert(kind, osId, periodKey);
  if (!claim) return "idle";
  try {
    return await postCellTech(settings.webhookUrl, kind, message);
  } catch (error) {
    await releaseCellTechAlert(claim);
    throw error;
  }
}

type AutomaticSend = "sent" | "idle" | "closed";

/** Marca e envia só se o relógio de Brasília ainda está antes das 19:00. Fora da janela não grava a marca. */
async function sendAutomaticClaimed(
  settings: CellTechSettings,
  kind: string,
  osId: string,
  periodKey: string,
  message: string,
  readNow: () => Date,
): Promise<AutomaticSend> {
  if (!cellTechAutomaticGroupSendOpen(saoPauloClock(readNow()))) return "closed";
  await assertCellTechTransport(settings);
  const claim = await claimCellTechAlert(kind, osId, periodKey);
  if (!claim) return "idle";
  try {
    if (!cellTechAutomaticGroupSendOpen(saoPauloClock(readNow()))) {
      await releaseCellTechAlert(claim);
      return "closed";
    }
    await postCellTech(settings.webhookUrl, kind, message);
    return "sent";
  } catch (error) {
    await releaseCellTechAlert(claim);
    throw error;
  }
}

function requireTokens(settings: CellTechSettings): void {
  if (!settings.accessToken || !settings.secretAccessToken) {
    throw new GestaoClickError("Salve o access token e o secret do Gestão Click.", 400);
  }
}

async function snapshotOrders(settings: CellTechSettings, fresh: boolean, clock = saoPauloClock()) {
  requireTokens(settings);
  const snapshot = await loadGestaoOrders(settings, fetch, fresh);
  return {
    orders: ordersFromRows(snapshot.rows, settings, clock),
    situations: snapshot.situations,
  };
}

function techniciansFrom(orders: CellTechOrder[]) {
  const seen = new Set<string>();
  const technicians: Array<{ id: string; name: string }> = [];
  for (const order of orders) {
    if (!order.technicianId || seen.has(order.technicianId)) continue;
    seen.add(order.technicianId);
    technicians.push({ id: order.technicianId, name: order.technicianName });
  }
  technicians.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
  return technicians;
}

export async function getCellTechSettingsView() {
  return publicCellTechSettings(await readCellTechSettings());
}

export async function getCellTechConnectionView() {
  const settings = await readCellTechSettings();
  const state = await readCellTechConnectionState();
  const view = publicCellTechConnection(settings.accessToken, settings.secretAccessToken, state);
  const { zapiCredentials } = await import("./zapi-client");
  return presentCellTechConnection(view, zapiCredentials("celltech") != null, await cellTechChannel());
}

export async function listCellTechSituations() {
  const settings = await readCellTechSettings();
  const labels = await readCellTechSituationLabels().catch(() => ({}));
  const base = {
    doneSituationIds: settings.doneSituationIds,
    workingSituationIds: settings.workingSituationIds,
    stalledSituationIds: settings.stalledSituationIds,
    stalledMinDays: settings.stalledMinDays,
    labels,
  };
  if (!settings.accessToken || !settings.secretAccessToken) {
    return {
      ...base,
      situations: [] as Array<{ id: string; name: string }>,
      listed: false,
      message: "Salve o access token e o secret do Gestão Click.",
    };
  }
  try {
    const situations = await loadGestaoSituations(settings);
    return { ...base, situations, listed: true, message: "" };
  } catch (error) {
    const message = error instanceof GestaoClickError
      ? error.message
      : "Não foi possível listar as situações do Gestão Click.";
    return { ...base, situations: [] as Array<{ id: string; name: string }>, listed: false, message };
  }
}

export async function updateCellTechSettings(input: CellTechSettingsInput) {
  const saved = await saveCellTechSettings(input);
  clearGestaoCache();
  return publicCellTechSettings(saved);
}

export async function cellTechBoard(query: CellTechListQuery, fresh = false) {
  const settings = await readCellTechSettings();
  const loaded = await snapshotOrders(settings, fresh);
  const orders = filterCellTechOrders(loaded.orders, query);
  return {
    orders,
    counts: cellTechCounts(orders),
    situations: loaded.situations,
    technicians: techniciansFrom(loaded.orders),
    fetchedAt: new Date().toISOString(),
  };
}

export async function testCellTechConnection() {
  const settings = await readCellTechSettings();
  const loaded = await snapshotOrders(settings, true);
  return { orders: loaded.orders.length, situations: loaded.situations.length };
}

function assertGroupSendOpen(now = new Date()): void {
  if (!cellTechAutomaticGroupSendOpen(saoPauloClock(now))) {
    throw new Error("O grupo da Cell Tech só recebe mensagem das 8h às 19h, horário de Brasília.");
  }
}

export async function sendCellTechTestWebhook() {
  assertGroupSendOpen();
  const settings = await readCellTechSettings();
  await assertCellTechTransport(settings);
  const mode = await postCellTech(settings.webhookUrl, "test", "*Cell Tech* conectado. Este aviso é só um teste do grupo da loja.");
  return { ok: true, queued: mode === "queued" };
}

export async function sendCellTechReport(kind: "daily" | "monthly") {
  assertGroupSendOpen();
  const settings = await readCellTechSettings();
  const clock = saoPauloClock();
  const loaded = await snapshotOrders(settings, true, clock);
  const periodKey = kind === "daily" ? `${clock.dayKey}:visual` : `${monthKey(clock.dayKey)}:visual`;
  const message = kind === "daily" ? buildDailyReport(loaded.orders, clock) : buildMonthlyReport(loaded.orders, clock);
  const mode = await sendClaimed(settings, kind, "", periodKey, message);
  return { alreadySent: mode === "idle", queued: mode === "queued" };
}

function alertMessage(kind: CellTechAlertKind, order: CellTechOrder): string {
  if (kind === "created") return buildCreatedMessage(order);
  if (kind === "deadline") return buildDeadlineMissedMessage(order);
  if (kind === "finished") return buildFinishedMessage(order);
  return buildNextDayReminder(order);
}

async function finishedOrderWithMoney(settings: CellTechSettings, order: CellTechOrder): Promise<CellTechOrder> {
  if (/cancel/i.test(order.situationName) || (order.partsCost != null && order.profit != null)) return order;
  try {
    const detail = await loadGestaoOrderDetail(settings, order.id);
    if (!detail) return order;
    const money = cellTechOrderMoney(detail);
    return {
      ...order,
      partsCost: money.partsCost ?? order.partsCost,
      profit: money.profit ?? order.profit,
    };
  } catch (error) {
    console.error("[Cell Tech] custo da OS:", error instanceof Error ? error.message : error);
    return order;
  }
}

async function sendCashCloses(settings: CellTechSettings, dayKey: string, readNow: () => Date): Promise<number> {
  if (!cellTechAutomaticGroupSendOpen(saoPauloClock(readNow()))) return 0;
  const boxes = await loadClosedCashBoxes(settings, dayKey);
  if (boxes.length === 0) return 0;
  const periodKey = `${dayKey}:lucro`;
  const sentIds = await readCellTechAlertIds("cash", periodKey);
  const pending = boxes.filter((box) => !sentIds.has(box.id));
  let sent = 0;
  if (pending.length > 0) {
    const reports = await loadCashDayReports(settings, dayKey);
    const totals = cashDayTotals(reports.vendas, reports.produtos, reports.os);
    if (totals.salesProfit == null || totals.osProfit == null) {
      console.warn(
        "[Cell Tech] lucro do caixa sem campo. vendas:",
        cashTotalsKeyList(reports.vendas),
        "produtos:",
        cashTotalsKeyList(reports.produtos),
        "os:",
        cashTotalsKeyList(reports.os),
      );
    }
    for (const box of pending) {
      const outcome = await sendAutomaticClaimed(settings, "cash", box.id, periodKey, buildCashCloseMessage(dayKey, box.name, totals), readNow);
      if (outcome === "closed") break;
      if (outcome === "sent") sent += 1;
    }
  }
  return sent;
}

async function sendWeekClose(settings: CellTechSettings, dayKey: string, readNow: () => Date): Promise<AutomaticSend> {
  const live = saoPauloClock(readNow());
  if (!isSaturday(dayKey) || !cellTechAutomaticGroupSendOpen(live)) return "closed";
  const periodKey = `${dayKey}:sem`;
  const sent = await readCellTechAlertIds("week", periodKey);
  if (sent.has("sem")) return "idle";
  const currentBounds = weekBounds(dayKey);
  const previousBounds = previousWeekBounds(dayKey);
  const currentReports = await loadCashMonthReports(settings, currentBounds.from, currentBounds.to);
  const previousReports = await loadCashMonthReports(settings, previousBounds.from, previousBounds.to);
  const current = weekCloseMoney(currentReports.vendas, currentReports.produtos, currentReports.os);
  const previous = weekCloseMoney(previousReports.vendas, previousReports.produtos, previousReports.os);
  const osLeftOut = currentReports.osFailed || previousReports.osFailed;
  return sendAutomaticClaimed(settings, "week", "sem", periodKey, buildWeekCloseMessage(dayKey, current, previous, osLeftOut), readNow);
}

async function sendMonthClose(settings: CellTechSettings, readNow: () => Date): Promise<AutomaticSend> {
  const clock = saoPauloClock(readNow());
  const periodKey = monthClosePeriodKey(clock.dayKey);
  const alreadySent = (await readCellTechAlertIds("month", periodKey)).has("mes");
  if (!monthCloseShouldSend(clock, alreadySent)) return alreadySent ? "idle" : "closed";
  const closedKey = previousMonthKey(clock.dayKey);
  const priorKey = previousMonthKey(`${closedKey}-01`);
  const body = await loadGestaoDre(settings, priorKey, closedKey);
  return deliverMonthClose({
    clock,
    alreadySent,
    body,
    windowOpen: () => cellTechAutomaticGroupSendOpen(saoPauloClock(readNow())),
    prepareTransport: () => assertCellTechTransport(settings),
    claim: (key) => claimCellTechAlert("month", "mes", key),
    release: (id) => releaseCellTechAlert(id),
    send: async (message) => {
      await postCellTech(settings.webhookUrl, "month", message);
    },
  });
}

const EMPTY_TICK = { noticesSent: 0, dailySent: false, monthlySent: false, cashSent: 0, queueSent: false, stalledSent: false };

async function syncSituationSince(orders: CellTechOrder[], today: string): Promise<Map<string, string>> {
  const openIds = orders.filter((order) => !order.finished && !/cancel/i.test(order.situationName)).map((order) => order.id);
  const previous = await readCellTechSituationState(openIds);
  const plan = planCellTechSituationState(orders, previous, today);
  await writeCellTechSituationState(plan.writes);
  return plan.sinceByOs;
}

export async function runCellTechTick(
  now = new Date(),
  readNow: () => Date = () => new Date(),
): Promise<{ noticesSent: number; dailySent: boolean; monthlySent: boolean; cashSent: number; queueSent: boolean; stalledSent: boolean }> {
  const settings = await readCellTechSettings();
  const channel = await cellTechChannel();
  const ready = Boolean(settings.alertsEnabled && settings.accessToken && settings.secretAccessToken)
    && (channel === "n8n" ? Boolean(settings.webhookUrl) : true);
  if (!ready) return EMPTY_TICK;
  if (channel === "direto") {
    const { zapiCredentials } = await import("./zapi-client");
    if (!zapiCredentials("celltech")) {
      console.warn(CELL_TECH_ZAPI_MISSING_LOG);
      recordCellTechWhatsappOutcome("falhou", CELL_TECH_ZAPI_MISSING_MESSAGE);
      return EMPTY_TICK;
    }
  }
  const clock = saoPauloClock(now);
  const loaded = await snapshotOrders(settings, false, clock);
  let sinceByOs = new Map<string, string>();
  try {
    sinceByOs = await syncSituationSince(loaded.orders, clock.dayKey);
  } catch (error) {
    console.error("[Cell Tech] situação:", error instanceof Error ? error.message : error);
  }
  const sent = await readSentCellTechAlerts();
  let queueSent = false;
  let stalledSent = false;
  const windowNow = () => saoPauloClock(readNow());
  if (cellTechQueueDue(windowNow(), false)) {
    try {
      const queued = await readCellTechAlertIds("queue", clock.dayKey);
      const openCount = loaded.orders.filter((order) => !order.finished && !/cancel/i.test(order.situationName)).length;
      if (!queued.has(CELL_TECH_QUEUE_SLOT) && openCount > 0) {
        queueSent = (await sendAutomaticClaimed(
          settings,
          "queue",
          CELL_TECH_QUEUE_SLOT,
          clock.dayKey,
          buildCellTechQueueMessage(loaded.orders, clock),
          readNow,
        )) === "sent";
      }
    } catch (error) {
      console.error("[Cell Tech] fila:", error instanceof Error ? error.message : error);
    }
  }
  if (cellTechStalledDue(windowNow(), false)) {
    try {
      const parked = await readCellTechAlertIds("stalled", clock.dayKey);
      if (!parked.has(CELL_TECH_STALLED_SLOT)) {
        const stalled = selectStalledOrders(loaded.orders, clock, {
          minDays: settings.stalledMinDays,
          situationIds: settings.stalledSituationIds,
          sinceByOs,
          sentByOs: sent,
        });
        if (stalled.length > 0) {
          stalledSent = (await sendAutomaticClaimed(
            settings,
            "stalled",
            CELL_TECH_STALLED_SLOT,
            clock.dayKey,
            buildCellTechStalledMessage(stalled, clock),
            readNow,
          )) === "sent";
        }
      }
    } catch (error) {
      console.error("[Cell Tech] OS parada:", error instanceof Error ? error.message : error);
    }
  }
  let noticesSent = 0;
  let noticesClosed = false;
  for (const order of loaded.orders) {
    if (noticesSent >= ALERT_CAP || noticesClosed) break;
    if (!cellTechAutomaticGroupSendOpen(saoPauloClock(readNow()))) break;
    const flags = sent.get(order.id) ?? { created: false, deadline: false, finished: false };
    for (const kind of openAlerts(order, clock, flags)) {
      if (noticesSent >= ALERT_CAP) break;
      try {
        const messageOrder = kind === "finished" ? await finishedOrderWithMoney(settings, order) : order;
        const outcome = await sendAutomaticClaimed(
          settings,
          kind,
          order.id,
          kind === "reminder" ? clock.dayKey : "once",
          alertMessage(kind, messageOrder),
          readNow,
        );
        if (outcome === "closed") {
          noticesClosed = true;
          break;
        }
        if (outcome === "sent") noticesSent += 1;
      } catch (error) {
        console.error("[Cell Tech] aviso:", error instanceof Error ? error.message : error);
        break;
      }
    }
  }
  let dailySent = false;
  let monthlySent = false;
  if (reportWindowOpen(clock) && cellTechAutomaticGroupSendOpen(saoPauloClock(readNow()))) {
    try {
      dailySent = (await sendAutomaticClaimed(settings, "daily", "", `${clock.dayKey}:visual`, buildDailyReport(loaded.orders, clock), readNow)) === "sent";
    } catch (error) {
      console.error("[Cell Tech] relatório diário:", error instanceof Error ? error.message : error);
    }
    if (clock.day === 1 && cellTechAutomaticGroupSendOpen(saoPauloClock(readNow()))) {
      try {
        monthlySent = (await sendAutomaticClaimed(settings, "monthly", "", `${monthKey(clock.dayKey)}:visual`, buildMonthlyReport(loaded.orders, clock), readNow)) === "sent";
      } catch (error) {
        console.error("[Cell Tech] relatório mensal:", error instanceof Error ? error.message : error);
      }
    }
  }
  let cashSent = 0;
  try {
    cashSent = await sendCashCloses(settings, clock.dayKey, readNow);
  } catch (error) {
    console.error("[Cell Tech] caixa:", error instanceof Error ? error.message : error);
  }
  const live = saoPauloClock(readNow());
  try {
    if (isSaturday(live.dayKey) && cellTechAutomaticGroupSendOpen(live)) {
      const weekSent = (await readCellTechAlertIds("week", `${live.dayKey}:sem`)).has("sem");
      if (cellTechAutomaticCloses({ clock: live, monthSent: true, weekSent }).week) {
        const posted = await sendWeekClose(settings, live.dayKey, readNow);
        if (posted === "sent") cashSent += 1;
      }
    }
  } catch (error) {
    console.error("[Cell Tech] semana:", error instanceof Error ? error.message : error);
  }
  try {
    if (monthCloseDue(live)) {
      const monthSent = (await readCellTechAlertIds("month", monthClosePeriodKey(live.dayKey))).has("mes");
      if (cellTechAutomaticCloses({ clock: live, monthSent, weekSent: true }).month) {
        const posted = await sendMonthClose(settings, readNow);
        if (posted === "sent") cashSent += 1;
      }
    }
  } catch (error) {
    console.error("[Cell Tech] mês:", error instanceof Error ? error.message : error);
  }
  return { noticesSent, dailySent, monthlySent, cashSent, queueSent, stalledSent };
}

export { GestaoClickError };
