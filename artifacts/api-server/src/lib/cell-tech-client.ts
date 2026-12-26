import { createHash } from "node:crypto";
import { cellTechGestaoFailureCounts, recordCellTechGestao } from "./cell-tech-status";
import {
  addDays,
  cellTechOsCostKnown,
  closedCashBoxes,
  monthBounds,
  osCodeFromRecebimento,
  parseCellTechOrder,
  parseGestaoMoment,
  reportItems,
  saoPauloClock,
  unwrapRows,
  type CellTechCashBox,
  type CellTechClock,
  type CellTechFlags,
  type CellTechOrder,
} from "./cell-tech-logic";

const BASE = "https://api.gestaoclick.com/api";
const CACHE_MS = 60_000;
const GESTAO_TIMEOUT_MS = 30_000;
let gestaoTimeoutMs = GESTAO_TIMEOUT_MS;

/** Só para teste. A produção usa 30 s. */
export function setGestaoRequestTimeout(ms: number): void {
  gestaoTimeoutMs = ms;
}
const PAGE_LIMIT = 100;
const MAX_PAGES = 8;

export type CellTechCredentials = {
  accessToken: string;
  secretAccessToken: string;
  usuarioId: string;
  lojaId: string;
};

export type CellTechSituation = { id: string; name: string };

export class GestaoClickError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

type CacheRow = {
  at: number;
  rows: Record<string, unknown>[];
  situations: CellTechSituation[];
};

const cache = new Map<string, CacheRow>();
let situationsCache: { key: string; at: number; situations: CellTechSituation[] } | null = null;
let nextRequestAt = 0;

function cacheKey(creds: CellTechCredentials): string {
  return createHash("sha256")
    .update(`${creds.accessToken}|${creds.secretAccessToken}|${creds.usuarioId}|${creds.lojaId}`)
    .digest("hex")
    .slice(0, 16);
}

async function pace(): Promise<void> {
  const wait = Math.max(0, nextRequestAt - Date.now());
  nextRequestAt = Date.now() + wait + 400;
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

function messageFrom(body: unknown, status: number): string {
  if (status === 429) return "O Gestão Click limitou as consultas. Tente de novo em instantes.";
  if (status === 401 || status === 403) return "O Gestão Click recusou o access token ou o secret.";
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const text = String(record.message || record.mensagem || record.error || "").trim();
    if (text && !/token/i.test(text)) return text.slice(0, 180);
  }
  return `O Gestão Click respondeu ${status}.`;
}

async function gestaoGet(
  creds: CellTechCredentials,
  path: string,
  query: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  await pace();
  const url = new URL(`${BASE}/${path.replace(/^\//, "")}`);
  for (const [key, value] of Object.entries(query)) {
    if (value) url.searchParams.set(key, value);
  }
  if (creds.usuarioId) url.searchParams.set("usuario_id", creds.usuarioId);
  if (creds.lojaId) url.searchParams.set("loja_id", creds.lojaId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), gestaoTimeoutMs);
  let response: Response | undefined;
  try {
    response = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "access-token": creds.accessToken,
        "secret-access-token": creds.secretAccessToken,
      },
    });
    const text = await readGestaoBody(response, controller.signal);
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!response.ok) {
      const error = new GestaoClickError(messageFrom(body, response.status), response.status);
      if (cellTechGestaoFailureCounts(response.status)) recordCellTechGestao(false, error.message);
      throw error;
    }
    recordCellTechGestao(true, "");
    return body;
  } catch (error) {
    if (response) cancelGestaoBody(response);
    if (error instanceof GestaoClickError) throw error;
    const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    const message = aborted ? "O Gestão Click não respondeu a tempo." : (error instanceof Error ? error.message : "");
    recordCellTechGestao(false, message);
    if (aborted) throw new GestaoClickError(message, 408);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Solta o socket. A promessa do cancel não pode ficar sem catch. */
function cancelGestaoBody(response: Response): void {
  const body = response.body;
  if (!body) return;
  void body.cancel().catch(() => {});
}

/** O prazo do GET vale até o corpo acabar. No abort, o stream é cancelado. */
function readGestaoBody(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    cancelGestaoBody(response);
    return Promise.reject(new DOMException("The operation was aborted", "AbortError"));
  }
  const body = response.body;
  if (!body) return response.text();
  const reader = body.getReader();
  return new Promise((resolve, reject) => {
    let settled = false;
    const chunks: Uint8Array[] = [];
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(error);
    };
    const onAbort = () => {
      void reader.cancel().catch(() => {});
      fail(new DOMException("The operation was aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const pump = (): void => {
      reader.read().then(
        ({ done, value }) => {
          if (settled) return;
          if (done) {
            settled = true;
            signal.removeEventListener("abort", onAbort);
            resolve(Buffer.concat(chunks).toString("utf8"));
            return;
          }
          if (value) chunks.push(value);
          pump();
        },
        (error) => fail(error),
      );
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    pump();
  });
}

async function listPages(
  creds: CellTechCredentials,
  query: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = await gestaoGet(creds, "ordens_servicos", {
      ...query,
      pagina: String(page),
      limite: String(PAGE_LIMIT),
      ordenacao: "id",
      direcao: "desc",
    }, fetchImpl);
    const chunk = unwrapRows(body);
    rows.push(...chunk);
    if (chunk.length < PAGE_LIMIT) break;
  }
  return rows;
}

function situationsFrom(body: unknown): CellTechSituation[] {
  const seen = new Set<string>();
  const items: CellTechSituation[] = [];
  for (const row of unwrapRows(body)) {
    const id = String(row.id ?? "").trim();
    const name = String(row.nome ?? row.name ?? row.descricao ?? "").trim();
    if (!id || id === "0" || !name || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, name });
  }
  return items;
}

