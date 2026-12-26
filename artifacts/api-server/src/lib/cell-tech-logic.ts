/** Regras da aba Cell Tech. Não lê pedido, PIX nem frete da loja. */

export type CellTechTone = "green" | "yellow" | "red" | "gray";

export type CellTechClock = {
  dayKey: string;
  year: number;
  month: number;
  day: number;
  minutes: number;
};

export type CellTechMoment = {
  dayKey: string;
  /** Minutos desde meia-noite. Null = a data veio sem hora. */
  minutes: number | null;
};

export type CellTechOrder = {
  id: string;
  code: string;
  clientName: string;
  technicianId: string;
  technicianName: string;
  situationId: string;
  situationName: string;
  priority: string;
  services: string[];
  equipment: string;
  entryDay: string | null;
  deadlineDay: string | null;
  finishedDay: string | null;
  /** Dia de `modificado_em` / `data_modificacao`. Null = o Gestão Click não mandou. */
  changedDay: string | null;
  deadlineLabel: string;
  finished: boolean;
  /** Custo das peças. Null = o Gestão Click não mandou o custo. */
  partsCost: number | null;
  /** Valor cobrado menos o custo das peças. */
  profit: number | null;
  working: boolean;
  tone: CellTechTone;
  overdue: boolean;
  dueToday: boolean;
  statusLabel: string;
};

export type CellTechFlags = {
  doneSituationIds: string[];
  workingSituationIds: string[];
};

export type CellTechListQuery = {
  technicianId?: string;
  client?: string;
  service?: string;
  dateFrom?: string;
  dateTo?: string;
  scope?: "open" | "done" | "all";
};

const DONE_NAME = /finaliz|conclu|entregue|cancel|baixad|concretiz|\bsem\s+reparo\b/i;

/** "SEM REPARO" fecha a OS, mas não é serviço feito: não sai aviso de OS concretizada. */
export function situationIsNoRepair(name: string): boolean {
  return /\bsem\s+reparo\b/i.test(name.trim());
}

/** "SEM REPARO" não é técnico trabalhando. "EM REPARO" e "EM ANDAMENTO" são. */
export function situationIsWorking(name: string): boolean {
  const text = name.trim();
  if (!text || /\bsem\s+reparo\b/i.test(text)) return false;
  return /execu[cç][aã]o|\bandamento\b|\bbancada\b|\bfazendo\b|\breparo\b/i.test(text);
}
const EMPTY_DATE = /^(0{4}-0{2}-0{2}|0{2}\/0{2}\/0{4})/;

export function saoPauloClock(now = new Date()): CellTechClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value || "";
  const hour = Number(pick("hour"));
  const minute = Number(pick("minute"));
  return {
    dayKey: `${pick("year")}-${pick("month")}-${pick("day")}`,
    year: Number(pick("year")),
    month: Number(pick("month")),
    day: Number(pick("day")),
    minutes: (hour === 24 ? 0 : hour) * 60 + minute,
  };
}

export function addDays(dayKey: string, delta: number): string {
  const [year, month, day] = dayKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + delta);
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function monthKey(dayKey: string): string {
  return dayKey.slice(0, 7);
}

export function previousMonthKey(dayKey: string): string {
  const [year, month] = dayKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 2, 1));
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function formatDay(dayKey: string | null): string {
  if (!dayKey || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return "";
  const [year, month, day] = dayKey.split("-");
  return `${day}/${month}/${year}`;
}

export function formatMonth(key: string): string {
  const [year, month] = key.split("-");
  const names = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
  const index = Number(month) - 1;
  return names[index] ? `${names[index]} de ${year}` : key;
}

export function parseGestaoMoment(raw: unknown, timeRaw?: unknown, nested = false): CellTechMoment | null {
  const record = nested ? null : asRecord(raw);
  if (record) {
    return parseGestaoMoment(
      record.data ?? record.date ?? record.previsao_entrega ?? record.data_saida,
      timeRaw ?? record.hora ?? record.hora_saida,
      true,
    );
  }
  const text = String(raw ?? "").trim();
  if (!text || EMPTY_DATE.test(text)) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(text);
  const br = /^(\d{2})\/(\d{2})\/(\d{4})(?:[ T](\d{2}):(\d{2}))?/.exec(text);
  let dayKey = "";
  let minutes: number | null = null;
  if (iso) {
    dayKey = `${iso[1]}-${iso[2]}-${iso[3]}`;
    if (iso[4]) minutes = Number(iso[4]) * 60 + Number(iso[5]);
  } else if (br) {
    dayKey = `${br[3]}-${br[2]}-${br[1]}`;
    if (br[4]) minutes = Number(br[4]) * 60 + Number(br[5]);
  } else {
    return null;
  }
  if (minutes == null) {
    const clock = String(timeRaw ?? "").trim();
    const hm = /^(\d{2}):(\d{2})/.exec(clock);
    if (hm) minutes = Number(hm[1]) * 60 + Number(hm[2]);
  }
  return { dayKey, minutes };
}

export function normalizeCellTechWebhookUrl(raw: string | null | undefined): string {
  const value = String(raw || "").trim();
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return "";
    return url.toString();
  } catch {
    return "";
  }
}

const REPORT_AT = 8 * 60 + 30;

/** Abertura padrão do grupo. Não havia hora de início para o lembrete; 08:00 fecha a madrugada. */
export const CELL_TECH_GROUP_SEND_FROM_MINUTES_DEFAULT = 8 * 60;

/** 19:00 em America/Sao_Paulo. O minuto 19:00 já está fora: o envio automático não começa. */
export const CELL_TECH_GROUP_SEND_UNTIL_MINUTES = 19 * 60;

/** Quantas OS cada técnico mostra na fila da manhã. O restante vira "+ N no painel". */
export const CELL_TECH_QUEUE_LIMIT = 5;

/** Dias na mesma situação para a OS entrar em "OS parada". */
export const CELL_TECH_STALLED_DAYS_DEFAULT = 3;

/** Uma linha por dia na fila. A chave única fica (kind queue, este id, o dia). */
export const CELL_TECH_QUEUE_SLOT = "fila";

/** Uma linha por dia na OS parada. A chave única fica (kind stalled, este id, o dia). */
export const CELL_TECH_STALLED_SLOT = "parada";

export function reportWindowOpen(clock: CellTechClock): boolean {
  return clock.minutes >= REPORT_AT && clock.minutes < REPORT_AT + 15;
}

/** `HH:MM` em Brasília. Vazio ou inválido volta para 08:00. Não pode passar das 19:00. */
export function cellTechGroupSendFromMinutes(raw = process.env.CELL_TECH_GROUP_SEND_FROM): number {
  const text = String(raw ?? "").trim();
  if (!text) return CELL_TECH_GROUP_SEND_FROM_MINUTES_DEFAULT;
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!match) return CELL_TECH_GROUP_SEND_FROM_MINUTES_DEFAULT;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return CELL_TECH_GROUP_SEND_FROM_MINUTES_DEFAULT;
  const minutes = hour * 60 + minute;
  if (minutes <= 0 || minutes >= CELL_TECH_GROUP_SEND_UNTIL_MINUTES) return CELL_TECH_GROUP_SEND_FROM_MINUTES_DEFAULT;
  return minutes;
}

/** Aberto das 08:00 inclusive até as 19:00 exclusive, em America/Sao_Paulo. */
export function cellTechAutomaticGroupSendOpen(
  clock: CellTechClock,
  fromMinutes = cellTechGroupSendFromMinutes(),
): boolean {
  return clock.minutes >= fromMinutes && clock.minutes < CELL_TECH_GROUP_SEND_UNTIL_MINUTES;
}

/** Quantas mensagens automáticas podem começar. Para na primeira que cairia às 19:00 ou depois, inclusive retry. */
export function cellTechAutomaticGroupSendCount(clocks: readonly CellTechClock[]): number {
  let count = 0;
  for (const clock of clocks) {
    if (!cellTechAutomaticGroupSendOpen(clock)) break;
    count += 1;
  }
  return count;
}

export function dailyReportDue(clock: CellTechClock, alreadySent: boolean): boolean {
  return !alreadySent && reportWindowOpen(clock);
}

export function monthlyReportDue(clock: CellTechClock, alreadySent: boolean): boolean {
  return !alreadySent && clock.day === 1 && reportWindowOpen(clock);
}

/**
 * Mês fechado no dia 1, dentro da janela das 8h às 19h.
 * Se a API falhar, os dias 2 e 3 continuam verdadeiros, na mesma janela.
 */
export function monthCloseDue(clock: CellTechClock): boolean {
  return clock.day >= 1 && clock.day <= 3 && cellTechAutomaticGroupSendOpen(clock);
}

/** Marca única do mês que fechou. No dia 1 de dezembro de 2026 fica `2026-11:mes`. */
export function monthClosePeriodKey(dayKey: string): string {
  return `${previousMonthKey(dayKey)}:mes`;
}

export function monthCloseShouldSend(clock: CellTechClock, alreadySent: boolean): boolean {
  return monthCloseDue(clock) && !alreadySent;
}

/** Semana no sábado e mês nos dias 1 a 3. Os dois não olham se algum caixa fechou. */
export function cellTechAutomaticCloses(input: {
  clock: CellTechClock;
  monthSent: boolean;
  weekSent: boolean;
}): { week: boolean; month: boolean } {
  return {
    week: isSaturday(input.clock.dayKey) && cellTechAutomaticGroupSendOpen(input.clock) && !input.weekSent,
    month: monthCloseShouldSend(input.clock, input.monthSent),
  };
}

export function isLastDayOfMonth(dayKey: string): boolean {
  const [year, month, day] = dayKey.split("-").map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day === last;
}