export async function loadGestaoOrders(
  creds: CellTechCredentials,
  fetchImpl: typeof fetch = fetch,
  fresh = false,
): Promise<{ rows: Record<string, unknown>[]; situations: CellTechSituation[] }> {
  const key = cacheKey(creds);
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return { rows: hit.rows, situations: hit.situations };

  const clock = saoPauloClock();
  const dataInicio = addDays(clock.dayKey, -120);
  const dataFim = clock.dayKey;
  let rows: Record<string, unknown>[];
  try {
    rows = await listPages(creds, { data_inicio: dataInicio, data_fim: dataFim }, fetchImpl);
  } catch (error) {
    if (!(error instanceof GestaoClickError) || error.status !== 400) throw error;
    rows = await listPages(creds, {}, fetchImpl);
  }
  let situations: CellTechSituation[] = [];
  try {
    situations = situationsFrom(await gestaoGet(creds, "situacoes_ordens_servicos", { limite: "100" }, fetchImpl));
  } catch (error) {
    if (error instanceof GestaoClickError && (error.status === 401 || error.status === 403 || error.status === 429)) throw error;
    situations = [];
  }
  cache.set(key, { at: Date.now(), rows, situations });
  return { rows, situations };
}

export async function loadGestaoOrderDetail(
  creds: CellTechCredentials,
  orderId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, unknown> | null> {
  try {
    const body = await gestaoGet(creds, `ordens_servicos/${orderId}`, {}, fetchImpl);
    const rows = unwrapRows(body);
    if (rows[0]) return rows[0];
    const root = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
    const data = root?.data;
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
    return root?.id ? root : null;
  } catch (error) {
    if (error instanceof GestaoClickError && error.status === 404) return null;
    throw error;
  }
}

export function ordersFromRows(rows: Record<string, unknown>[], flags: CellTechFlags, clock: CellTechClock = saoPauloClock()): CellTechOrder[] {
  const orders: CellTechOrder[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const order = parseCellTechOrder(row, flags, clock);
    if (!order || seen.has(order.id)) continue;
    seen.add(order.id);
    orders.push(order);
  }
  return orders;
}

export async function loadGestaoSituations(
  creds: CellTechCredentials,
  fetchImpl: typeof fetch = fetch,
): Promise<CellTechSituation[]> {
  const key = cacheKey(creds);
  if (situationsCache && situationsCache.key === key && Date.now() - situationsCache.at < CACHE_MS) {
    return situationsCache.situations;
  }
  const situations = situationsFrom(await gestaoGet(creds, "situacoes_ordens_servicos", { limite: "100" }, fetchImpl));
  situationsCache = { key, at: Date.now(), situations };
  return situations;
}

export function clearGestaoCache(): void {
  cache.clear();
  situationsCache = null;
}

const SALES_REPORTS = ["vendas"];
const PRODUCT_REPORTS = ["produtos_vendidos"];
const OS_REPORTS = ["ordens_servicos", "ordens_de_servico"];

async function firstReport(
  creds: CellTechCredentials,
  slugs: string[],
  from: string,
  to: string,
  fetchImpl: typeof fetch,
  extra: Record<string, string> = {},
  limite = "1",
): Promise<unknown | null> {
  for (const slug of slugs) {
    try {
      return await gestaoGet(creds, `relatorios/${slug}`, {
        data_inicio: from,
        data_fim: to,
        limite,
        ...extra,
      }, fetchImpl);
    } catch (error) {
      if (error instanceof GestaoClickError && error.status === 404) continue;
      throw error;
    }
  }
  return null;
}

function reportMeta(body: unknown): Record<string, unknown> | null {
  const root = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const meta = root?.meta;
  return meta && typeof meta === "object" && !Array.isArray(meta) ? meta as Record<string, unknown> : null;
}

function mergeReportPages(pages: unknown[]): unknown {
  if (pages.length === 0) return null;
  const first = pages[0];
  const itens = pages.flatMap((page) => reportItems(page));
  const root = first && typeof first === "object" && !Array.isArray(first) ? { ...(first as Record<string, unknown>) } : { data: {} };
  const data = root.data && typeof root.data === "object" && !Array.isArray(root.data)
    ? { ...(root.data as Record<string, unknown>), itens }
    : { itens };
  return { ...root, data };
}

async function pagedReport(
  creds: CellTechCredentials,
  slugs: string[],
  query: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<{ body: unknown; complete: boolean } | null> {
  for (const slug of slugs) {
    try {
      const pages: unknown[] = [];
      let complete = true;
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        try {
          const body = await gestaoGet(creds, `relatorios/${slug}`, {
            ...query,
            pagina: String(page),
            limite: String(PAGE_LIMIT),
          }, fetchImpl);
          pages.push(body);
          const chunk = reportItems(body);
          const meta = reportMeta(body);
          const totalPages = Number(meta?.total_paginas ?? 0);
          if (chunk.length < PAGE_LIMIT) break;
          if (totalPages > 0 && page >= totalPages) break;
          if (page === MAX_PAGES && (totalPages === 0 || totalPages > MAX_PAGES)) complete = false;
        } catch (error) {
          if (pages.length > 0) {
            console.error("[Cell Tech] página seguinte do relatório ficou de fora:", error instanceof Error ? error.message : error);
            complete = false;
            break;
          }
          throw error;
        }
      }
      return { body: mergeReportPages(pages), complete };
    } catch (error) {
      if (error instanceof GestaoClickError && error.status === 404) continue;
      throw error;
    }
  }
  return null;
}

async function pagedList(
  creds: CellTechCredentials,
  path: string,
  query: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<{ rows: Record<string, unknown>[]; complete: boolean }> {
  const rows: Record<string, unknown>[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    try {
      const body = await gestaoGet(creds, path, {
        ...query,
        pagina: String(page),
        limite: String(PAGE_LIMIT),
      }, fetchImpl);
      const chunk = unwrapRows(body);
      rows.push(...chunk);
      const meta = reportMeta(body);
      const totalPages = Number(meta?.total_paginas ?? 0);
      if (chunk.length < PAGE_LIMIT) break;
      if (totalPages > 0 && page >= totalPages) break;
    } catch (error) {
      if (rows.length > 0) {
        console.error("[Cell Tech] página seguinte da lista ficou de fora:", error instanceof Error ? error.message : error);
        return { rows, complete: false };
      }
      throw error;
    }
  }
  return { rows, complete: true };
}

function osRowId(row: Record<string, unknown>): string {
  return String(row.id ?? row.ordem_servico_id ?? "").trim();
}

function osRowCode(row: Record<string, unknown>): string {
  return String(row.codigo ?? row.numero ?? "").trim();
}

function osHasCost(row: Record<string, unknown>): boolean {
  return cellTechOsCostKnown(row);
}

function osDetailMatches(row: Record<string, unknown>, detail: Record<string, unknown>): boolean {
  const rowCode = osRowCode(row);
  const detailCode = osRowCode(detail);
  if (rowCode && detailCode) return rowCode === detailCode;
  const rowId = osRowId(row);
  const detailId = osRowId(detail);
  return Boolean(rowId && detailId && rowId === detailId);
}

function osDay(row: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const moment = parseGestaoMoment(row[key]);
    if (moment) return moment.dayKey;
  }
  return null;
}

function osExitDay(row: Record<string, unknown>): string | null {
  return osDay(row, ["data_saida", "data_conclusao", "data_finalizacao"]);
}

function osEntryDay(row: Record<string, unknown>): string | null {
  return osDay(row, ["data_entrada", "data"]);
}

function osCandidateForDay(row: Record<string, unknown>, dayKey: string, paidCodes: Set<string>): boolean {
  const code = osRowCode(row);
  if (code && paidCodes.has(code)) return true;
  if (osExitDay(row) === dayKey) return true;
  return osEntryDay(row) === dayKey;
}

function unwrapCashRows(body: unknown): Record<string, unknown>[] {
  const direct = unwrapRows(body);
  if (direct.length > 0) return direct;
  const root = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  if (!root) return [];
  const data = root.data && typeof root.data === "object" && !Array.isArray(root.data)
    ? root.data as Record<string, unknown>
    : null;
  for (const source of [data, root]) {
    if (!source) continue;
    for (const key of ["caixas", "caixa", "registros", "lista", "rows"]) {
      const rows = unwrapRows(source[key]);
      if (rows.length > 0) return rows;
    }
    for (const value of Object.values(source)) {
      const rows = unwrapRows(value);
      if (rows.length > 0) return rows;
    }
  }
  return [];
}

function cashBodyKeys(body: unknown): string {
  const root = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  if (!root) return "";
  const data = root.data && typeof root.data === "object" && !Array.isArray(root.data) ? root.data as Record<string, unknown> : null;
  const keys = Object.keys(data ?? root).slice(0, 24);
  return keys.join(", ");
}

async function listCashRows(
  creds: CellTechCredentials,
  query: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<{ rows: Record<string, unknown>[]; keys: string }> {
  const rows: Record<string, unknown>[] = [];
  let keys = "";
  for (let page = 1; page <= 3; page += 1) {
    const body = await gestaoGet(creds, "caixas", { ...query, pagina: String(page), limite: "100" }, fetchImpl);
    if (!keys) keys = cashBodyKeys(body);
    const chunk = unwrapCashRows(body);
    rows.push(...chunk);
    if (chunk.length < 100) break;
  }
  return { rows, keys };
}

async function listCashRowsOrEmpty(
  creds: CellTechCredentials,
  query: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<{ rows: Record<string, unknown>[]; keys: string }> {
  try {
    return await listCashRows(creds, query, fetchImpl);
  } catch (error) {
    if (error instanceof GestaoClickError && (error.status === 404 || error.status === 400)) {
      return { rows: [], keys: "" };
    }
    throw error;
  }
}

export async function loadClosedCashBoxes(
  creds: CellTechCredentials,
  dayKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CellTechCashBox[]> {
  let listed = await listCashRowsOrEmpty(creds, { data_inicio: dayKey, data_fim: dayKey }, fetchImpl);
  if (listed.rows.length === 0) {
    const month = await listCashRowsOrEmpty(creds, {}, fetchImpl);
    if (month.rows.length > 0) listed = month;
  }
  const boxes = closedCashBoxes(listed.rows, dayKey);
  if (listed.rows.length === 0) {
    console.warn("[Cell Tech] lista de caixas veio vazia.", listed.keys);
  } else if (boxes.length === 0) {
    console.warn("[Cell Tech] caixa do dia sem fechamento reconhecido:", Object.keys(listed.rows[0] ?? {}).slice(0, 24).join(", "));
  }
  return boxes;
}

async function reportOrEmpty(
  creds: CellTechCredentials,
  slugs: string[],
  from: string,
  to: string,
  fetchImpl: typeof fetch,
): Promise<unknown | null> {
  try {
    return await firstReport(creds, slugs, from, to, fetchImpl);
  } catch (error) {
    console.error("[Cell Tech] relatório do caixa:", error instanceof Error ? error.message : error);
    return null;
  }
}

async function reportPagesOrEmpty(
  creds: CellTechCredentials,
  slugs: string[],
  query: Record<string, string>,
  fetchImpl: typeof fetch,
  label: string,
): Promise<{ body: unknown; ok: boolean }> {
  try {
    const report = await pagedReport(creds, slugs, query, fetchImpl);
    if (!report) return { body: null, ok: false };
    return { body: report.body, ok: report.complete };
  } catch (error) {
    console.error(`[Cell Tech] ${label}:`, error instanceof Error ? error.message : error);
    return { body: null, ok: false };
  }
}

async function listOrEmpty(
  creds: CellTechCredentials,
  path: string,
  query: Record<string, string>,
  fetchImpl: typeof fetch,
  label: string,
): Promise<{ rows: Record<string, unknown>[]; ok: boolean }> {
  try {
    const listed = await pagedList(creds, path, query, fetchImpl);
    return { rows: listed.rows, ok: listed.complete };
  } catch (error) {
    console.error(`[Cell Tech] ${label}:`, error instanceof Error ? error.message : error);
    return { rows: [], ok: false };
  }
}

async function loadOsDetailsForCost(
  creds: CellTechCredentials,
  rows: Record<string, unknown>[],
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>[]> {
  const details: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (osHasCost(row)) continue;
    const id = osRowId(row);
    const code = osRowCode(row);
    const key = id || code;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    try {
      let detail: Record<string, unknown> | null = null;
      if (id && id !== code) detail = await loadGestaoOrderDetail(creds, id, fetchImpl);
      if ((!detail || !osDetailMatches(row, detail)) && code) {
        const found = unwrapRows(await gestaoGet(creds, "ordens_servicos", {
          codigo: code,
          pagina: "1",
          limite: "20",
        }, fetchImpl)).find((item) => osRowCode(item) === code);
        const foundId = found ? osRowId(found) : "";
        if (foundId && foundId !== code) detail = await loadGestaoOrderDetail(creds, foundId, fetchImpl);
        else if (found) detail = found;
      }
      if (detail && osDetailMatches(row, detail)) details.push(detail);
    } catch (error) {
      console.error("[Cell Tech] custo da OS no caixa:", error instanceof Error ? error.message : error);
    }
  }
  return details;
}

async function listOsByExitDay(
  creds: CellTechCredentials,
  dayKey: string,
  fetchImpl: typeof fetch,
): Promise<{ rows: Record<string, unknown>[]; ok: boolean }> {
  try {
    const rows: Record<string, unknown>[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      try {
        const body = await gestaoGet(creds, "ordens_servicos", {
          data_inicio_e: dayKey,
          data_fim_e: dayKey,
          pagina: String(page),
          limite: String(PAGE_LIMIT),
        }, fetchImpl);
        const chunk = unwrapRows(body);
        rows.push(...chunk.filter((row) => osExitDay(row) === dayKey));
        const meta = reportMeta(body);
        const totalPages = Number(meta?.total_paginas ?? 0);
        if (chunk.length < PAGE_LIMIT) break;
        if (totalPages > 0 && page >= totalPages) break;
        if (page === MAX_PAGES && (totalPages === 0 || totalPages > MAX_PAGES)) {
          return { rows, ok: false };
        }
      } catch (error) {
        console.error("[Cell Tech] lista de OS com saída no dia:", error instanceof Error ? error.message : error);
        return { rows, ok: false };
      }
    }
    return { rows, ok: true };
  } catch (error) {
    console.error("[Cell Tech] lista de OS com saída no dia:", error instanceof Error ? error.message : error);
    return { rows: [], ok: false };
  }
}

async function loadOsByCodes(
  creds: CellTechCredentials,
  codes: string[],
  known: Record<string, unknown>[],
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>[]> {
  const have = new Set(known.map(osRowCode).filter(Boolean));
  const found: Record<string, unknown>[] = [];
  for (const code of codes) {
    if (!code || have.has(code)) continue;
    have.add(code);
    try {
      const body = await gestaoGet(creds, "ordens_servicos", {
        codigo: code,
        pagina: "1",
        limite: "20",
      }, fetchImpl);
      found.push(...unwrapRows(body).filter((row) => osRowCode(row) === code));
    } catch (error) {
      console.error("[Cell Tech] OS liquidada no caixa:", error instanceof Error ? error.message : error);
    }
  }
  return found;
}

export type CellTechCashDayReports = {
  dayKey: string;
  vendas: unknown;
  produtos: unknown;
  os: unknown;
  osLista: Record<string, unknown>[];
  osDetalhes: Record<string, unknown>[];
  recebimentos: Record<string, unknown>[];
  pagamentos: Record<string, unknown>[];
  recebimentosOk: boolean;
  pagamentosOk: boolean;
  vendasOk: boolean;
  osListaOk: boolean;
  osOk: boolean;
};

export async function loadCashDayReports(
  creds: CellTechCredentials,
  dayKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CellTechCashDayReports> {
  const vendasReport = await reportPagesOrEmpty(creds, SALES_REPORTS, {
    data_inicio: dayKey,
    data_fim: dayKey,
  }, fetchImpl, "relatório de vendas do caixa");
  const produtosReport = await reportPagesOrEmpty(creds, PRODUCT_REPORTS, {
    data_inicio: dayKey,
    data_fim: dayKey,
  }, fetchImpl, "relatório de produtos do caixa");
  const osReport = await reportPagesOrEmpty(creds, OS_REPORTS, {
    data_inicio: dayKey,
    data_fim: dayKey,
  }, fetchImpl, "relatório de OS do caixa");
  const vendas = vendasReport.body;
  const produtos = produtosReport.body;
  const os = osReport.body;
  const listed = await listOsByExitDay(creds, dayKey, fetchImpl);
  const recebimentos = await listOrEmpty(creds, "recebimentos", {
    data_inicio: dayKey,
    data_fim: dayKey,
  }, fetchImpl, "recebimentos do caixa");
  const pagamentos = await listOrEmpty(creds, "pagamentos", {
    data_inicio: dayKey,
    data_fim: dayKey,
  }, fetchImpl, "pagamentos do caixa");
  const paidCodes = recebimentos.rows.map(osCodeFromRecebimento).filter(Boolean);
  const paidSet = new Set(paidCodes);
  const fromCodes = await loadOsByCodes(
    creds,
    paidCodes,
    [...reportItems(os), ...listed.rows],
    fetchImpl,
  );
  const osLista = [...listed.rows, ...fromCodes];
  const detailCandidates = [
    ...reportItems(os),
    ...osLista,
    ...reportItems(vendas).filter((row) => String(row.tipo ?? "").replace(/[^a-z0-9]/gi, "").toUpperCase() === "OS"),
  ].filter((row) => osCandidateForDay(row, dayKey, paidSet));
  const osDetalhes = await loadOsDetailsForCost(creds, detailCandidates, fetchImpl);
  return {
    dayKey,
    vendas,
    produtos,
    os,
    osLista,
    osDetalhes,
    recebimentos: recebimentos.rows,
    pagamentos: pagamentos.rows,
    recebimentosOk: recebimentos.ok,
    pagamentosOk: pagamentos.ok,
    vendasOk: vendasReport.ok,
    osListaOk: listed.ok,
    osOk: osReport.ok,
  };
}

export async function loadCashMonthReports(
  creds: CellTechCredentials,
  from: string,
  to: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ vendas: unknown; produtos: unknown; os: unknown; osFailed: boolean }> {
  const vendas = await reportOrEmpty(creds, SALES_REPORTS, from, to, fetchImpl);
  const produtos = await reportOrEmpty(creds, PRODUCT_REPORTS, from, to, fetchImpl);
  let os: unknown = null;
  let osFailed = false;
  try {
    os = await firstReport(creds, OS_REPORTS, from, to, fetchImpl);
  } catch (error) {
    osFailed = true;
    console.warn("[Cell Tech] relatório de OS da semana ficou de fora:", error instanceof Error ? error.message : error);
  }
  return { vendas, produtos, os, osFailed };
}

const DRE_MAX_MONTHS = 12;

function parseMonthKey(value: string): { year: number; month: number } | null {
  const match = /^(\d{4})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return { year, month };
}

/** Período do DRE gerencial. Sem `baixado`: com `baixado=pg` o resultado sai errado. */
export function gestaoDreQuery(fromMonth: string, toMonth: string): { data_inicio: string; data_fim: string; tipo_data: "DM" } {
  const from = parseMonthKey(fromMonth);
  const to = parseMonthKey(toMonth);
  if (!from || !to) throw new GestaoClickError("O período do DRE precisa ser AAAA-MM.", 400);
  const span = (to.year - from.year) * 12 + (to.month - from.month) + 1;
  if (span < 1 || span > DRE_MAX_MONTHS) {
    throw new GestaoClickError("O DRE aceita no máximo 12 meses.", 400);
  }
  return {
    data_inicio: `${fromMonth.trim()}-01`,
    data_fim: monthBounds(`${toMonth.trim()}-01`).to,
    tipo_data: "DM",
  };
}

/** Até 12 meses. `loja_id` entra como nas outras chamadas. A resposta bruta segue para o parser. */
export async function loadGestaoDre(
  creds: CellTechCredentials,
  fromMonth: string,
  toMonth: string,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  return gestaoGet(creds, "relatorios/dre", gestaoDreQuery(fromMonth, toMonth), fetchImpl);
}