export function monthBounds(dayKey: string): { from: string; to: string } {
  const key = monthKey(dayKey);
  const [year, month] = key.split("-").map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: `${key}-01`, to: `${key}-${String(last).padStart(2, "0")}` };
}

export function isSaturday(dayKey: string): boolean {
  const [year, month, day] = dayKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay() === 6;
}

/** Segunda a sábado da semana que termina nesse sábado. */
export function weekBounds(dayKey: string): { from: string; to: string } {
  return { from: addDays(dayKey, -5), to: dayKey };
}

export function previousWeekBounds(dayKey: string): { from: string; to: string } {
  const end = addDays(dayKey, -7);
  return { from: addDays(end, -5), to: end };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function unwrapRows(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) return body.map(asRecord).filter((row): row is Record<string, unknown> => Boolean(row));
  const root = asRecord(body);
  if (!root) return [];
  const buckets = [root.data, root.dados, root.items, root.registros];
  for (const bucket of buckets) {
    if (Array.isArray(bucket)) return bucket.map(asRecord).filter((row): row is Record<string, unknown> => Boolean(row));
    const nested = asRecord(bucket);
    if (!nested) continue;
    for (const key of ["data", "items", "registros", "ordens_servicos"]) {
      if (Array.isArray(nested[key])) {
        return (nested[key] as unknown[]).map(asRecord).filter((row): row is Record<string, unknown> => Boolean(row));
      }
    }
  }
  return [];
}

const TEXT_KEYS = ["nome_servico", "nome", "detalhes", "detalhe", "descricao", "observacao", "defeito", "laudo", "solucao", "name", "titulo", "servico", "produto"];

function textValue(value: unknown, depth = 0): string {
  if (depth > 4 || value == null) return "";
  if (typeof value === "string" || typeof value === "number") {
    const text = String(value).trim();
    if (!text || (text === "0" && depth > 0) || text.toLowerCase() === "null" || text === "[object Object]") return "";
    return text;
  }
  const record = asRecord(value);
  if (!record) return "";
  for (const key of TEXT_KEYS) {
    const found = textValue(record[key], depth + 1);
    if (found) return found;
  }
  return "";
}

function pickText(row: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const found = textValue(row[key]);
    if (found && found !== "[object Object]") return found;
  }
  return "";
}

function nestedName(
  row: Record<string, unknown>,
  nestedKey: string,
  idKeys: string[],
  nameKeys: string[],
): { id: string; name: string } {
  const raw = row[nestedKey];
  const nested = asRecord(raw);
  const stringName = typeof raw === "string" ? raw.trim() : "";
  return {
    id: pickId(row, idKeys) || (nested ? pickId(nested, ["id"]) : ""),
    name: pickText(row, nameKeys) || (stringName && stringName !== "0" ? stringName : "") || (nested ? pickText(nested, ["nome", "name", "descricao"]) : ""),
  };
}

function pickId(row: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return String(value);
    if (typeof value !== "string") continue;
    const text = value.trim();
    if (text && text !== "0" && text.toLowerCase() !== "null") return text;
  }
  return "";
}

function namesFromList(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    const record = asRecord(raw);
    const name = record ? textValue(record) : "";
    return name ? [name] : [];
  }
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const text = item.trim();
      if (text) names.push(text);
      continue;
    }
    const record = asRecord(item);
    if (!record) continue;
    const name = textValue(record);
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function serviceNames(row: Record<string, unknown>): string[] {
  for (const key of ["servicos", "servicos_os", "services", "itens_servicos", "itens"]) {
    const names = namesFromList(row[key]);
    if (names.length > 0) return names;
  }
  const single = pickText(row, ["nome_servico", "servico", "detalhes", "defeito", "defeitos"]);
  return single ? [single] : [];
}

function equipmentLabel(row: Record<string, unknown>): string {
  const list = Array.isArray(row.equipamentos) ? row.equipamentos : [];
  const first = asRecord(list[0]) ?? row;
  return [pickText(first, ["equipamento", "nome_equipamento"]), pickText(first, ["marca"]), pickText(first, ["modelo"])]
    .filter(Boolean)
    .join(" · ");
}

function dayDistance(fromDay: string, toDay: string): number {
  const [fy, fm, fd] = fromDay.split("-").map(Number);
  const [ty, tm, td] = toDay.split("-").map(Number);
  const from = Date.UTC(fy, fm - 1, fd);
  const to = Date.UTC(ty, tm - 1, td);
  return Math.round((to - from) / 86_400_000);
}

function lateLabel(deadline: CellTechMoment, clock: CellTechClock): string {
  const days = dayDistance(deadline.dayKey, clock.dayKey);
  if (days > 0) return days === 1 ? "Atraso de 1 dia" : `Atraso de ${days} dias`;
  if (deadline.minutes == null) return "Atraso";
  const late = clock.minutes - deadline.minutes;
  const hours = Math.floor(late / 60);
  const mins = late % 60;
  if (hours <= 0) return `Atraso de ${mins} min`;
  if (mins <= 0) return `Atraso de ${hours}h`;
  return `Atraso de ${hours}h ${mins}min`;
}

function deadlineLabel(moment: CellTechMoment | null): string {
  if (!moment) return "Sem prazo";
  const day = formatDay(moment.dayKey);
  if (moment.minutes == null) return day;
  const hours = String(Math.floor(moment.minutes / 60)).padStart(2, "0");
  const mins = String(moment.minutes % 60).padStart(2, "0");
  return `${day} ${hours}:${mins}`;
}

const PRODUCT_LISTS = ["produtos", "produtos_os", "pecas", "itens_produtos"];
const SERVICE_LISTS = ["servicos", "servicos_os", "itens_servicos", "services"];
const MIXED_LISTS = ["itens", "items"];

function listRecords(row: Record<string, unknown>, keys: string[]): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const key of keys) {
    const raw = row[key];
    const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const item of items) {
      const record = asRecord(item);
      if (record) records.push(unwrapGestaoLine(record));
    }
  }
  return records;
}

/** A API embrulha o item em `{ produto: ... }` ou `{ servico: ... }`. O formato plano continua valendo. */
export function unwrapGestaoLine(item: Record<string, unknown>): Record<string, unknown> {
  const nested = asRecord(item.produto) ?? asRecord(item.servico) ?? asRecord(item.peca);
  if (!nested) return item;
  return { ...item, ...nested };
}

function isServiceLine(item: Record<string, unknown>): boolean {
  const serviceId = pickId(item, ["servico_id"]);
  const productId = pickId(item, ["produto_id", "variacao_id"]);
  return Boolean(serviceId) && !productId;
}

function lineCost(item: Record<string, unknown>): number | null {
  const total = parseGestaoMoney(item.valor_custo_total ?? item.custo_total);
  if (total != null) return total;
  const unit = parseGestaoMoney(item.valor_custo ?? item.custo ?? item.valor_custo_unitario);
  if (unit == null) return null;
  const qty = parseGestaoMoney(item.quantidade ?? item.qtd) ?? 1;
  return unit * qty;
}

function lineSale(item: Record<string, unknown>): number | null {
  const total = parseGestaoMoney(item.valor_total ?? item.total ?? item.valor_liquido);
  if (total != null) return total;
  const unit = parseGestaoMoney(item.valor_venda ?? item.valor);
  if (unit == null) return null;
  const qty = parseGestaoMoney(item.quantidade ?? item.qtd) ?? 1;
  const discount = parseGestaoMoney(item.desconto_valor ?? item.desconto) ?? 0;
  return qty * unit - discount;
}

/** Custo das peças e lucro da OS. Serviço sem peça fica com custo zero. */
export function cellTechOrderMoney(row: Record<string, unknown>): { partsCost: number | null; profit: number | null } {
  const dedicatedProducts = listRecords(row, PRODUCT_LISTS).filter((item) => !isServiceLine(item));
  const mixed = listRecords(row, MIXED_LISTS);
  const products = dedicatedProducts.length > 0 ? dedicatedProducts : mixed.filter((item) => !isServiceLine(item));
  const listedServices = listRecords(row, SERVICE_LISTS);
  const services = listedServices.length > 0 ? listedServices : mixed.filter((item) => isServiceLine(item));
  let sawCost = false;
  let missingCost = false;
  let cost = 0;
  let lineSaleTotal = 0;
  let sawSale = false;
  for (const item of products) {
    const itemCost = lineCost(item);
    if (itemCost != null) {
      sawCost = true;
      cost += itemCost;
    } else {
      missingCost = true;
    }
    const sale = lineSale(item);
    if (sale != null) {
      sawSale = true;
      lineSaleTotal += sale;
    }
  }
  for (const item of services) {
    const sale = lineSale(item);
    if (sale != null) {
      sawSale = true;
      lineSaleTotal += sale;
    }
  }
  const header = parseGestaoMoney(row.valor_liquido ?? row.valor_total ?? row.total);
  const revenue = header ?? (sawSale ? lineSaleTotal : null);
  const serviceHasPrice = services.some((item) => lineSale(item) != null);
  if (!sawCost && products.length > 0) {
    const headerCost = parseGestaoMoney(row.valor_custo ?? row.custo_total ?? row.custo);
    if (headerCost != null) {
      sawCost = true;
      missingCost = false;
      cost = headerCost;
    }
  }
  const partsCost = products.length > 0
    ? (!missingCost && sawCost ? cost : null)
    : (revenue != null || serviceHasPrice ? 0 : null);
  const profit = partsCost != null && revenue != null ? revenue - partsCost : null;
  return { partsCost, profit };
}

export function parseCellTechOrder(
  row: Record<string, unknown>,
  flags: CellTechFlags,
  clock: CellTechClock,
): CellTechOrder | null {
  const id = pickId(row, ["id", "ordem_servico_id"]);
  if (!id) return null;
  const situation = nestedName(row, "situacao", ["situacao_id"], ["nome_situacao", "situacao_nome"]);
  const technician = nestedName(row, "tecnico", ["tecnico_id", "funcionario_id"], ["nome_tecnico", "tecnico_nome", "nome_funcionario"]);
  const situationId = situation.id;
  const situationName = situation.name;
  const finishedAt = parseGestaoMoment(row.data_conclusao ?? row.data_finalizacao, row.hora_conclusao);
  const updatedAt = parseGestaoMoment(
    row.modificado_em ?? row.data_modificacao ?? row.data_alteracao ?? row.atualizado_em ?? row.data_atualizacao ?? row.updated_at,
    row.hora_modificacao,
  );
  /** Data de conclusão, situação marcada ou nome fechado. A lista do admin soma, não substitui o nome. */
  const markedDone = situationId !== "" && flags.doneSituationIds.includes(situationId);
  const finished = Boolean(finishedAt) || markedDone || DONE_NAME.test(situationName);
  const workingConfigured = flags.workingSituationIds.length > 0;
  const working = !finished && (
    workingConfigured
      ? flags.workingSituationIds.includes(situationId)
      : situationIsWorking(situationName)
  );
  const deadline = parseGestaoMoment(
    row.previsao_entrega ?? row.data_saida ?? row.previsao_termino ?? row.data_previsao ?? row.prazo,
    row.hora_previsao ?? row.hora_saida ?? row.hora_previsao_entrega,
  );
  const entry = parseGestaoMoment(row.data_entrada ?? row.data ?? row.cadastrado_em, row.hora_entrada);

  let tone: CellTechTone = "gray";
  let overdue = false;
  let dueToday = false;
  let statusLabel = "Sem prazo";
  if (finished) {
    tone = "green";
    statusLabel = "Finalizada";
  } else if (!deadline) {
    tone = "gray";
    statusLabel = "Sem prazo";
  } else if (deadline.dayKey > clock.dayKey) {
    tone = "green";
    statusLabel = "No prazo";
  } else if (deadline.dayKey === clock.dayKey) {
    dueToday = true;
    if (deadline.minutes != null && clock.minutes > deadline.minutes) {
      tone = "red";
      overdue = true;
      statusLabel = lateLabel(deadline, clock);
    } else {
      tone = "yellow";
      statusLabel = "Vence hoje";
    }
  } else {
    tone = "red";
    overdue = true;
    dueToday = false;
    statusLabel = lateLabel(deadline, clock);
  }

  const services = serviceNames(row);
  const money = cellTechOrderMoney(row);
  return {
    id,
    code: pickText(row, ["codigo", "numero"]) || id,
    clientName: pickText(row, ["nome_cliente", "cliente_nome", "nome_cliente_os"]) || "Cliente",
    technicianId: technician.id,
    technicianName: technician.name || "Sem técnico",
    situationId,
    situationName: situationName || "Sem situação",
    priority: pickText(row, ["prioridade"]),
    services,
    equipment: equipmentLabel(row),
    entryDay: entry?.dayKey ?? null,
    deadlineDay: deadline?.dayKey ?? null,
    finishedDay: finished ? (finishedAt?.dayKey ?? updatedAt?.dayKey ?? null) : null,
    changedDay: updatedAt?.dayKey ?? null,
    deadlineLabel: deadlineLabel(deadline),
    finished,
    partsCost: money.partsCost,
    profit: money.profit,
    working,
    tone,
    overdue,
    dueToday,
    statusLabel,
  };
}

export function filterCellTechOrders(orders: CellTechOrder[], query: CellTechListQuery): CellTechOrder[] {
  const technicianId = String(query.technicianId || "").trim();
  const client = String(query.client || "").trim().toLocaleLowerCase("pt-BR");
  const service = String(query.service || "").trim().toLocaleLowerCase("pt-BR");
  const dateFrom = String(query.dateFrom || "").trim();
  const dateTo = String(query.dateTo || "").trim();
  const scope = query.scope || "open";
  return orders.filter((order) => {
    if (scope === "open" && order.finished) return false;
    if (scope === "done" && !order.finished) return false;
    if (technicianId && order.technicianId !== technicianId) return false;
    if (client && !order.clientName.toLocaleLowerCase("pt-BR").includes(client)) return false;
    if (service && !order.services.some((name) => name.toLocaleLowerCase("pt-BR").includes(service)) && !order.equipment.toLocaleLowerCase("pt-BR").includes(service)) {
      return false;
    }
    if (dateFrom || dateTo) {
      const day = order.entryDay || order.deadlineDay;
      if (!day) return false;
      if (dateFrom && day < dateFrom) return false;
      if (dateTo && day > dateTo) return false;
    }
    return true;
  });
}

export function cellTechCounts(orders: CellTechOrder[]) {
  return {
    open: orders.filter((order) => !order.finished).length,
    overdue: orders.filter((order) => order.overdue).length,
    dueToday: orders.filter((order) => order.dueToday && !order.overdue && !order.finished).length,
    noDeadline: orders.filter((order) => !order.finished && order.tone === "gray").length,
    working: orders.filter((order) => order.working).length,
    done: orders.filter((order) => order.finished).length,
  };
}

const REPORT_LIMIT = 8;

function prettyText(value: string): string {
  const titled = value
    .toLocaleLowerCase("pt-BR")
    .replace(/(^|[\s(/-])(\p{L})/gu, (_match, sep: string, letter: string) => `${sep}${letter.toLocaleUpperCase("pt-BR")}`);
  return titled.replace(/\s(De|Da|Do|Das|Dos|E)\s/g, (word) => word.toLocaleLowerCase("pt-BR"));
}

function serviceLabel(order: CellTechOrder): string {
  const raw = order.services.join(", ") || order.equipment || "Serviço não informado";
  return prettyText(raw);
}

function card(order: CellTechOrder): string {
  const deadline = order.deadlineLabel === "Sem prazo" ? "⚠️ Sem prazo" : `📅 ${order.deadlineLabel}`;
  return [
    `📱 *OS ${order.code}* · ${prettyText(order.clientName)}`,
    `🔧 ${serviceLabel(order)} · 👨‍🔧 ${prettyText(order.technicianName)} · ${deadline}`,
  ].join("\n");
}

function block(emoji: string, title: string, orders: CellTechOrder[]): string[] {
  const shown = orders.slice(0, REPORT_LIMIT).map(card);
  const extra = orders.length - shown.length;
  const lines = [`${emoji} *${title}* · ${orders.length}`, ...(shown.length ? shown : ["• Nenhuma"])];
  if (extra > 0) lines.push(`📌 + ${extra} no painel da Cell Tech`);
  return lines;
}

export type CellTechAlertKind = "created" | "deadline" | "reminder" | "finished";

/** Quais avisos desta OS saem agora. O de atraso sai uma vez. O lembrete só nos dias seguintes. A baixa de hoje avisa o grupo uma vez. */
export function openAlerts(
  order: CellTechOrder,
  clock: CellTechClock,
  sent: { created: boolean; deadline: boolean; finished?: boolean },
): CellTechAlertKind[] {
  if (order.finished) {
    if (situationIsNoRepair(order.situationName)) return [];
    if (!sent.finished && order.finishedDay === clock.dayKey) return ["finished"];
    return [];
  }
  const alerts: CellTechAlertKind[] = [];
  if (!sent.created && order.entryDay === clock.dayKey) alerts.push("created");
  if (!order.overdue || !order.deadlineDay) return alerts;
  if (!sent.deadline) {
    alerts.push("deadline");
    return alerts;
  }
  if (order.deadlineDay < clock.dayKey) alerts.push("reminder");
  return alerts;
}

export function buildCreatedMessage(order: CellTechOrder): string {
  return ["🆕 *OS cadastrada*", "", card(order)].join("\n");
}

export function buildDeadlineMissedMessage(order: CellTechOrder): string {
  return [
    "⏰ *Prazo não cumprido*",
    "",
    card(order),
    "",
    "⚠️ O serviço ainda não foi feito.",
  ].join("\n");
}

export function buildNextDayReminder(order: CellTechOrder): string {
  return [
    "🔔 *Lembrete*",
    "",
    card(order),
    "",
    "📌 O serviço de ontem não saiu. Se organizem para ficar pronto hoje.",
  ].join("\n");
}

/** Fila e OS parada saem no primeiro ciclo aberto do dia. 19:00 já não entra. */
export function cellTechMorningDigestDue(
  clock: CellTechClock,
  alreadySent: boolean,
  fromMinutes = cellTechGroupSendFromMinutes(),
): boolean {
  return !alreadySent && cellTechAutomaticGroupSendOpen(clock, fromMinutes);
}

export function cellTechQueueDue(
  clock: CellTechClock,
  alreadySent: boolean,
  fromMinutes = cellTechGroupSendFromMinutes(),
): boolean {
  return cellTechMorningDigestDue(clock, alreadySent, fromMinutes);
}

export function cellTechStalledDue(
  clock: CellTechClock,
  alreadySent: boolean,
  fromMinutes = cellTechGroupSendFromMinutes(),
): boolean {
  return cellTechMorningDigestDue(clock, alreadySent, fromMinutes);
}

/** Inteiro de 1 a 365. Vazio ou inválido volta para 3. */
export function cellTechStalledMinDays(raw: unknown): number {
  const text = String(raw ?? "").trim();
  if (!text) return CELL_TECH_STALLED_DAYS_DEFAULT;
  const days = Number(text);
  if (!Number.isInteger(days) || days < 1 || days > 365) return CELL_TECH_STALLED_DAYS_DEFAULT;
  return days;
}

function cellTechOrderIsOpen(order: CellTechOrder): boolean {
  if (order.finished) return false;
  if (/cancel/i.test(order.situationName)) return false;
  return true;
}

function cellTechQueueTechnicianKey(order: CellTechOrder): string {
  const name = order.technicianName.trim();
  if (!order.technicianId.trim() || !name || name.toLocaleLowerCase("pt-BR") === "sem técnico") return "";
  return order.technicianId;
}

function queueRank(order: CellTechOrder): number {
  if (order.overdue) return 0;
  if (order.dueToday) return 1;
  return 2;
}

function compareQueue(a: CellTechOrder, b: CellTechOrder): number {
  const rank = queueRank(a) - queueRank(b);
  if (rank !== 0) return rank;
  const aDay = a.deadlineDay || "9999-99-99";
  const bDay = b.deadlineDay || "9999-99-99";
  if (aDay !== bDay) return aDay < bDay ? -1 : 1;
  return a.code.localeCompare(b.code, "pt-BR");
}

function queueOsLines(order: CellTechOrder): string[] {
  const mark = order.overdue ? "⚠️ " : "";
  const prazo = !order.deadlineDay || order.deadlineLabel === "Sem prazo" ? "Sem prazo" : `📅 ${order.deadlineLabel}`;
  return [
    `${mark}📱 *OS ${order.code}* · ${prettyText(order.clientName)}`,
    `🔧 ${serviceLabel(order)} · ${prazo}`,
  ];
}

export function buildCellTechQueueMessage(orders: CellTechOrder[], clock: CellTechClock): string {
  const groups = new Map<string, CellTechOrder[]>();
  for (const order of orders) {
    if (!cellTechOrderIsOpen(order)) continue;
    const key = cellTechQueueTechnicianKey(order);
    const list = groups.get(key);
    if (list) list.push(order);
    else groups.set(key, [order]);
  }
  const keys = [...groups.keys()].sort((a, b) => {
    if (a === "") return 1;
    if (b === "") return -1;
    const aName = prettyText(groups.get(a)?.[0]?.technicianName || "");
    const bName = prettyText(groups.get(b)?.[0]?.technicianName || "");
    return aName.localeCompare(bName, "pt-BR");
  });
  const lines = ["🛠️ *Fila da Cell Tech*", `📅 ${formatDay(clock.dayKey)}`];
  if (keys.length === 0) {
    lines.push("", "Nenhuma OS aberta.");
    return lines.join("\n");
  }
  for (const key of keys) {
    const list = groups.get(key) || [];
    list.sort(compareQueue);
    const name = key === "" ? "Sem técnico" : prettyText(list[0]?.technicianName || "Sem técnico");
    const shown = list.slice(0, CELL_TECH_QUEUE_LIMIT);
    const extra = list.length - shown.length;
    lines.push("", `👨‍🔧 *${name}* · ${list.length} ${list.length === 1 ? "aberta" : "abertas"}`);
    for (const order of shown) lines.push(...queueOsLines(order));
    if (extra > 0) lines.push(`📌 + ${extra} no painel`);
  }
  return lines.join("\n");
}

export function cellTechSituationKey(order: Pick<CellTechOrder, "situationId" | "situationName">): string {
  return order.situationId.trim() || order.situationName.trim() || "sem-situacao";
}

export type CellTechSituationSince = {
  situationKey: string;
  sinceDay: string;
};

/** Aberta nova ou com situação trocada começa hoje. A mesma situação guarda o dia antigo. */
export function planCellTechSituationState(
  orders: readonly CellTechOrder[],
  previous: ReadonlyMap<string, CellTechSituationSince>,
  today: string,
): { sinceByOs: Map<string, string>; writes: Array<{ osId: string; situationKey: string; sinceDay: string }> } {
  const sinceByOs = new Map<string, string>();
  const writes: Array<{ osId: string; situationKey: string; sinceDay: string }> = [];
  for (const order of orders) {
    if (!cellTechOrderIsOpen(order)) continue;
    const situationKey = cellTechSituationKey(order);
    const prior = previous.get(order.id);
    if (prior && prior.situationKey === situationKey) {
      sinceByOs.set(order.id, prior.sinceDay);
      continue;
    }
    sinceByOs.set(order.id, today);
    writes.push({ osId: order.id, situationKey, sinceDay: today });
  }
  return { sinceByOs, writes };
}

/**
 * A OS já entrou no lembrete diário de prazo estourado.
 * Isso acontece no dia seguinte ao aviso único de prazo, e continua enquanto o prazo seguir para trás.
 * Nesse estado ela não entra na OS parada.
 */
export function cellTechOnReminderTrack(
  order: CellTechOrder,
  clock: CellTechClock,
  sent: { created: boolean; deadline: boolean; finished?: boolean },
): boolean {
  return openAlerts(order, clock, sent).includes("reminder");
}

export type CellTechStalledItem = {
  order: CellTechOrder;
  days: number;
};

export function selectStalledOrders(
  orders: readonly CellTechOrder[],
  clock: CellTechClock,
  input: {
    minDays: number;
    situationIds: readonly string[];
    sinceByOs: ReadonlyMap<string, string>;
    sentByOs: ReadonlyMap<string, { created: boolean; deadline: boolean; finished?: boolean }>;
  },
): CellTechStalledItem[] {
  const allowed = new Set(input.situationIds.map((id) => id.trim()).filter(Boolean));
  const items: CellTechStalledItem[] = [];
  for (const order of orders) {
    if (!cellTechOrderIsOpen(order)) continue;
    if (allowed.size > 0 && !allowed.has(order.situationId)) continue;
    const sent = input.sentByOs.get(order.id) ?? { created: false, deadline: false };
    if (cellTechOnReminderTrack(order, clock, sent)) continue;
    const since = order.changedDay || input.sinceByOs.get(order.id) || "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) continue;
    const days = dayDistance(since, clock.dayKey);
    if (days < input.minDays) continue;
    items.push({ order, days });
  }
  items.sort((a, b) => b.days - a.days || a.order.code.localeCompare(b.order.code, "pt-BR"));
  return items;
}

export function buildCellTechStalledMessage(items: readonly CellTechStalledItem[], clock: CellTechClock): string {
  const lines = ["⏳ *OS parada*", `📅 ${formatDay(clock.dayKey)}`];
  for (const item of items) {
    const order = item.order;
    const technician = cellTechQueueTechnicianKey(order) === "" ? "Sem técnico" : prettyText(order.technicianName);
    const situation = prettyText(order.situationName) || "Sem situação";
    const unit = item.days === 1 ? "dia" : "dias";
    lines.push(
      "",
      `📱 *OS ${order.code}* · ${prettyText(order.clientName)}`,
      `🔧 ${serviceLabel(order)} · 👨‍🔧 ${technician}`,
      `📌 Está em *${situation}* há ${item.days} ${unit}.`,
    );
  }
  return lines.join("\n");
}

export function buildFinishedMessage(order: CellTechOrder): string {
  const cancelled = /cancel/i.test(order.situationName);
  const lines = [cancelled ? "🚫 *OS cancelada*" : "✅ *OS concretizada*", "", card(order)];
  if (!cancelled) {
    lines.push("", moneyLine("Custo das peças", order.partsCost, "não veio"), moneyLine("Lucro da OS", order.profit, "não veio"));
  }
  return lines.join("\n");
}

export function buildOverdueMessage(order: CellTechOrder): string {
  return buildDeadlineMissedMessage(order);
}

export function buildDailyReport(orders: CellTechOrder[], clock: CellTechClock): string {
  const yesterday = addDays(clock.dayKey, -1);
  const dueToday = orders.filter((order) => !order.finished && order.dueToday && !order.overdue);
  const overdue = orders.filter((order) => order.overdue);
  const finishedRecent = orders.filter((order) =>
    reportableDone(order) && (order.finishedDay === yesterday || order.finishedDay === clock.dayKey));
  return [
    "📊 *Cell Tech*",
    `Relatório de *${formatDay(clock.dayKey)}*`,
    "",
    ...block("🟡", "Para fechar hoje", dueToday),
    "",
    ...block("🔴", "Atrasadas", overdue),
    "",
    ...block("✅", "Finalizadas desde ontem", finishedRecent),
  ].join("\n");
}

/** SEM REPARO fecha a OS, mas não é serviço feito: fica fora da contagem dos relatórios. */
function reportableDone(order: CellTechOrder): boolean {
  return !situationIsNoRepair(order.situationName);
}

function finishedInMonth(order: CellTechOrder, key: string): boolean {
  return reportableDone(order) && Boolean(order.finishedDay && monthKey(order.finishedDay) === key);
}

export function buildMonthlyReport(orders: CellTechOrder[], clock: CellTechClock): string {
  const previous = previousMonthKey(clock.dayKey);
  const current = monthKey(clock.dayKey);
  const donePrevious = orders.filter((order) => finishedInMonth(order, previous));
  const doneCurrent = orders.filter((order) => finishedInMonth(order, current));
  const doneUndated = orders.filter((order) => reportableDone(order) && order.finished && !order.finishedDay);
  const open = orders.filter((order) => !order.finished);
  return [
    "📊 *Cell Tech*",
    `Relatório de *${formatMonth(previous)}*`,
    "",
    ...block("✅", `Feitas em ${formatMonth(previous)}`, donePrevious),
    "",
    ...block("🟡", "Ainda abertas", open),
    "",
    ...block("✅", `Feitas em ${formatMonth(current)}`, doneCurrent),
    ...(doneUndated.length > 0 ? ["", ...block("📎", "Finalizadas sem data da baixa", doneUndated)] : []),
  ].join("\n");
}

export function cellTechWebhookBody(kind: string, message: string) {
  return { source: "cell-tech", kind, message, text: message };
}

/** 2xx grava a marca. 409 (n8n bloqueou fora da janela) e o resto não. */
export function cellTechWebhookAccepted(status: number): boolean {
  return status >= 200 && status < 300;
}

export type CellTechCashBox = {
  id: string;
  name: string;
};

export type CellTechCashTotals = {
  sales: number | null;
  salesProfit: number | null;
  osSales: number | null;
  osProfit: number | null;
  daySales: number | null;
  costs: number | null;
  fees: number | null;
  expenses: number | null;
  grossProfit: number | null;
  netProfit: number | null;
  feesKnown: boolean;
  expensesKnown: boolean;
  incomplete: boolean;
};

export type CellTechCashDayInput = {
  dayKey?: string;
  vendas: unknown;
  produtos: unknown;
  os: unknown;
  osSaida?: unknown;
  osLista?: unknown;
  osDetalhes?: unknown;
  recebimentos?: unknown;
  pagamentos?: unknown;
  recebimentosOk?: boolean;
  pagamentosOk?: boolean;
  vendasOk?: boolean;
  osListaOk?: boolean;
  osOk?: boolean;
  doneSituationIds?: readonly string[];
};

/** Número do Gestão Click: ponto decimal, ou milhar com vírgula. */
export function parseGestaoMoney(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const text = String(value ?? "").replace(/r\$/gi, "").trim();
  if (!text) return null;
  const normalized = text.includes(",") ? text.replace(/\./g, "").replace(",", ".") : text;
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : null;
}

function moneyFrom(record: Record<string, unknown> | null, keys: string[]): number | null {
  if (!record) return null;
  for (const key of keys) {
    if (!(key in record)) continue;
    const amount = parseGestaoMoney(record[key]);
    if (amount != null) return amount;
  }
  return null;
}

function totalsFromCards(value: unknown): Record<string, unknown> | null {
  if (!Array.isArray(value)) return null;
  const bucket: Record<string, unknown> = {};
  for (const item of value) {
    const card = asRecord(item);
    if (!card) continue;
    const name = String(card.nome ?? card.name ?? card.titulo ?? card.label ?? "").trim().toLowerCase();
    const amount = card.valor ?? card.total ?? card.value;
    if (!name || amount == null) continue;
    if (/lucro/.test(name) && !/medio|percent|porcent|margem/.test(name)) bucket.lucro = amount;
    else if (/custo/.test(name) && !/medio|unit/.test(name)) bucket.custo_total = amount;
    else if (/venda|fatur|valor total|^total$/.test(name)) bucket.valor_total = amount;
  }
  return Object.keys(bucket).length > 0 ? bucket : null;
}

function totalsBucket(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  const data = asRecord(root.data);
  const meta = asRecord(root.meta);
  for (const source of [root, data, meta]) {
    if (!source) continue;
    for (const key of ["totais", "totals", "resumo", "cards", "totalizadores", "somatorios"]) {
      const bucket = asRecord(source[key]);
      if (bucket) return bucket;
      const cards = totalsFromCards(source[key]);
      if (cards) return cards;
    }
  }
  return null;
}

const SALES_KEYS = ["valor_total", "total_vendas", "faturamento", "total", "valor"];
const PROFIT_KEYS = ["lucro_liquido", "lucro_total", "total_lucro", "lucro", "lucro_bruto", "valor_lucro"];
const COST_KEYS = ["custo_total", "total_custo", "valor_custo_total", "valor_custo", "custo"];

function moneyMatching(record: Record<string, unknown> | null, include: RegExp, exclude: RegExp): number | null {
  if (!record) return null;
  for (const [key, value] of Object.entries(record)) {
    if (!include.test(key) || exclude.test(key)) continue;
    const amount = parseGestaoMoney(value);
    if (amount != null) return amount;
  }
  return null;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function profitOf(bucket: Record<string, unknown> | null, sales: number | null): number | null {
  const named = moneyFrom(bucket, PROFIT_KEYS) ?? moneyMatching(bucket, /lucro/i, /medio|percent|porcent|margem/i);
  if (named != null) return named;
  const cost = moneyFrom(bucket, COST_KEYS) ?? moneyMatching(bucket, /custo/i, /medio|unit|percent|porcent/i);
  if (cost != null && sales != null) return roundMoney(sales - cost);
  return null;
}

const EMPTY_CASH_TOTALS: CellTechCashTotals = {
  sales: null,
  salesProfit: null,
  osSales: null,
  osProfit: null,
  daySales: null,
  costs: null,
  fees: null,
  expenses: null,
  grossProfit: null,
  netProfit: null,
  feesKnown: false,
  expensesKnown: false,
  incomplete: false,
};

/** Linhas do relatório: `data.itens`, lista solta ou o formato antigo de `unwrapRows`. */
export function reportItems(body: unknown): Record<string, unknown>[] {
  const root = asRecord(body);
  const data = root ? asRecord(root.data) : null;
  for (const source of [data, root]) {
    if (!source) continue;
    for (const key of ["itens", "items", "registros"]) {
      if (Array.isArray(source[key])) {
        return (source[key] as unknown[]).map(asRecord).filter((row): row is Record<string, unknown> => Boolean(row));
      }
    }
  }
  return unwrapRows(body);
}

function saleTipo(row: Record<string, unknown>): string {
  return String(row.tipo ?? row.tipo_pedido ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase();
}

function isOsSale(row: Record<string, unknown>): boolean {
  return saleTipo(row) === "OS";
}

function rowDay(row: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const moment = parseGestaoMoment(row[key]);
    if (moment) return moment.dayKey;
  }
  return null;
}

function osSituationName(row: Record<string, unknown>): string {
  return nestedName(row, "situacao", ["situacao_id"], ["nome_situacao", "situacao_nome"]).name
    || pickText(row, ["situacao"]);
}

function osLooksCancelled(row: Record<string, unknown>): boolean {
  return /cancel/i.test(osSituationName(row));
}

function osLooksClosed(row: Record<string, unknown>, doneSituationIds: readonly string[] = []): boolean {
  if (osLooksCancelled(row) || situationIsNoRepair(osSituationName(row))) return false;
  const situationId = nestedName(row, "situacao", ["situacao_id"], ["nome_situacao", "situacao_nome"]).id;
  if (situationId && doneSituationIds.includes(situationId)) return true;
  if (DONE_NAME.test(osSituationName(row))) return true;
  return Boolean(parseGestaoMoment(row.data_conclusao ?? row.data_finalizacao));
}

function osHasCloseSignal(row: Record<string, unknown>): boolean {
  const situation = nestedName(row, "situacao", ["situacao_id"], ["nome_situacao", "situacao_nome"]);
  return Boolean(
    situation.id
    || situation.name
    || osSituationName(row)
    || parseGestaoMoment(row.data_conclusao ?? row.data_finalizacao),
  );
}

/** Linha de venda sem situação ainda entra. Com situação aberta, SEM REPARO ou saída de outro dia, fica de fora. */
function osSaleCountsOnCloseDay(row: Record<string, unknown>, dayKey: string, doneSituationIds: readonly string[]): boolean {
  if (osLooksCancelled(row) || situationIsNoRepair(osSituationName(row))) return false;
  if (osHasCloseSignal(row) && !osLooksClosed(row, doneSituationIds)) return false;
  const exit = osExitDay(row);
  return !exit || !dayKey || exit === dayKey;
}

function osHasProductPayload(row: Record<string, unknown>): boolean {
  return ["produtos", "produtos_os", "pecas", "itens_produtos", "itens", "items"].some((key) => key in row);
}

/** Custo conhecido: `valor_custo` na linha, ou peças já lidas. Sem lista de peças, o custo ainda não veio. */
export function cellTechOsCostKnown(row: Record<string, unknown>): boolean {
  if (parseGestaoMoney(row.valor_custo ?? row.custo_total ?? row.custo) != null) return true;
  if (!osHasProductPayload(row)) return false;
  return cellTechOrderMoney(row).partsCost != null;
}

function osIdentity(row: Record<string, unknown>): string {
  return pickText(row, ["codigo", "numero"]) || pickId(row, ["id", "ordem_servico_id"]);
}

function saleAmount(row: Record<string, unknown>): number | null {
  return parseGestaoMoney(row.valor_total ?? row.valor_liquido ?? row.total ?? row.valor);
}

function saleCost(row: Record<string, unknown>): number | null {
  const named = parseGestaoMoney(row.valor_custo ?? row.custo_total ?? row.custo);
  if (named != null) return named;
  if (!osHasProductPayload(row)) return null;
  return cellTechOrderMoney(row).partsCost;
}

function financeRows(body: unknown): Record<string, unknown>[] {
  return unwrapRows(body);
}

function financeLiquidated(row: Record<string, unknown>): boolean {
  const value = row.liquidado ?? row.baixado ?? row.pago;
  if (value === 1 || value === true) return true;
  const text = String(value ?? "").trim().toLowerCase();
  return text === "1" || text === "sim" || text === "s" || text === "true" || text === "pg";
}

function financeOnDay(row: Record<string, unknown>, dayKey: string): boolean {
  if (!dayKey) return true;
  const day = rowDay(row, ["data_liquidacao", "data_fluxo", "data_pagamento", "data"]);
  return !day || day === dayKey;
}

/** Número da OS na descrição do recebimento, por exemplo "Ordem de serviço de nº 13844". */
export function osCodeFromRecebimento(row: Record<string, unknown>): string {
  const text = String(row.descricao ?? row.nome ?? row.observacao ?? "");
  const match = /ordem\s+de\s+servi[cç]o(?:\s+de)?\s+n[ºo°.]?\s*(\d+)/i.exec(text)
    ?? /\bO\.?\s*S\.?\s*(?:n[ºo°.]?\s*)?(\d+)/i.exec(text);
  return match?.[1] ?? "";
}

function sumKnown(values: Array<number | null>): { total: number | null; complete: boolean } {
  if (values.length === 0) return { total: 0, complete: true };
  let total = 0;
  let saw = false;
  let complete = true;
  for (const value of values) {
    if (value == null) {
      complete = false;
      continue;
    }
    saw = true;
    total += value;
  }
  return { total: saw || complete ? roundMoney(total) : null, complete };
}

function feesOf(rows: Record<string, unknown>[]): number | null {
  if (rows.length === 0) return 0;
  let total = 0;
  let saw = false;
  for (const row of rows) {
    const operator = parseGestaoMoney(row.taxa_operadora);
    const bank = parseGestaoMoney(row.taxa_banco);
    if (operator == null && bank == null) {
      const gross = parseGestaoMoney(row.valor);
      const net = parseGestaoMoney(row.valor_total);
      if (gross != null && net != null) {
        saw = true;
        total += Math.max(0, gross - net);
      }
      continue;
    }
    saw = true;
    total += (operator ?? 0) + (bank ?? 0);
  }
  return saw ? roundMoney(total) : null;
}

function paidAmount(row: Record<string, unknown>): number | null {
  return parseGestaoMoney(row.valor_total ?? row.valor ?? row.valor_pago);
}

function mergeOsRows(groups: Record<string, unknown>[][]): Record<string, unknown>[] {
  const byKey = new Map<string, Record<string, unknown>>();
  for (const group of groups) {
    for (const row of group) {
      if (osLooksCancelled(row)) continue;
      const key = osIdentity(row);
      if (!key) continue;
      const previous = byKey.get(key);
      byKey.set(key, previous ? { ...previous, ...row } : row);
    }
  }
  return [...byKey.values()];
}

function osExitDay(row: Record<string, unknown>): string | null {
  return rowDay(row, ["data_saida", "data_conclusao", "data_finalizacao"]);
}

/** Relatório de OS do próprio dia: sem data de saída ainda vale, se a OS estiver fechada. */
function osReportClosedOnDay(row: Record<string, unknown>, dayKey: string, doneSituationIds: readonly string[]): boolean {
  if (!osLooksClosed(row, doneSituationIds)) return false;
  if (!dayKey) return true;
  const exit = osExitDay(row);
  return exit == null || exit === dayKey;
}

/** Lista de OS: só entra com data de saída igual ao dia. Sem data, fica de fora. */
function osListExitOnDay(row: Record<string, unknown>, dayKey: string, doneSituationIds: readonly string[]): boolean {
  if (!dayKey || !osLooksClosed(row, doneSituationIds)) return false;
  return osExitDay(row) === dayKey;
}

/** Recebimento de hoje só puxa a OS se a saída não for de outro dia. Parcela atrasada não soma a OS de novo. */
function osPaidOnCloseDay(row: Record<string, unknown>, dayKey: string, doneSituationIds: readonly string[]): boolean {
  if (!osLooksClosed(row, doneSituationIds)) return false;
  const exit = osExitDay(row);
  return !exit || !dayKey || exit === dayKey;
}

function detailRows(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) return body.map(asRecord).filter((row): row is Record<string, unknown> => Boolean(row));
  return reportItems(body);
}

function applyOsDetails(rows: Record<string, unknown>[], details: unknown): Record<string, unknown>[] {
  const extras = detailRows(details);
  if (extras.length === 0) return rows;
  const byKey = new Map<string, Record<string, unknown>>();
  for (const extra of extras) {
    for (const key of [osIdentity(extra), pickId(extra, ["id", "ordem_servico_id"]), pickText(extra, ["codigo", "numero"])]) {
      if (!key) continue;
      const previous = byKey.get(key);
      byKey.set(key, previous ? { ...previous, ...extra } : extra);
    }
  }
  return rows.map((row) => {
    const extra = byKey.get(osIdentity(row))
      ?? byKey.get(pickId(row, ["id", "ordem_servico_id"]))
      ?? byKey.get(pickText(row, ["codigo", "numero"]));
    if (!extra) return row;
    const rowCode = pickText(row, ["codigo", "numero"]);
    const extraCode = pickText(extra, ["codigo", "numero"]);
    if (rowCode && extraCode && rowCode !== extraCode) return row;
    return { ...row, ...extra };
  });
}

function cashFromItems(input: CellTechCashDayInput): CellTechCashTotals | null {
  const dayKey = String(input.dayKey || "").trim();
  const vendasItems = reportItems(input.vendas);
  const typed = vendasItems.some((row) => saleTipo(row) !== "");
  const osReportItems = reportItems(input.os);
  const osListItems = Array.isArray(input.osLista) ? detailRows(input.osLista) : reportItems(input.osLista);
  const receipts = financeRows(input.recebimentos).filter((row) => financeLiquidated(row) && financeOnDay(row, dayKey));
  const payments = financeRows(input.pagamentos).filter((row) => financeLiquidated(row) && financeOnDay(row, dayKey));
  const doneSituationIds = input.doneSituationIds ?? [];
  const paidOsCodes = new Set(receipts.map(osCodeFromRecebimento).filter(Boolean));
  const osCodesHint = new Set(
    [...osReportItems, ...osListItems].map(osIdentity).filter(Boolean),
  );
  const hasSplitSource = typed || osListItems.length > 0 || paidOsCodes.size > 0
    || input.recebimentos != null || input.pagamentos != null;
  if (!hasSplitSource) return null;

  const osSaleRows = vendasItems.filter((row) => (
    isOsSale(row) || ((!typed || !saleTipo(row)) && osCodesHint.has(osIdentity(row)))
  ));
  const osFromSales = osSaleRows.filter((row) => osSaleCountsOnCloseDay(row, dayKey, doneSituationIds));
  const counter = typed || osSaleRows.length > 0
    ? vendasItems.filter((row) => !osSaleRows.includes(row))
    : [];
  const osFromReport = osReportItems.filter((row) => {
    const code = osIdentity(row);
    if (code && paidOsCodes.has(code)) return osPaidOnCloseDay(row, dayKey, doneSituationIds);
    return osReportClosedOnDay(row, dayKey, doneSituationIds);
  });
  const osFromList = osListItems.filter((row) => {
    const code = osIdentity(row);
    if (code && paidOsCodes.has(code)) return osPaidOnCloseDay(row, dayKey, doneSituationIds);
    return osListExitOnDay(row, dayKey, doneSituationIds);
  });
  const osRows = applyOsDetails(
    applyOsDetails(mergeOsRows([osFromSales, osFromReport, osFromList]), [...osReportItems, ...osListItems]),
    input.osDetalhes,
  ).filter((row) => osSaleCountsOnCloseDay(row, dayKey, doneSituationIds));

  const vendasComplete = input.vendas != null && input.vendasOk !== false;
  const osListComplete = input.osListaOk !== false;
  const osComplete = input.osOk !== false;
  const incomplete = !vendasComplete || !osListComplete || !osComplete;
  const splitSales = typed || osSaleRows.length > 0;
  const salesSum = !vendasComplete
    ? { total: null, complete: false }
    : splitSales
      ? (vendasItems.length > 0
        ? sumKnown(counter.map(saleAmount))
        : { total: 0, complete: true })
      : { total: moneyFrom(totalsBucket(input.vendas), SALES_KEYS), complete: true };
  const osSum = sumKnown(osRows.map(saleAmount));
  const sales = salesSum.total;
  const osSales = osRows.length > 0 ? osSum.total : (typed ? 0 : moneyFrom(totalsBucket(input.os), SALES_KEYS));
  const daySales = incomplete ? null : addMoney(sales, osSales);

  const counterCosts = !vendasComplete
    ? { total: null, complete: false }
    : splitSales
      ? (counter.length > 0 ? sumKnown(counter.map(saleCost)) : { total: 0, complete: true })
      : { total: costOf(totalsBucket(input.produtos)), complete: true };
  const osCosts = sumKnown(osRows.map((row) => saleCost(row)));
  const counterCost = counterCosts.complete ? counterCosts.total : null;
  const osCost = osRows.length > 0
    ? (osCosts.complete ? osCosts.total : null)
    : costOf(totalsBucket(input.os));
  const costs = incomplete || counterCost == null || (osRows.length > 0 && osCost == null)
    ? null
    : addMoney(counterCost, osRows.length > 0 ? osCost : (osCost ?? 0));

  const feesKnown = input.recebimentosOk !== false && input.recebimentos != null;
  const expensesKnown = input.pagamentosOk !== false && input.pagamentos != null;
  const fees = feesKnown ? feesOf(receipts) : null;
  const expenses = expensesKnown ? (payments.length === 0 ? 0 : sumKnown(payments.map(paidAmount)).total) : null;
  const salesProfit = !vendasComplete
    ? null
    : sales != null && counterCosts.total != null && counterCosts.complete
      ? roundMoney(sales - counterCosts.total)
      : profitOf(totalsBucket(input.produtos), sales);
  const osProfit = osSales != null && osCosts.total != null && (osRows.length === 0 || osCosts.complete)
    ? roundMoney(osSales - osCosts.total)
    : profitOf(totalsBucket(input.os), osSales);
  const grossProfit = daySales != null && costs != null ? roundMoney(daySales - costs) : null;
  const netProfit = grossProfit != null && fees != null && expenses != null
    ? roundMoney(grossProfit - fees - expenses)
    : null;

  return {
    sales,
    salesProfit,
    osSales,
    osProfit,
    daySales,
    costs,
    fees,
    expenses,
    grossProfit,
    netProfit,
    feesKnown: feesKnown && fees != null,
    expensesKnown: expensesKnown && expenses != null,
    incomplete,
  };
}

function cashFromLegacyTotals(vendas: unknown, produtos: unknown, os: unknown): CellTechCashTotals {
  const salesBucket = totalsBucket(vendas);
  const productBucket = totalsBucket(produtos);
  const osBucket = totalsBucket(os);
  const sales = moneyFrom(salesBucket, SALES_KEYS);
  const osSales = moneyFrom(osBucket, SALES_KEYS);
  const salesProfit = profitOf(productBucket, sales) ?? profitOf(salesBucket, sales);
  const osProfit = profitOf(osBucket, osSales);
  const daySales = addMoney(sales, osSales);
  const costs = addMoney(costOf(productBucket) ?? costOf(salesBucket), costOf(osBucket));
  const grossProfit = addMoney(salesProfit, osProfit) ?? (daySales != null && costs != null ? roundMoney(daySales - costs) : null);
  return {
    ...EMPTY_CASH_TOTALS,
    sales,
    salesProfit,
    osSales,
    osProfit,
    daySales,
    costs,
    grossProfit,
  };
}

/** Fechamento do dia: balcão e OS separados, OS com saída ou baixa no dia, lucro depois de taxa e despesa. */
export function cashDayClose(input: CellTechCashDayInput): CellTechCashTotals {
  return cashFromItems(input) ?? cashFromLegacyTotals(input.vendas, input.produtos, input.os);
}

/** Totais do período. Com itens tipados, separa PV de OS. Sem isso, usa os totais do relatório. */
export function cashDayTotals(vendas: unknown, produtos: unknown, os: unknown): CellTechCashTotals {
  return cashDayClose({ vendas, produtos, os });
}

export function cashTotalsKeyList(body: unknown): string {
  const bucket = totalsBucket(body);
  return Object.keys(bucket ?? {}).slice(0, 24).join(", ");
}

export type CellTechMonthClose = {
  sales: number | null;
  cost: number | null;
  profit: number | null;
};

function costOf(bucket: Record<string, unknown> | null): number | null {
  return moneyFrom(bucket, COST_KEYS) ?? moneyMatching(bucket, /custo/i, /medio|unit|percent|porcent/i);
}

export type CellTechDreMonth = {
  receita: number | null;
  comissoes: number | null;
  custo: number | null;
  despesas: number | null;
  taxas: number | null;
  lucro: number | null;
};

const DRE_EMPTY: CellTechDreMonth = {
  receita: null,
  comissoes: null,
  custo: null,
  despesas: null,
  taxas: null,
  lucro: null,
};

type DreLineSpec = {
  field: keyof CellTechDreMonth;
  names: readonly string[];
  id: string;
  parentId?: string;
  parentNames?: readonly string[];
};

const DRE_LINES: readonly DreLineSpec[] = [
  { field: "receita", names: ["receita bruta"], id: "203004" },
  { field: "comissoes", names: ["comissoes sobre vendas"], id: "203008", parentId: "203006", parentNames: ["deducoes"] },
  { field: "custo", names: ["custo dos produtos vendidos"], id: "203012", parentId: "203011", parentNames: ["custos operacionais"] },
  { field: "despesas", names: ["despesas administrativas"], id: "203014", parentId: "203013", parentNames: ["despesas operacionais"] },
  { field: "taxas", names: ["taxas tarifas bancarias", "taxas e tarifas bancarias"], id: "203026", parentId: "203022", parentNames: ["despesas financeiras"] },
  { field: "lucro", names: ["lucro prejuizo", "lucro ou prejuizo"], id: "203031" },
];

type DreItem = {
  id: string;
  nomeKey: string;
  pai: string;
  nivel: number | null;
  months: Record<string, number>;
};

/** Nome do DRE sem acento, em minúsculo. O id da linha só apoia a busca. */
export function normalizeDreName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase("pt-BR")
    .replace(/[^a-z0-9]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function dreData(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  const data = asRecord(root.data);
  return data ?? root;
}

function dreId(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  const text = String(value ?? "").trim();
  if (!text || text === "0" || text.toLowerCase() === "null") return "";
  return text;
}

function dreNivel(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const nivel = Number(text);
  return nivel > 0 ? nivel : null;
}

function dreMonths(value: unknown): Record<string, number> {
  const record = asRecord(value);
  if (!record) return {};
  const months: Record<string, number> = {};
  for (const [key, raw] of Object.entries(record)) {
    if (!/^\d{4}-\d{2}$/.test(key)) continue;
    const amount = parseGestaoMoney(raw);
    if (amount == null) continue;
    months[key] = roundMoney(amount);
  }
  return months;
}

function dreItems(body: unknown): DreItem[] {
  const data = dreData(body);
  const raw = data?.itens ?? data?.items;
  if (!Array.isArray(raw)) return [];
  const items: DreItem[] = [];
  for (const entry of raw) {
    const row = asRecord(entry);
    if (!row) continue;
    const nome = String(row.nome ?? row.name ?? "").trim();
    const id = dreId(row.id);
    if (!id && !nome) continue;
    items.push({
      id,
      nomeKey: normalizeDreName(nome),
      pai: dreId(row.pai ?? row.categoria_id ?? row.pai_id),
      nivel: dreNivel(row.nivel),
      months: dreMonths(row.movimentacoes),
    });
  }
  return items;
}

function dreResultado(body: unknown, key: string): number | null {
  const totais = asRecord(dreData(body)?.totais);
  if (!totais || !("resultado" in totais)) return null;
  const resultado = totais.resultado;
  const record = asRecord(resultado);
  if (record) {
    if (!(key in record)) return null;
    const amount = parseGestaoMoney(record[key]);
    return amount == null ? null : roundMoney(amount);
  }
  const amount = parseGestaoMoney(resultado);
  return amount == null ? null : roundMoney(amount);
}

function dreMonthAmount(item: DreItem | null, key: string): number | null {
  if (!item || !(key in item.months)) return null;
  return item.months[key];
}

/** O pai de nível 1 representa a linha inteira quando os meses batem com o filho. */
function parentCoversLine(parent: DreItem, child: DreItem): boolean {
  const keys = new Set([...Object.keys(parent.months), ...Object.keys(child.months)]);
  if (keys.size === 0) return false;
  for (const key of keys) {
    if (parent.months[key] !== child.months[key]) return false;
  }
  return true;
}

function findDreParent(items: readonly DreItem[], child: DreItem, spec: DreLineSpec): DreItem | null {
  if (child.pai) {
    const linked = items.find((item) => item.id === child.pai && item !== child);
    if (linked) return linked;
  }
  if (spec.parentId) {
    const byId = items.find((item) => item.id === spec.parentId);
    if (byId) return byId;
  }
  if (spec.parentNames && spec.parentNames.length > 0) {
    return items.find((item) => item.nivel === 1 && spec.parentNames?.includes(item.nomeKey)) ?? null;
  }
  return null;
}

function pickDreLine(items: readonly DreItem[], spec: DreLineSpec): DreItem | null {
  const named = items.filter((item) => spec.names.includes(item.nomeKey));
  const byId = spec.id ? items.find((item) => item.id === spec.id) ?? null : null;
  const pool = named.length > 0 ? named : byId ? [byId] : [];
  if (pool.length === 0) return null;
  const whole = pool.filter((item) => item.nivel === 1);
  if (whole.length > 0) return whole.find((item) => item.id === spec.id) ?? whole[0];
  const child = pool.find((item) => item.id === spec.id) ?? pool[0];
  const parent = findDreParent(items, child, spec);
  if (parent && parent.nivel === 1 && parentCoversLine(parent, child)) return parent;
  return child;
}

export class CellTechDreIncompleteError extends Error {
  constructor() {
    super("O DRE do mês fechado não trouxe a receita ou o lucro.");
    this.name = "CellTechDreIncompleteError";
  }
}

function readDreMonth(body: unknown, key: string): CellTechDreMonth {
  if (!/^\d{4}-\d{2}$/.test(key)) return { ...DRE_EMPTY };
  try {
    const items = dreItems(body);
    const close: CellTechDreMonth = { ...DRE_EMPTY };
    for (const spec of DRE_LINES) {
      const line = pickDreLine(items, spec);
      if (spec.field === "lucro") {
        close.lucro = line ? dreMonthAmount(line, key) : dreResultado(body, key);
        continue;
      }
      close[spec.field] = dreMonthAmount(line, key);
    }
    return close;
  } catch {
    return { ...DRE_EMPTY };
  }
}

/**
 * Uma coluna do DRE gerencial. Linha ausente fica null. Lucro cai em `data.totais.resultado`.
 * Com `required`, receita ou lucro ausente lança erro: o envio não pode gravar a chave.
 */
export function dreMonthClose(body: unknown, key: string, required = false): CellTechDreMonth {
  const close = readDreMonth(body, key);
  if (required && (close.receita == null || close.lucro == null)) throw new CellTechDreIncompleteError();
  return close;
}

export async function deliverMonthClose(input: {
  clock: CellTechClock;
  alreadySent: boolean;
  load: () => Promise<unknown>;
  windowOpen: () => boolean;
  prepareTransport: () => Promise<void>;
  claim: (periodKey: string) => Promise<string | null>;
  release: (id: string) => Promise<void>;
  send: (message: string) => Promise<void>;
}): Promise<"sent" | "idle" | "closed"> {
  if (!monthCloseShouldSend(input.clock, input.alreadySent)) return input.alreadySent ? "idle" : "closed";
  const body = await input.load();
  const closedKey = previousMonthKey(input.clock.dayKey);
  const priorKey = previousMonthKey(`${closedKey}-01`);
  const money = dreMonthClose(body, closedKey, true);
  const previous = dreMonthClose(body, priorKey);
  const message = buildMonthCloseMessage(closedKey, money, previous);
  if (!input.windowOpen()) return "closed";
  await input.prepareTransport();
  const claimId = await input.claim(monthClosePeriodKey(input.clock.dayKey));
  if (!claimId) return "idle";
  try {
    if (!input.windowOpen()) {
      await input.release(claimId);
      return "closed";
    }
    await input.send(message);
    return "sent";
  } catch (error) {
    await input.release(claimId);
    throw error;
  }
}

/** Venda bruta, custo e lucro do mês. O lucro segue a mesma conta do dia. */
export function monthCloseMoney(vendas: unknown, produtos: unknown): CellTechMonthClose {
  const salesBucket = totalsBucket(vendas);
  const productBucket = totalsBucket(produtos);
  const sales = moneyFrom(salesBucket, SALES_KEYS) ?? moneyFrom(productBucket, SALES_KEYS);
  const cost = costOf(productBucket) ?? costOf(salesBucket);
  const profit = profitOf(productBucket, sales) ?? profitOf(salesBucket, sales);
  return {
    sales,
    cost: cost ?? (sales != null && profit != null ? roundMoney(sales - profit) : null),
    profit: profit ?? (sales != null && cost != null ? roundMoney(sales - cost) : null),
  };
}

function addMoney(left: number | null, right: number | null): number | null {
  if (left == null && right == null) return null;
  return roundMoney((left ?? 0) + (right ?? 0));
}

/** A semana não usa o DRE. Soma a OS com a mesma conta de hoje, inclusive custo = venda − lucro quando o relatório não traz custo. */
export function weekCloseMoney(vendas: unknown, produtos: unknown, os: unknown): CellTechMonthClose {
  const base = monthCloseMoney(vendas, produtos);
  const service = monthCloseMoney(os, null);
  return {
    sales: addMoney(base.sales, service.sales),
    cost: addMoney(base.cost, service.cost),
    profit: addMoney(base.profit, service.profit),
  };
}

export type CellTechRangeReports = {
  vendas: unknown;
  produtos: unknown;
  os: unknown;
  osFailed: boolean;
};

/** Se uma das semanas não trouxe OS, as duas ficam sem OS, para a comparação não misturar critérios. */
export function weekCloseFromReports(
  current: CellTechRangeReports,
  previous: CellTechRangeReports,
): { current: CellTechMonthClose; previous: CellTechMonthClose; osLeftOut: boolean } {
  const osLeftOut = current.osFailed || previous.osFailed;
  return {
    osLeftOut,
    current: weekCloseMoney(current.vendas, current.produtos, osLeftOut ? null : current.os),
    previous: weekCloseMoney(previous.vendas, previous.produtos, osLeftOut ? null : previous.os),
  };
}

export function periodDeltaLine(current: number | null, previous: number | null, comparedWith: string): string {
  if (current == null || previous == null) return `Comparação com ${comparedWith}: não veio no relatório.`;
  const delta = roundMoney(current - previous);
  if (delta > 0) return `Fechamos ${formatBrl(delta)} positivo em relação ${comparedWith}.`;
  if (delta < 0) return `Fechamos ${formatBrl(Math.abs(delta))} negativo em relação ${comparedWith}.`;
  return `Fechamos igual ${comparedWith}.`;
}

function shownDreMoney(value: number | null, absolute: boolean): number | null {
  if (value == null) return null;
  return roundMoney(absolute ? Math.abs(value) : value);
}

export function buildMonthCloseMessage(month: string, money: CellTechDreMonth, previous: CellTechDreMonth): string {
  const key = /^\d{4}-\d{2}/.test(month) ? month.slice(0, 7) : month;
  return [
    "📊 *Mês fechado*",
    `📅 ${formatMonth(key)}`,
    "",
    moneyLine("Receita bruta", shownDreMoney(money.receita, false)),
    moneyLine("Comissões", shownDreMoney(money.comissoes, true)),
    moneyLine("Custo", shownDreMoney(money.custo, true)),
    moneyLine("Despesas", shownDreMoney(money.despesas, true)),
    moneyLine("Taxas bancárias", shownDreMoney(money.taxas, true)),
    moneyLine("Lucro líquido", shownDreMoney(money.lucro, false)),
    "",
    periodDeltaLine(money.lucro, previous.lucro, "ao mês anterior"),
  ].join("\n");
}

export function weekDeltaLine(current: number | null, previous: number | null): string {
  return periodDeltaLine(current, previous, "à semana anterior");
}

export function buildWeekCloseMessage(
  dayKey: string,
  current: CellTechMonthClose,
  previous: CellTechMonthClose,
  osLeftOut = false,
): string {
  const bounds = weekBounds(dayKey);
  const lines = [
    "📊 *Semana fechada*",
    `📅 ${formatDay(bounds.from)} a ${formatDay(bounds.to)}`,
    "",
    moneyLine("Venda bruta", current.sales),
    moneyLine("Custo", current.cost),
    moneyLine("Lucro bruto (venda − custo)", current.profit),
    "",
    weekDeltaLine(current.profit, previous.profit),
  ];
  if (osLeftOut) lines.push("As OS ficaram de fora.");
  return lines.join("\n");
}

function cashStatusText(row: Record<string, unknown>): string {
  return [
    pickText(row, ["nome_situacao", "situacao_nome", "situacao_caixa", "status_descricao", "nome_status", "status", "situacao"]),
    textValue(row.situacao),
    textValue(row.situacao_caixa),
  ].filter(Boolean).join(" ");
}

function cashCloseMoment(row: Record<string, unknown>): CellTechMoment | null {
  return parseGestaoMoment(
    row.fechado_em ?? row.data_fechamento ?? row.data_fechado ?? row.data_fechamento_caixa ?? row.data_encerramento ?? row.fechamento ?? row.data_hora_fechamento,
  );
}

function cashOpenMoment(row: Record<string, unknown>): CellTechMoment | null {
  return parseGestaoMoment(row.aberto_em ?? row.data_abertura ?? row.data_aberto ?? row.data ?? row.cadastrado_em);
}

function flagIsYes(value: unknown): boolean {
  if (value === 1 || value === true) return true;
  const text = String(value ?? "").trim().toLowerCase();
  return text === "1" || text === "sim" || text === "s" || text === "true" || text === "fechado";
}

function flagIsNo(value: unknown): boolean {
  if (value === 0 || value === false) return true;
  const text = String(value ?? "").trim().toLowerCase();
  return text === "0" || text === "nao" || text === "não" || text === "false";
}

function cashIsClosed(row: Record<string, unknown>): boolean {
  const status = cashStatusText(row);
  if (/fech|encerr/i.test(status)) return true;
  if (/abert/i.test(status)) return false;
  if (cashCloseMoment(row)) return true;
  if (flagIsYes(row.fechado ?? row.caixa_fechado ?? row.encerrado)) return true;
  if (flagIsNo(row.aberto ?? row.caixa_aberto)) return true;
  return false;
}

/** Caixa fechado neste dia. Fechado de outro dia fica de fora. */
export function closedCashBoxes(rows: Record<string, unknown>[], dayKey: string): CellTechCashBox[] {
  const boxes: CellTechCashBox[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!cashIsClosed(row)) continue;
    const closeDay = cashCloseMoment(row)?.dayKey ?? null;
    if (closeDay && closeDay !== dayKey) continue;
    if (!closeDay) {
      const touched = parseGestaoMoment(row.modificado_em ?? row.data_modificacao ?? row.atualizado_em ?? row.data_atualizacao)?.dayKey ?? null;
      const opened = cashOpenMoment(row)?.dayKey ?? null;
      if (touched && touched !== dayKey && (!opened || opened !== dayKey)) continue;
      if (!touched && opened && opened !== dayKey) continue;
    }
    const id = pickId(row, ["id", "caixa_id"]);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    boxes.push({
      id,
      name: pickText(row, ["nome", "descricao", "funcionario", "nome_funcionario", "funcionario_nome", "nome_usuario", "usuario_nome", "usuario", "nome_caixa"]) || `Caixa ${id}`,
    });
  }
  return boxes;
}

export function formatBrl(value: number): string {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function moneyLine(label: string, value: number | null, missing = "não veio no relatório"): string {
  return `${label}: ${value == null ? missing : formatBrl(value)}`;
}

export function buildCashCloseMessage(dayKey: string, caixaName: string, totals: CellTechCashTotals): string {
  const lines = [
    "💰 *Caixa fechado*",
    `📅 ${formatDay(dayKey)} · ${prettyText(caixaName)}`,
    "",
    moneyLine("Vendas de balcão do dia", totals.sales),
    moneyLine("Lucro bruto de balcão do dia", totals.salesProfit),
    moneyLine("Vendas de OS do dia", totals.osSales),
    moneyLine("Lucro bruto de OS do dia", totals.osProfit),
    moneyLine("Total bruto do dia", totals.daySales),
    moneyLine("Custos do dia", totals.costs),
    moneyLine("Lucro bruto do dia", totals.grossProfit),
  ];
  if (totals.feesKnown) lines.push(moneyLine("Taxas de cartão e banco", totals.fees));
  else lines.push("Taxas de cartão e banco: não vieram no relatório");
  if (totals.expensesKnown) lines.push(moneyLine("Despesas pagas do dia", totals.expenses));
  else lines.push("Despesas pagas do dia: não vieram no relatório");
  if (totals.netProfit != null && totals.feesKnown && totals.expensesKnown && !totals.incomplete) {
    lines.push(moneyLine("Lucro líquido do dia", totals.netProfit));
  } else if (totals.incomplete) {
    lines.push("Lucro líquido do dia: não apurado (relatório incompleto)");
  } else {
    lines.push("Lucro líquido do dia: não apurado (faltou taxa ou despesa)");
  }
  if (totals.incomplete) lines.push("O relatório do dia veio incompleto.");
  return lines.join("\n");
}

export function splitIdList(raw: string | null | undefined): string[] {
  return String(raw || "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item && item !== "0");
}

export function joinIdList(ids: unknown): string {
  if (!Array.isArray(ids)) return "";
  return ids.map((id) => String(id).trim()).filter((id) => id && id !== "0").join(",");
}
