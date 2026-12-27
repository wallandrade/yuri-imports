import { timingSafeEqual } from "crypto";
import { desc, eq, sql } from "drizzle-orm";
import { mysqlAffectedRows } from "./mysql-affected-rows";
import { isDeliveredStatus, isInTransitStatus } from "./envioecom";
import { isOutForDeliveryStatus } from "./order-out-for-delivery-whatsapp";
import { toWhatsappPhone } from "./order-paid-whatsapp";
import { envioecomTrackingUrl } from "./order-tracking-whatsapp";
import { isCustomerTrackingCode } from "./reportana-payload";
import { isSuperfreteDelivered, isSuperfretePosted } from "./superfrete-status";
import { trySupportAiReply } from "./whatsapp-support-ai";
import { STORE_ORIGIN } from "./whatsapp-line";
import {
  SUPPORT_PIX_KEY_ID,
  defaultSupportMenu,
  parseSupportMenu,
  supportMenuFollowup,
  supportMenuItems,
  supportMenuSaveError,
  WHATSAPP_SUPPORT_MENU_SETTING,
  type SupportMenuConfig,
  type SupportMenuItem,
} from "./whatsapp-support-menu";

export const N8N_SUPPORT_WEBHOOK_SETTING = "n8n_support_webhook_url";
export const N8N_SUPPORT_MENU_WEBHOOK_SETTING = "n8n_support_menu_webhook_url";
export const N8N_SUPPORT_TOKEN_SETTING = "n8n_whatsapp_support_token";
const MAX_ORDERS = 3;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 20;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

const FLOOD_TEXT = "Recebi muitas mensagens agora. Espera um minuto e tenta de novo.";
export const SUPPORT_HUMAN_HANDOFF_TEXT = "Vou te passar para um atendente, já já alguém te responde.";
const NUDGE_COOLDOWN_DEFAULT_MS = 30 * 60 * 1000;
/** Logo depois do menu, a frase solta não ganha o aviso "Toque em Ver opções". O cliente ainda nem viu a lista. */
export const SUPPORT_MENU_NUDGE_GRACE_MS = 60 * 1000;
const STORE_LINES_TTL_MS = 60_000;

const rateBuckets = new Map<string, { count: number; resetAt: number; warned: boolean }>();
let storeLinesCache: { at: number; phones: string[] } | null = null;

export type SupportIntent =
  | { kind: "menu" }
  | { kind: "order"; orderNumber: number }
  | { kind: "document"; document: string }
  | { kind: "confirm"; orderNumber: number; document: string }
  | { kind: "unknown" };

export type SupportInbound = {
  phone: string;
  text: string;
  choiceId: string;
  instanceId: string;
  fromMe: boolean;
  /** Vídeo, foto, áudio, figurinha, documento ou ligação. */
  media: boolean;
  /** Mensagem saída da loja numa conversa de cliente. Grupo e recibo de entrega ficam de fora. */
  manualCandidate: boolean;
  skip: boolean;
};

export type SupportStep = "menu" | "problem_menu" | "await_lookup" | "await_problem" | "await_cpf" | "human";

export type SupportSession = {
  step: SupportStep;
  problem: string | null;
  orderNumber?: number | null;
  /** Avisos já enviados sem o cliente tocar numa opção. */
  nudgeCount?: number;
  /** Epoch ms do último aviso. */
  lastNudgeAt?: number | null;
  /** Epoch ms do último pedido de CPF. */
  lastCpfPromptAt?: number | null;
  /** Epoch ms da frase "número ou CPF". Não é a trava do pedido de CPF. */
  lastUnknownPromptAt?: number | null;
};

export type SupportOption = {
  id: string;
  title: string;
  description: string;
};

export type SupportTurn =
  | { kind: "text"; message: string; session: SupportSession }
  | { kind: "nudge"; message: string; session: SupportSession }
  | { kind: "list"; message: string; buttonLabel: string; title: string; options: SupportOption[]; session: SupportSession }
  | { kind: "lookup"; intent: Extract<SupportIntent, { kind: "order" | "document" | "confirm" }>; followup: string; session: SupportSession }
  | { kind: "silent"; session: SupportSession };

export type SupportOrderView = {
  orderNumber?: number | null;
  clientName?: string | null;
  status?: string | null;
  total?: string | number | null;
  /** Motoboy com Pix só da entrega: o cliente paga isto quando o motoboy chegar. */
  amountDueOnDelivery?: string | number | null;
  products?: unknown;
  envioecomStatus?: string | null;
  superfreteStatus?: string | null;
  trackingCode?: string | null;
  envioecomBarcode?: string | null;
  superfreteTracking?: string | null;
  packages?: Array<{
    envioecomStatus?: string | null;
    superfreteStatus?: string | null;
    envioecomBarcode?: string | null;
    superfreteTracking?: string | null;
  }>;
};

function digitsOnly(value: string): string {
  return String(value || "").replace(/\D/g, "");
}

const ASK_CPF_MESSAGE = "Para eu localizar com segurança, me envia o CPF da compra, só os números.";

/** CPF da compra, sem máscara. Outro documento não libera o pedido. */
export function supportDocumentMatches(stored: string | null | undefined, given: string): boolean {
  const left = digitsOnly(String(stored || ""));
  const right = digitsOnly(given);
  return left.length === 11 && left === right;
}

function readText(body: Record<string, unknown>): string {
  const text = body.text;
  if (typeof text === "string") return text.trim();
  if (text && typeof text === "object") {
    const message = (text as { message?: unknown }).message;
    if (typeof message === "string") return message.trim();
  }
  if (typeof body.message === "string") return body.message.trim();
  return "";
}

function readChoiceId(body: Record<string, unknown>): string {
  const list = body.listResponseMessage;
  if (list && typeof list === "object") {
    const row = list as { selectedRowId?: unknown; title?: unknown; message?: unknown };
    return String(row.selectedRowId || row.title || row.message || "").trim();
  }
  const buttons = body.buttonsResponseMessage;
  if (buttons && typeof buttons === "object") {
    const row = buttons as { buttonId?: unknown; message?: unknown };
    return String(row.buttonId || row.message || "").trim();
  }
  return "";
}

function readPhone(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return toWhatsappPhone(String(value));
  return "";
}

function readMediaCaption(body: Record<string, unknown>): string {
  const top = body.caption;
  if (typeof top === "string" && top.trim()) return top.trim();
  for (const key of ["image", "video", "document"]) {
    const block = body[key];
    if (!block || typeof block !== "object") continue;
    const caption = (block as { caption?: unknown }).caption;
    if (typeof caption === "string" && caption.trim()) return caption.trim();
  }
  return "";
}

function readFromMe(value: unknown): boolean {
  return value === true || value === 1 || value === "true";
}

const SUPPORT_MEDIA_KEYS = ["image", "video", "audio", "document", "sticker", "ptt", "voice"] as const;

function inboundHasMedia(row: Record<string, unknown>): boolean {
  for (const key of SUPPORT_MEDIA_KEYS) {
    const value = row[key];
    if (value && typeof value === "object") return true;
  }
  return /call/i.test(String(row.type || ""));
}

function phoneDigits(raw: string): string {
  return String(raw || "").replace(/\D/g, "").replace(/^0+/, "");
}

/** A frase do limite, se voltar, não pode gerar outra resposta. */
export function isSupportFloodText(text: string): boolean {
  return text.trim() === FLOOD_TEXT;
}

/** Atendente que não deve receber o menu. O n8n continua recebendo; a loja não responde. */
export const ATTENDANT_LINE_PHONES = ["5511917739912", "5541996554887", "5545999127358"];

/** Telefone de vendedor ou do checkout. Os dois números da loja não se respondem. */
export function isStoreLinePhone(phone: string, lineNumbers: readonly string[]): boolean {
  const got = phoneDigits(phone);
  if (got.length < 10) return false;
  return lineNumbers.some((raw) => {
    const known = phoneDigits(raw);
    if (known.length < 10) return false;
    if (got === known) return true;
    const shorter = Math.min(got.length, known.length);
    return shorter >= 10 && (got.endsWith(known) || known.endsWith(got));
  });
}

/** Mensagem recebida da Z-API, ou um corpo simples { phone, text }. */
export function readSupportInbound(body: unknown): SupportInbound {
  const row = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const phone = readPhone(row.phone);
  const type = String(row.type || "").trim();
  const instanceId = String(row.instanceId || row.instance_id || "").trim();
  const fromMe = readFromMe(row.fromMe);
  const group = row.isGroup === true || row.isNewsletter === true;
  const foreignType = type.length > 0 && !/received/i.test(type);
  const skip = fromMe || group || foreignType;
  const text = readText(row) || (fromMe ? readMediaCaption(row) : "");
  return {
    phone,
    text,
    choiceId: readChoiceId(row),
    instanceId,
    fromMe,
    media: inboundHasMedia(row),
    manualCandidate: fromMe && !group && !foreignType,
    skip,
  };
}

/** Resumo seguro para o log. Não inclui token, texto nem o telefone inteiro. */
export function supportInboundLog(body: unknown, tokenOk: boolean): Record<string, unknown> {
  const row = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const inbound = readSupportInbound(body);
  return {
    tokenOk,
    keys: Object.keys(row).slice(0, 20),
    phoneType: row.phone == null ? "missing" : typeof row.phone,
    phoneTail: inbound.phone ? inbound.phone.slice(-4) : "",
    instanceTail: inbound.instanceId ? inbound.instanceId.slice(-4) : "",
    type: String(row.type || ""),
    fromMe: readFromMe(row.fromMe),
    isGroup: row.isGroup === true,
    isNewsletter: row.isNewsletter === true,
    manual: inbound.manualCandidate,
    skip: inbound.skip || !inbound.phone,
    textLen: inbound.text.length,
    choice: inbound.choiceId ? "yes" : "",
  };
}

function plain(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[!?.]+/g, "")
    .trim()
    .toLowerCase();
}

function isGreeting(raw: string): boolean {
  return /^(oi|ola|menu|bom dia|boa tarde|boa noite|ajuda|inicio|hi|hello)$/.test(plain(raw));
}

const SUPPORT_ACK_WORDS = new Set([
  "obrigado",
  "obrigada",
  "obg",
  "vlw",
  "valeu",
  "ok",
  "blz",
  "beleza",
  "chegou",
  "recebi",
  "perfeito",
  "show",
]);

/** Agradecimento ou confirmação curta. Não é pedido de ajuda. */
export function isSupportAcknowledgement(raw: string | null | undefined): boolean {
  const text = String(raw || "").trim();
  if (!text) return false;
  const hadThanksEmoji = /[\u{1F64F}\u{1F44D}]/u.test(text);
  const words = text
    .replace(/\uFE0F/g, "")
    .replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "")
    .replace(/[\u{1F64F}\u{1F44D}]/gu, " ")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return hadThanksEmoji;
  if (words.length === 2 && words[0] === "muito" && (words[1] === "obrigado" || words[1] === "obrigada")) return true;
  return words.every((word) => SUPPORT_ACK_WORDS.has(word));
}

/** Marca de aviso que libera o "Toque em Ver opções" só depois da folga do menu, sem mudar o intervalo de depois. */
export function supportMenuNudgeMark(menuAt: number, cooldownMs: number): number {
  return menuAt - cooldownMs + SUPPORT_MENU_NUDGE_GRACE_MS;
}

/** Minutos em `SUPPORT_NUDGE_COOLDOWN_MIN`. Vazio ou inválido volta para 30. */
export function supportNudgeCooldownMs(raw = process.env.SUPPORT_NUDGE_COOLDOWN_MIN): number {
  const text = String(raw ?? "").trim();
  if (!text) return NUDGE_COOLDOWN_DEFAULT_MS;
  const minutes = Number(text);
  if (!Number.isFinite(minutes) || minutes <= 0) return NUDGE_COOLDOWN_DEFAULT_MS;
  return Math.round(minutes * 60 * 1000);
}

const CPF_PROMPT_COOLDOWN_DEFAULT_MS = 120 * 60 * 1000;

/** Minutos em `SUPPORT_CPF_PROMPT_COOLDOWN_MIN`. Vazio ou inválido volta para 120. */
export function supportCpfPromptCooldownMs(raw = process.env.SUPPORT_CPF_PROMPT_COOLDOWN_MIN): number {
  const text = String(raw ?? "").trim();
  if (!text) return CPF_PROMPT_COOLDOWN_DEFAULT_MS;
  const minutes = Number(text);
  if (!Number.isFinite(minutes) || minutes <= 0) return CPF_PROMPT_COOLDOWN_DEFAULT_MS;
  return Math.round(minutes * 60 * 1000);
}

/** O pedido de CPF cabe agora. `lastAt` nulo sempre cabe. */
export function cpfPromptIsDue(lastAt: number | null | undefined, now: number, cooldownMs: number): boolean {
  if (lastAt == null) return true;
  return now - lastAt >= cooldownMs;
}

/** Segundo local, sem milissegundos. A gravação e a devolução usam o mesmo texto. */
export function cpfPromptStamp(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

/** Frase solta no menu inicial. Saudação, opção, CPF e atendente ficam de fora. */
export function isSupportAiCandidate(input: { text?: string | null; choiceId?: string | null; session?: SupportSession | null }): boolean {
  const text = String(input.text || "").trim();
  if (text.length < 8) return false;
  if (String(input.choiceId || "").trim()) return false;
  if (isGreeting(text)) return false;
  const step = input.session?.step;
  if (step && step !== "menu") return false;
  return true;
}

function optionByLooseText(raw: string, options: SupportOption[]): string | null {
  const value = plain(raw).replace(/^\d+\s*-\s*/, "");
  const hit = options.find((option) => plain(option.title) === value || option.id === value);
  if (hit) return hit.id;
  const number = plain(raw).match(/^(\d+)\b/);
  if (!number) return null;
  const index = Number(number[1]) - 1;
  return options[index]?.id || null;
}

function toOption(item: SupportMenuItem): SupportOption {
  return { id: item.id, title: item.title, description: item.description };
}

function findMenuItem(menu: SupportMenuConfig, id: string | null | undefined): SupportMenuItem | null {
  const target = String(id || "").trim();
  if (!target) return null;
  return supportMenuItems(menu).find((item) => item.id === target) || null;
}

function activeItems(menu: SupportMenuConfig, session: SupportSession): SupportMenuItem[] {
  if (session.step !== "problem_menu") return menu.items;
  const parent = findMenuItem(menu, session.problem);
  if (parent?.action === "list" && parent.items?.length) return parent.items;
  const firstList = menu.items.find((item) => item.action === "list" && item.items?.length);
  return firstList?.items || menu.items;
}

function isPixKeyText(raw: string): boolean {
  const value = plain(raw).replace(/\s+/g, " ");
  return value === "pix" || value === "chave pix" || value === "chavepix";
}

function resolveChoice(choiceId: string, text: string, step: SupportStep, menu: SupportMenuConfig, session: SupportSession): string | null {
  const direct = String(choiceId || "").trim();
  if (direct && supportMenuItems(menu).some((item) => item.id === direct)) return direct;
  if (step === "await_lookup" || step === "await_problem" || step === "await_cpf" || step === "human") return null;
  const options = activeItems(menu, session).map(toOption);
  const loose = optionByLooseText(direct || text, options);
  if (loose) return loose;
  if (isPixKeyText(direct || text) && options.some((option) => option.id === SUPPORT_PIX_KEY_ID)) return SUPPORT_PIX_KEY_ID;
  return null;
}

function menuSession(): SupportSession {
  return { step: "menu", problem: null, orderNumber: null, nudgeCount: 0, lastNudgeAt: null, lastCpfPromptAt: null, lastUnknownPromptAt: null };
}

function humanSession(): SupportSession {
  return { step: "human", problem: null, orderNumber: null, nudgeCount: 0, lastNudgeAt: null, lastCpfPromptAt: null, lastUnknownPromptAt: null };
}

function keepNudge(session: SupportSession): SupportSession {
  return {
    step: session.step,
    problem: session.problem,
    orderNumber: session.orderNumber ?? null,
    nudgeCount: session.nudgeCount ?? 0,
    lastNudgeAt: session.lastNudgeAt ?? null,
    lastCpfPromptAt: session.lastCpfPromptAt ?? null,
    lastUnknownPromptAt: session.lastUnknownPromptAt ?? null,
  };
}

function keepCpf(session: SupportSession, orderNumber = session.orderNumber ?? null): SupportSession {
  return {
    ...keepNudge(session),
    step: "await_cpf",
    orderNumber,
  };
}

function askCpf(session: SupportSession, orderNumber: number, now: number, cooldownMs: number): SupportTurn {
  const next = keepCpf(session, orderNumber);
  if (!cpfPromptIsDue(session.lastCpfPromptAt, now, cooldownMs)) {
    return { kind: "silent", session: next };
  }
  return {
    kind: "text",
    message: ASK_CPF_MESSAGE,
    session: { ...next, lastCpfPromptAt: now },
  };
}

function mainList(menu: SupportMenuConfig): SupportTurn {
  return {
    kind: "list",
    title: menu.listTitle,
    buttonLabel: menu.buttonLabel,
    message: menu.greeting,
    options: menu.items.map(toOption),
    session: menuSession(),
  };
}

function listAlreadyOpen(session: SupportSession | null | undefined): session is SupportSession {
  return session?.step === "menu" || session?.step === "problem_menu";
}

function nudgeButtonLabel(menu: SupportMenuConfig, session: SupportSession): string {
  if (session.step === "problem_menu") {
    const parent = findMenuItem(menu, session.problem);
    const label = String(parent?.buttonLabel || "").trim();
    if (label) return label;
  }
  return String(menu.buttonLabel || "").trim() || "Ver opções";
}

/** A lista já está na conversa. A frase solta não manda o menu de novo. */
function nudgeTurn(menu: SupportMenuConfig, session: SupportSession, now: number): SupportTurn {
  const label = nudgeButtonLabel(menu, session);
  return {
    kind: "nudge",
    message: `Toque em ${label} acima e escolha sua opção.`,
    session: {
      ...keepNudge(session),
      nudgeCount: (session.nudgeCount ?? 0) + 1,
      lastNudgeAt: now,
    },
  };
}

function looseMenuTurn(
  menu: SupportMenuConfig,
  session: SupportSession,
  input: { text: string; media?: boolean; now: number; cooldownMs: number },
): SupportTurn {
  const text = String(input.text || "");
  if (input.media || !text.trim() || isSupportAcknowledgement(text)) {
    return { kind: "silent", session: keepNudge(session) };
  }
  if ((session.nudgeCount ?? 0) >= 2) {
    return { kind: "text", message: SUPPORT_HUMAN_HANDOFF_TEXT, session: humanSession() };
  }
  const last = session.lastNudgeAt ?? null;
  if (last != null && input.now - last < input.cooldownMs) {
    return { kind: "silent", session: keepNudge(session) };
  }
  return nudgeTurn(menu, session, input.now);
}

function turnForItem(item: SupportMenuItem): SupportTurn {
  if (item.action === "lookup") {
    return { kind: "text", message: item.message, session: { step: "await_lookup", problem: null } };
  }
  if (item.action === "text") {
    return { kind: "text", message: item.message, session: menuSession() };
  }
  if (item.action === "human") {
    return { kind: "text", message: item.message, session: humanSession() };
  }
  if (item.action === "handoff") {
    return { kind: "text", message: item.message, session: { step: "await_problem", problem: item.id } };
  }
  return {
    kind: "list",
    title: item.listTitle || item.title,
    buttonLabel: item.buttonLabel || "Ver opções",
    message: item.message,
    options: (item.items || []).map(toOption),
    session: { step: "problem_menu", problem: item.id },
  };
}

/** Oi abre o menu uma vez. Com a lista já aberta, o aviso sai no máximo uma vez no intervalo. Mídia e agradecimento ficam em silêncio. Número e CPF só depois de Meu pedido. Atendente cala o menu por 2 horas. */
export function decideSupportTurn(input: {
  text?: string | null;
  choiceId?: string | null;
  session?: SupportSession | null;
  media?: boolean;
  now?: number;
  cooldownMs?: number;
  cpfCooldownMs?: number;
}, menu?: SupportMenuConfig | null): SupportTurn {
  const config = menu ? (supportMenuSaveError(menu).menu ?? defaultSupportMenu()) : defaultSupportMenu();
  const session = input.session?.step ? input.session : menuSession();
  const text = String(input.text || "");
  const choiceId = String(input.choiceId || "");
  const now = input.now ?? Date.now();
  const cooldownMs = input.cooldownMs ?? supportNudgeCooldownMs();
  const cpfCooldownMs = input.cpfCooldownMs ?? supportCpfPromptCooldownMs();
  if (session.step === "human") {
    const tapped = choiceId.trim();
    if (!supportMenuItems(config).some((item) => item.id === tapped)) {
      return { kind: "silent", session: humanSession() };
    }
  }
  if (!choiceId && isGreeting(text) && session.step !== "await_cpf" && !listAlreadyOpen(input.session)) {
    return mainList(config);
  }

  const choice = resolveChoice(choiceId, text, session.step, config, session);
  const picked = choice ? findMenuItem(config, choice) : null;
  if (picked) return turnForItem(picked);

  if (session.step === "await_cpf") {
    const intent = classifySupportText(text);
    if (intent.kind === "order") return askCpf(session, intent.orderNumber, now, cpfCooldownMs);
    const orderNumber = Number(session.orderNumber);
    if (intent.kind === "document" && Number.isSafeInteger(orderNumber) && orderNumber > 0) {
      const handoffItem = session.problem ? findMenuItem(config, session.problem) : null;
      const followup = handoffItem
        ? supportMenuFollowup(handoffItem)
        : session.problem
          ? "\n\nVou passar para o atendente olhar esse caso."
          : "";
      return {
        kind: "lookup",
        intent: { kind: "confirm", orderNumber, document: intent.document },
        followup,
        session: session.problem ? humanSession() : menuSession(),
      };
    }
    if (!cpfPromptIsDue(session.lastCpfPromptAt, now, cpfCooldownMs)) {
      return { kind: "silent", session: keepCpf(session) };
    }
    return {
      kind: "text",
      message: ASK_CPF_MESSAGE,
      session: { ...keepCpf(session), lastCpfPromptAt: now },
    };
  }

  if (session.step === "await_lookup" || session.step === "await_problem") {
    const intent = classifySupportText(text);
    if (intent.kind === "order") return askCpf(session, intent.orderNumber, now, cpfCooldownMs);
    if (intent.kind === "document") {
      const handoff = session.step === "await_problem";
      const handoffItem = handoff ? findMenuItem(config, session.problem) : null;
      const followup = !handoff
        ? ""
        : handoffItem
          ? supportMenuFollowup(handoffItem)
          : "\n\nVou passar para o atendente olhar esse caso.";
      return {
        kind: "lookup",
        intent,
        followup,
        session: handoff ? humanSession() : menuSession(),
      };
    }
    if (!cpfPromptIsDue(session.lastUnknownPromptAt, now, cpfCooldownMs)) {
      return { kind: "silent", session: keepNudge(session) };
    }
    return {
      kind: "text",
      message: buildSupportUnknownMessage(),
      session: { ...keepNudge(session), lastUnknownPromptAt: now },
    };
  }

  if (listAlreadyOpen(input.session)) {
    return looseMenuTurn(config, input.session, { text, media: input.media, now, cooldownMs });
  }
  return mainList(config);
}

export function supportListText(turn: Extract<SupportTurn, { kind: "list" }>): string {
  const lines = turn.options.map((option, index) => `${index + 1} - ${option.title}`);
  return `${turn.message}\n\n${lines.join("\n")}`;
}

function comparableSupportText(value: string): string {
  return value
    .replace(/https:\/\/(?:www\.)?(?:yury-imports\.com|yuri-imports-py\.com|imports-py\.com)(?:\/(?:yuri|poly))?\b/g, STORE_ORIGIN)
    .replace(/https:\/\/(?:www\.)?compras-yu\.com\/(?:yuri|poly)\b/g, STORE_ORIGIN)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function supportBotTexts(menu: SupportMenuConfig): Set<string> {
  const raw = [
    menu.greeting,
    ASK_CPF_MESSAGE,
    buildSupportNotFoundMessage(),
    buildSupportUnknownMessage(),
    FLOOD_TEXT,
    SUPPORT_HUMAN_HANDOFF_TEXT,
    `Toque em ${menu.buttonLabel || "Ver opções"} acima e escolha sua opção.`,
    supportListText({
      kind: "list",
      title: menu.listTitle,
      buttonLabel: menu.buttonLabel,
      message: menu.greeting,
      options: menu.items.map(toOption),
      session: menuSession(),
    }),
  ];
  for (const item of supportMenuItems(menu)) {
    if (item.message) raw.push(item.message);
    if (item.followup) raw.push(item.followup);
    if (item.action !== "list") continue;
    const label = item.buttonLabel || "Ver opções";
    raw.push(`Toque em ${label} acima e escolha sua opção.`);
    raw.push(supportListText({
      kind: "list",
      title: item.listTitle || item.title,
      buttonLabel: label,
      message: item.message,
      options: (item.items || []).map(toOption),
      session: { step: "problem_menu", problem: item.id },
    }));
  }
  return new Set(raw.map(comparableSupportText).filter(Boolean));
}

/** Aviso da loja que volta no webhook. Não é a pessoa digitando. */
function isAutomaticStoreNotice(text: string): boolean {
  const folded = comparableSupportText(text);
  if (!folded) return false;
  if (folded.includes("toque em ") && folded.includes("acima e escolha sua opcao")) return true;
  if (folded.includes("vou te passar para um atendente")) return true;
  if (folded.includes("compra foi confirmada")) return true;
  if (folded.includes("codigo de rastreio chegou")) return true;
  if (folded.includes("pedido foi postado")) return true;
  if (folded.includes("pedido foi entregue")) return true;
  if (folded.includes("pedido saiu para entrega")) return true;
  if (folded.includes("comunicado oficial")) return true;
  if (folded.includes("filmagem completa da abertura")) return true;
  if (folded.includes(`pode ver em ${STORE_ORIGIN}`)) return true;
  if (folded.includes("qual produto voce quer saber o valor")) return true;
  if (folded.includes("tem mais de um parecido")) return true;
  if (/pedido #\d+/.test(folded) && (folded.includes("pagamento:") || folded.includes("situacao:") || folded.includes("produtos:"))) return true;
  if (/^achei \d+ pedido/.test(folded)) return true;
  return false;
}

/** Texto escrito na conversa, fora do menu e dos avisos automáticos. */
export function isAttendantManualText(text: string, menu?: SupportMenuConfig | null): boolean {
  const value = String(text || "").trim();
  if (!value) return false;
  if (isAutomaticStoreNotice(value)) return false;
  const config = menu ? (supportMenuSaveError(menu).menu ?? defaultSupportMenu()) : defaultSupportMenu();
  return !supportBotTexts(config).has(comparableSupportText(value));
}

export function classifySupportText(raw: string | null | undefined): SupportIntent {
  const text = String(raw || "").trim().toLowerCase();
  if (!text) return { kind: "unknown" };
  const greeting = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[!?.]+/g, "")
    .trim();
  if (/^(oi|ola|menu|bom dia|boa tarde|boa noite|ajuda|inicio|hi|hello)$/.test(greeting)) {
    return { kind: "menu" };
  }
  const digits = digitsOnly(text);
  if (digits.length === 11) return { kind: "document", document: digits };
  if (digits.length >= 1 && digits.length <= 10) {
    const orderNumber = Number(digits);
    if (Number.isSafeInteger(orderNumber) && orderNumber > 0) return { kind: "order", orderNumber };
  }
  return { kind: "unknown" };
}

export function supportTokensMatch(expected: string, got: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(got);
  if (left.length < 8 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function supportPaymentLabel(status: string | null | undefined): string {
  const value = String(status || "").trim().toLowerCase();
  if (value === "paid" || value === "completed") return "pago";
  if (value === "cancelled" || value === "canceled" || value === "cancelado") return "cancelado";
  return "pendente";
}

function money(value: string | number | null | undefined): string {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "";
  return amount.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function readProducts(raw: unknown): Array<Record<string, unknown>> {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
}

function itemLabel(item: Record<string, unknown>): string {
  const fallback = String(item.name || item.title || "Produto").trim() || "Produto";
  const selected = item.selectedVariants;
  if (!Array.isArray(selected) || selected.length === 0) return fallback;
  const groups: string[] = [];
  const byName = new Map<string, string[]>();
  for (const entry of selected) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const groupName = String(row.groupName ?? "").trim();
    const option = String(row.option ?? "").trim();
    if (!groupName || !option) continue;
    const current = byName.get(groupName);
    if (!current) {
      byName.set(groupName, [option]);
      groups.push(groupName);
      continue;
    }
    current.push(option);
  }
  const label = groups.map((groupName) => (byName.get(groupName) ?? []).join(", ")).filter(Boolean).join(" / ");
  return label || fallback;
}

function productLines(raw: unknown): string {
  const products = readProducts(raw);
  if (products.length === 0) return "Produto";
  return products
    .map((item) => `${Number(item.quantity) || 1}x ${itemLabel(item)}`)
    .join("\n");
}

function trackingCodes(order: SupportOrderView): string[] {
  const codes: string[] = [];
  const push = (raw: string | null | undefined) => {
    const code = String(raw || "").trim();
    if (!isCustomerTrackingCode(code) || codes.includes(code)) return;
    codes.push(code);
  };
  push(order.envioecomBarcode);
  push(order.trackingCode);
  push(order.superfreteTracking);
  for (const pkg of order.packages || []) {
    push(pkg.envioecomBarcode);
    push(pkg.superfreteTracking);
  }
  return codes;
}

function statusesOf(order: SupportOrderView): string[] {
  return [
    order.envioecomStatus,
    order.superfreteStatus,
    ...(order.packages || []).flatMap((pkg) => [pkg.envioecomStatus, pkg.superfreteStatus]),
  ].map((status) => String(status || "").trim()).filter(Boolean);
}

export function supportSituationLabel(order: SupportOrderView): string {
  const statuses = statusesOf(order);
  if (statuses.some((status) => isDeliveredStatus(status) || isSuperfreteDelivered(status))) return "Entregue";
  if (statuses.some((status) => isOutForDeliveryStatus(status))) return "Saiu para entrega";
  if (statuses.some((status) => isInTransitStatus(status) || (isSuperfretePosted(status) && !isSuperfreteDelivered(status)))) {
    return "Postado";
  }
  const payment = supportPaymentLabel(order.status);
  if (payment === "pago") return "Em preparação";
  if (payment === "cancelado") return "Cancelado";
  return "Aguardando pagamento";
}

export function buildSupportNotFoundMessage(): string {
  return "Não achei pedido com esse dado. Confere o número do pedido ou o CPF e envia de novo, só os números.";
}

export function buildSupportUnknownMessage(): string {
  return "Me envia só o número do pedido ou o CPF da compra, sem ponto e sem traço.";
}

export function buildSupportOrderMessage(order: SupportOrderView): string {
  const reference = order.orderNumber != null && Number(order.orderNumber) > 0
    ? String(order.orderNumber)
    : "-";
  const name = String(order.clientName || "").trim().split(/\s+/)[0] || "Cliente";
  const total = money(order.total);
  const codes = trackingCodes(order);
  const trackingLines = codes.length === 0
    ? ["Rastreio: ainda não saiu"]
    : codes.flatMap((code) => {
        const link = envioecomTrackingUrl(code);
        return [`Rastreio: ${code}`, link].filter(Boolean);
      });
  const lines = [
    `*Pedido #${reference}*`,
    name,
    "",
    "Produtos:",
    productLines(order.products),
    "",
    total ? `Total: ${total}` : "",
    Number(order.amountDueOnDelivery) >= 0.01 ? `A pagar na entrega (motoboy): ${money(order.amountDueOnDelivery)}` : "",
    `Pagamento: ${supportPaymentLabel(order.status)}`,
    `Situação: ${supportSituationLabel(order)}`,
    ...trackingLines,
  ].filter((line) => line !== "");
  return lines.join("\n");
}

export function buildSupportOrdersMessage(orders: SupportOrderView[], truncated: boolean): string {
  const blocks = orders.map((order) => buildSupportOrderMessage(order));
  const head = orders.length === 1
    ? ""
    : `Achei ${orders.length} pedido(s) neste CPF:\n\n`;
  const tail = truncated ? "\n\nMostrei os mais recentes. Se o seu não está aqui, envia o número do pedido." : "";
  return `${head}${blocks.join("\n\n")}${tail}`;
}

/** ok segue o menu. warn manda o aviso uma vez. block não responde mais nessa janela. */
export function supportRateDecision(phone: string, now = Date.now()): "ok" | "warn" | "block" {
  const current = rateBuckets.get(phone);
  if (!current || current.resetAt <= now) {
    rateBuckets.set(phone, { count: 1, resetAt: now + RATE_WINDOW_MS, warned: false });
    return "ok";
  }
  if (current.count >= RATE_MAX) {
    if (current.warned) return "block";
    current.warned = true;
    return "warn";
  }
  current.count += 1;
  return "ok";
}

async function storeLinePhones(): Promise<string[]> {
  const now = Date.now();
  if (storeLinesCache && now - storeLinesCache.at < STORE_LINES_TTL_MS) return storeLinesCache.phones;
  try {
    const { db, sellersTable, siteSettingsTable } = await import("@workspace/db");
    const { inArray } = await import("drizzle-orm");
    const [sellers, settings] = await Promise.all([
      db.select({ whatsapp: sellersTable.whatsapp }).from(sellersTable),
      db
        .select({ value: siteSettingsTable.value })
        .from(siteSettingsTable)
        .where(inArray(siteSettingsTable.key, [
          "checkout_store_whatsapp_number",
          "checkout_raffle_whatsapp_number",
        ])),
    ]);
    const phones = [
      ...ATTENDANT_LINE_PHONES,
      ...sellers.map((row) => String(row.whatsapp || "")),
      ...settings.map((row) => String(row.value || "")),
    ];
    storeLinesCache = { at: now, phones };
    return phones;
  } catch (err) {
    console.warn("[WhatsApp atendimento] números da loja", err instanceof Error ? err.message : err);
    return storeLinesCache?.phones ?? [];
  }
}

async function database() {
  const { db, pool, ordersTable, siteSettingsTable, whatsappSupportSessionsTable } = await import("@workspace/db");
  return { db, pool, ordersTable, siteSettingsTable, whatsappSupportSessionsTable };
}

async function settingValue(key: string): Promise<string> {
  const { db, siteSettingsTable } = await database();
  const rows = await db
    .select({ value: siteSettingsTable.value })
    .from(siteSettingsTable)
    .where(eq(siteSettingsTable.key, key))
    .limit(1);
  return String(rows[0]?.value || "").trim();
}

export async function supportToken(): Promise<string> {
  const fromEnv = String(process.env.N8N_WHATSAPP_SUPPORT_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  return settingValue(N8N_SUPPORT_TOKEN_SETTING);
}

export async function supportWebhookUrl(line: "poly" | "main" = "main"): Promise<string> {
  const { resolveSupportWebhookUrl } = await import("./whatsapp-line");
  return resolveSupportWebhookUrl({
    line,
    env: "N8N_SUPPORT_WEBHOOK_URL",
    setting: N8N_SUPPORT_WEBHOOK_SETTING,
    envPoly: "N8N_SUPPORT_WEBHOOK_URL_POLY",
    settingPoly: "n8n_support_webhook_url_poly",
  });
}

export async function supportMenuWebhookUrl(line: "poly" | "main" = "main"): Promise<string> {
  const { resolveSupportWebhookUrl } = await import("./whatsapp-line");
  return resolveSupportWebhookUrl({
    line,
    env: "N8N_SUPPORT_MENU_WEBHOOK_URL",
    setting: N8N_SUPPORT_MENU_WEBHOOK_SETTING,
    envPoly: "N8N_SUPPORT_MENU_WEBHOOK_URL_POLY",
    settingPoly: "n8n_support_menu_webhook_url_poly",
  });
}

function isSupportStep(value: string): value is SupportStep {
  return value === "menu" || value === "problem_menu" || value === "await_lookup" || value === "await_problem" || value === "await_cpf" || value === "human";
}

async function loadSession(phone: string): Promise<SupportSession | null> {
  const { db, whatsappSupportSessionsTable } = await database();
  const rows = await db
    .select()
    .from(whatsappSupportSessionsTable)
    .where(eq(whatsappSupportSessionsTable.phone, phone))
    .limit(1);
  const row = rows[0];
  if (!row || !isSupportStep(row.step)) return null;
  const updated = row.updatedAt instanceof Date ? row.updatedAt.getTime() : 0;
  if (!updated || Date.now() - updated > SESSION_TTL_MS) return null;
  const pending = Number(row.pendingOrder);
  const nudgeCount = Number(row.nudgeCount);
  const lastNudge = row.lastNudgeAt instanceof Date ? row.lastNudgeAt.getTime() : null;
  const lastCpf = row.lastCpfPromptAt instanceof Date ? row.lastCpfPromptAt.getTime() : null;
  const lastUnknown = row.lastUnknownPromptAt instanceof Date ? row.lastUnknownPromptAt.getTime() : null;
  return {
    step: row.step,
    problem: row.problem || null,
    orderNumber: Number.isSafeInteger(pending) && pending > 0 ? pending : null,
    nudgeCount: Number.isFinite(nudgeCount) && nudgeCount > 0 ? Math.floor(nudgeCount) : 0,
    lastNudgeAt: lastNudge,
    lastCpfPromptAt: lastCpf,
    lastUnknownPromptAt: lastUnknown,
  };
}

async function saveSession(phone: string, session: SupportSession): Promise<void> {
  const { db, whatsappSupportSessionsTable } = await database();
  const now = new Date();
  await db
    .insert(whatsappSupportSessionsTable)
    .values({
      phone,
      step: session.step,
      problem: session.problem,
      pendingOrder: session.orderNumber ?? null,
      nudgeCount: session.nudgeCount ?? 0,
      lastNudgeAt: session.lastNudgeAt ? new Date(session.lastNudgeAt) : null,
      lastCpfPromptAt: session.lastCpfPromptAt ? new Date(session.lastCpfPromptAt) : null,
      lastUnknownPromptAt: session.lastUnknownPromptAt ? new Date(session.lastUnknownPromptAt) : null,
      updatedAt: now,
    })
    .onDuplicateKeyUpdate({
      set: {
        step: session.step,
        problem: session.problem,
        pendingOrder: session.orderNumber ?? null,
        nudgeCount: session.nudgeCount ?? 0,
        lastNudgeAt: session.lastNudgeAt ? new Date(session.lastNudgeAt) : null,
        lastCpfPromptAt: session.lastCpfPromptAt ? new Date(session.lastCpfPromptAt) : null,
        lastUnknownPromptAt: session.lastUnknownPromptAt ? new Date(session.lastUnknownPromptAt) : null,
        updatedAt: now,
      },
    });
}

/**
 * Reserva o aviso antes do n8n. O UPDATE só altera a linha se o intervalo já passou
 * e ainda não houve 2 avisos. Duas mensagens juntas disputam a mesma linha: o MySQL
 * deixa uma passar e a outra fica em cooldown ou vira o passe humano.
 */
export async function claimSupportNudge(phone: string, now = new Date()): Promise<"claimed" | "cooldown" | "handoff"> {
  const { pool } = await database();
  const cutoff = new Date(now.getTime() - supportNudgeCooldownMs());
  const [claimed] = await pool.query(
    `UPDATE whatsapp_support_sessions
        SET nudge_count = nudge_count + 1,
            last_nudge_at = ?,
            updated_at = ?
      WHERE phone = ?
        AND step IN ('menu', 'problem_menu')
        AND nudge_count < 2
        AND (last_nudge_at IS NULL OR last_nudge_at <= ?)`,
    [now, now, phone, cutoff],
  );
  if (mysqlAffectedRows(claimed) === 1) return "claimed";
  const [handed] = await pool.query(
    `UPDATE whatsapp_support_sessions
        SET step = 'human',
            problem = NULL,
            pending_order = NULL,
            nudge_count = 0,
            last_nudge_at = NULL,
            updated_at = ?
      WHERE phone = ?
        AND step IN ('menu', 'problem_menu')
        AND nudge_count >= 2`,
    [now, phone],
  );
  if (mysqlAffectedRows(handed) === 1) return "handoff";
  return "cooldown";
}

/** Reserva o pedido de CPF. Só uma mensagem no intervalo altera a linha. */
export async function claimSupportCpfPrompt(phone: string, session: SupportSession, now = new Date()): Promise<"claimed" | "cooldown"> {
  const { pool } = await database();
  const cutoff = new Date(now.getTime() - supportCpfPromptCooldownMs());
  const stamp = cpfPromptStamp(now);
  await pool.query(
    `INSERT INTO whatsapp_support_sessions
      (phone, step, problem, pending_order, nudge_count, last_cpf_prompt_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?)
     ON DUPLICATE KEY UPDATE updated_at = updated_at`,
    [phone, session.step, session.problem, session.orderNumber ?? null, session.nudgeCount ?? 0, now],
  );
  const [claimed] = await pool.query(
    `UPDATE whatsapp_support_sessions
        SET last_cpf_prompt_at = ?,
            step = ?,
            problem = ?,
            pending_order = ?,
            updated_at = ?
      WHERE phone = ?
        AND (last_cpf_prompt_at IS NULL OR last_cpf_prompt_at <= ?)`,
    [stamp, session.step, session.problem, session.orderNumber ?? null, now, phone, cutoff],
  );
  if (mysqlAffectedRows(claimed) === 1) return "claimed";
  await pool.query(
    `UPDATE whatsapp_support_sessions
        SET step = ?,
            problem = ?,
            pending_order = ?,
            updated_at = updated_at
      WHERE phone = ?`,
    [session.step, session.problem, session.orderNumber ?? null, phone],
  );
  return "cooldown";
}

/**
 * Reserva o menu de boas-vindas. Duas mensagens seguidas ("Obg" e "Mandei pedido") chegam
 * quase juntas e as duas achavam a conversa vazia. Só a que altera a linha manda o menu.
 * A linha nova nasce vencida, para o UPDATE valer igual para conversa nova e conversa antiga.
 */
export async function claimSupportMenu(phone: string, now = new Date()): Promise<"claimed" | "cooldown"> {
  const { pool } = await database();
  const expired = cpfPromptStamp(new Date(now.getTime() - SESSION_TTL_MS - 60_000));
  const cutoff = cpfPromptStamp(new Date(now.getTime() - SESSION_TTL_MS));
  const stamp = cpfPromptStamp(now);
  const nudgeMark = cpfPromptStamp(new Date(supportMenuNudgeMark(now.getTime(), supportNudgeCooldownMs())));
  await pool.query(
    `INSERT INTO whatsapp_support_sessions
      (phone, step, problem, pending_order, nudge_count, updated_at)
     VALUES (?, 'menu', NULL, NULL, 0, ?)
     ON DUPLICATE KEY UPDATE updated_at = updated_at`,
    [phone, expired],
  );
  const [claimed] = await pool.query(
    `UPDATE whatsapp_support_sessions
        SET step = 'menu',
            problem = NULL,
            pending_order = NULL,
            nudge_count = 0,
            last_nudge_at = ?,
            last_cpf_prompt_at = NULL,
            last_unknown_prompt_at = NULL,
            updated_at = ?
      WHERE phone = ?
        AND updated_at <= ?`,
    [nudgeMark, stamp, phone, cutoff],
  );
  return mysqlAffectedRows(claimed) === 1 ? "claimed" : "cooldown";
}

/**
 * Devolve a reserva do menu se o envio falhou. A próxima mensagem tenta de novo.
 * Confere pela marca do aviso, que a mensagem que chega junto e fica em silêncio não troca.
 * Se o atendente ou outra resposta já mexeu na conversa, a linha fica como está.
 */
export async function releaseSupportMenu(phone: string, claimedAt: Date): Promise<void> {
  const { pool } = await database();
  const nudgeMark = cpfPromptStamp(new Date(supportMenuNudgeMark(claimedAt.getTime(), supportNudgeCooldownMs())));
  await pool.query(
    `UPDATE whatsapp_support_sessions
        SET updated_at = ?
      WHERE phone = ?
        AND step = 'menu'
        AND nudge_count = 0
        AND last_nudge_at = ?`,
    [cpfPromptStamp(new Date(claimedAt.getTime() - SESSION_TTL_MS - 60_000)), phone, nudgeMark],
  );
}

/** Devolve o intervalo se o n8n não entregou esta reserva. Não apaga uma marca mais nova. */
export async function releaseSupportCpfPrompt(phone: string, claimedAt: Date): Promise<void> {
  const { pool } = await database();
  await pool.query(
    `UPDATE whatsapp_support_sessions
        SET last_cpf_prompt_at = NULL,
            updated_at = updated_at
      WHERE phone = ?
        AND last_cpf_prompt_at = ?`,
    [phone, cpfPromptStamp(claimedAt)],
  );
}

/** Manda o CPF só com a reserva. Se o envio falha ou estoura, devolve a marca. */
export async function sendClaimedCpfPrompt(input: {
  claim: () => Promise<"claimed" | "cooldown">;
  send: () => Promise<boolean>;
  release: () => Promise<void>;
}): Promise<"sent" | "silent" | "failed"> {
  if (await input.claim() !== "claimed") return "silent";
  try {
    if (await input.send()) return "sent";
  } catch (err) {
    console.warn("[WhatsApp atendimento] pedido de CPF", err instanceof Error ? err.message : err);
  }
  await input.release();
  return "failed";
}

/** Reserva a frase "número ou CPF". Não mexe na trava do pedido de CPF. */
export async function claimSupportUnknownPrompt(phone: string, session: SupportSession, now = new Date()): Promise<"claimed" | "cooldown"> {
  const { pool } = await database();
  const cutoff = new Date(now.getTime() - supportCpfPromptCooldownMs());
  const stamp = cpfPromptStamp(now);
  await pool.query(
    `INSERT INTO whatsapp_support_sessions
      (phone, step, problem, pending_order, nudge_count, last_unknown_prompt_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?)
     ON DUPLICATE KEY UPDATE updated_at = updated_at`,
    [phone, session.step, session.problem, session.orderNumber ?? null, session.nudgeCount ?? 0, now],
  );
  const [claimed] = await pool.query(
    `UPDATE whatsapp_support_sessions
        SET last_unknown_prompt_at = ?,
            step = ?,
            problem = ?,
            pending_order = ?,
            updated_at = ?
      WHERE phone = ?
        AND (last_unknown_prompt_at IS NULL OR last_unknown_prompt_at <= ?)`,
    [stamp, session.step, session.problem, session.orderNumber ?? null, now, phone, cutoff],
  );
  if (mysqlAffectedRows(claimed) === 1) return "claimed";
  await pool.query(
    `UPDATE whatsapp_support_sessions
        SET step = ?,
            problem = ?,
            pending_order = ?,
            updated_at = updated_at
      WHERE phone = ?`,
    [session.step, session.problem, session.orderNumber ?? null, phone],
  );
  return "cooldown";
}

/** Devolve a frase "número ou CPF" se o n8n não entregou. Não apaga o pedido de CPF. */
export async function releaseSupportUnknownPrompt(phone: string, claimedAt: Date): Promise<void> {
  const { pool } = await database();
  await pool.query(
    `UPDATE whatsapp_support_sessions
        SET last_unknown_prompt_at = NULL,
            updated_at = updated_at
      WHERE phone = ?
        AND last_unknown_prompt_at = ?`,
    [phone, cpfPromptStamp(claimedAt)],
  );
}

function cpfSessionChanged(before: SupportSession | null, after: SupportSession): boolean {
  if (!before) return true;
  return before.step !== after.step
    || (before.problem ?? null) !== (after.problem ?? null)
    || (before.orderNumber ?? null) !== (after.orderNumber ?? null);
}

async function rememberCpfSession(phone: string, session: SupportSession): Promise<void> {
  const { pool } = await database();
  await pool.query(
    `UPDATE whatsapp_support_sessions
        SET step = ?,
            problem = ?,
            pending_order = ?,
            updated_at = updated_at
      WHERE phone = ?`,
    [session.step, session.problem, session.orderNumber ?? null, phone],
  );
}

async function withPackages(rows: Array<{
  id: string;
  orderNumber: number | null;
  clientName: string | null;
  status: string | null;
  total: string | null;
  amountDueOnDelivery?: string | null;
  products: unknown;
  envioecomStatus: string | null;
  superfreteStatus: string | null;
  trackingCode: string | null;
  envioecomBarcode: string | null;
  superfreteTracking: string | null;
}>): Promise<SupportOrderView[]> {
  const { listOrderShipments } = await import("./order-shipments");
  const views: SupportOrderView[] = [];
  for (const row of rows) {
    const packages = await listOrderShipments(String(row.id || ""));
    views.push({
      orderNumber: row.orderNumber as number | null,
      clientName: row.clientName as string | null,
      status: row.status as string | null,
      total: row.total as string | null,
      amountDueOnDelivery: row.amountDueOnDelivery ?? null,
      products: row.products,
      envioecomStatus: row.envioecomStatus as string | null,
      superfreteStatus: row.superfreteStatus as string | null,
      trackingCode: row.trackingCode as string | null,
      envioecomBarcode: row.envioecomBarcode as string | null,
      superfreteTracking: row.superfreteTracking as string | null,
      packages: packages.map((pkg) => ({
        envioecomStatus: pkg.envioecomStatus,
        superfreteStatus: pkg.superfreteStatus,
        envioecomBarcode: pkg.envioecomBarcode,
        superfreteTracking: pkg.superfreteTracking,
      })),
    });
  }
  return views;
}

export async function findSupportOrders(intent: SupportIntent): Promise<{ orders: SupportOrderView[]; truncated: boolean }> {
  if (intent.kind !== "order" && intent.kind !== "document" && intent.kind !== "confirm") {
    return { orders: [], truncated: false };
  }
  const { db, ordersTable } = await database();
  const columns = {
    id: ordersTable.id,
    orderNumber: ordersTable.orderNumber,
    clientName: ordersTable.clientName,
    status: ordersTable.status,
    total: ordersTable.total,
    amountDueOnDelivery: ordersTable.amountDueOnDelivery,
    products: ordersTable.products,
    envioecomStatus: ordersTable.envioecomStatus,
    superfreteStatus: ordersTable.superfreteStatus,
    trackingCode: ordersTable.trackingCode,
    envioecomBarcode: ordersTable.envioecomBarcode,
    superfreteTracking: ordersTable.superfreteTracking,
  };
  if (intent.kind === "confirm") {
    const rows = await db
      .select({ ...columns, clientDocument: ordersTable.clientDocument })
      .from(ordersTable)
      .where(eq(ordersTable.orderNumber, intent.orderNumber))
      .limit(1);
    const row = rows[0];
    if (!row || !supportDocumentMatches(row.clientDocument, intent.document)) {
      return { orders: [], truncated: false };
    }
    return { orders: await withPackages([row]), truncated: false };
  }
  if (intent.kind === "order") {
    const rows = await db
      .select(columns)
      .from(ordersTable)
      .where(eq(ordersTable.orderNumber, intent.orderNumber))
      .limit(1);
    return { orders: await withPackages(rows), truncated: false };
  }
  const documentSql = sql`REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${ordersTable.clientDocument}, '.', ''), '-', ''), '/', ''), ' ', ''), '\t', '')`;
  const rows = await db
    .select(columns)
    .from(ordersTable)
    .where(sql`${documentSql} = ${intent.document}`)
    .orderBy(desc(ordersTable.createdAt))
    .limit(MAX_ORDERS + 1);
  const truncated = rows.length > MAX_ORDERS;
  return {
    orders: await withPackages(truncated ? rows.slice(0, MAX_ORDERS) : rows),
    truncated,
  };
}

async function sendText(phone: string, message: string, line: "poly" | "main"): Promise<boolean> {
  const { supportLineCanReply } = await import("./whatsapp-outbound-policy");
  if (!supportLineCanReply(line)) return false;
  const { dispatchWhatsappNotice } = await import("./whatsapp-dispatch");
  const url = await supportWebhookUrl(line);
  const { withWhatsappSellerStoreLink } = await import("./whatsapp-line");
  const text = withWhatsappSellerStoreLink(message, line);
  const result = await dispatchWhatsappNotice({
    origin: "atendimento",
    instance: "main",
    phone,
    kind: "text",
    message: text,
    n8nUrl: url,
    n8nBody: { phone, message: text },
  });
  return result.ok;
}

async function sendList(phone: string, turn: Extract<SupportTurn, { kind: "list" }>, line: "poly" | "main"): Promise<boolean> {
  const { supportLineCanReply } = await import("./whatsapp-outbound-policy");
  if (!supportLineCanReply(line)) return false;
  const { dispatchWhatsappNotice, readWhatsappChannel } = await import("./whatsapp-dispatch");
  const channel = await readWhatsappChannel("atendimento_menu");
  const url = await supportMenuWebhookUrl(line);
  if (channel === "n8n" && !url) return sendText(phone, supportListText(turn), line);
  const optionList = {
    title: turn.title,
    buttonLabel: turn.buttonLabel,
    options: turn.options,
  };
  const { withWhatsappSellerStoreLink } = await import("./whatsapp-line");
  const fallbackMessage = withWhatsappSellerStoreLink(supportListText(turn), line);
  const result = await dispatchWhatsappNotice({
    origin: "atendimento_menu",
    instance: line === "poly" ? "poly" : "main",
    phone,
    kind: "option_list",
    message: turn.message,
    optionList,
    fallbackMessage,
    n8nUrl: url,
    n8nBody: { phone, message: turn.message, optionList },
  });
  if (result.ok) return true;
  return sendText(phone, supportListText(turn), line);
}

async function maybeShopeeRouteReply(
  body: unknown,
  phone: string,
  line: "poly" | "main",
): Promise<"stop" | "continue"> {
  const { handleShopeeOnSupportMessage } = await import("./shopee-route-support");
  const { phoneHasAwaitingShopeeRoute, receiveShopeeRouteInbound } = await import("./shopee-route");
  return handleShopeeOnSupportMessage(body, {
    hasAwaiting: (value) => phoneHasAwaitingShopeeRoute(value),
    receive: async (input) => {
      const result = await receiveShopeeRouteInbound(input);
      if (!result.ok) return { ok: false, motivo: result.motivo };
      return {
        ok: true,
        ja_processado: result.ja_processado,
        mensagem_para_cliente: result.mensagem_para_cliente,
      };
    },
    send: (message) => sendText(phone, message, line),
  });
}

/** Responde uma mensagem recebida. Texto digitado na loja cala o menu. Aviso automático não. */
export async function handleSupportInbound(body: unknown): Promise<{ ok: boolean; skipped?: boolean; silenced?: boolean; error?: string; line?: "poly" | "main" }> {
  const inbound = readSupportInbound(body);
  if (inbound.manualCandidate) {
    const text = inbound.text.trim();
    if (
      inbound.phone
      && text
      && !isAutomaticStoreNotice(text)
      && !isStoreLinePhone(inbound.phone, await storeLinePhones())
    ) {
      const menu = parseSupportMenu(await settingValue(WHATSAPP_SUPPORT_MENU_SETTING));
      if (isAttendantManualText(text, menu)) {
        await saveSession(inbound.phone, humanSession());
        return { ok: true, skipped: true, silenced: true };
      }
    }
    return { ok: true, skipped: true };
  }
  if (inbound.skip || !inbound.phone || isSupportFloodText(inbound.text)) return { ok: true, skipped: true };
  if (isStoreLinePhone(inbound.phone, await storeLinePhones())) return { ok: true, skipped: true };
  const { resolveWhatsappLine } = await import("./whatsapp-line");
  const { supportLineCanReply } = await import("./whatsapp-outbound-policy");
  const line = await resolveWhatsappLine(inbound.instanceId);
  if (!supportLineCanReply(line)) return { ok: true, skipped: true, silenced: true, line };
  if (inbound.text && !inbound.choiceId) {
    const shopee = await maybeShopeeRouteReply(body, inbound.phone, line);
    if (shopee === "stop") return { ok: true, line };
  }
  const rate = supportRateDecision(inbound.phone);
  if (rate === "block") return { ok: true, skipped: true };
  if (rate === "warn") {
    const sent = await sendText(inbound.phone, FLOOD_TEXT, line);
    return sent ? { ok: true, line } : { ok: false, error: "send_failed", line };
  }

  const [session, menu] = await Promise.all([
    loadSession(inbound.phone),
    settingValue(WHATSAPP_SUPPORT_MENU_SETTING).then(parseSupportMenu),
  ]);
  const turn = decideSupportTurn({
    text: inbound.text,
    choiceId: inbound.choiceId,
    session,
    media: inbound.media,
  }, menu);
  if (turn.kind === "silent") {
    if (turn.session.step === "await_cpf" || turn.session.step === "await_lookup" || turn.session.step === "await_problem") {
      if (cpfSessionChanged(session, turn.session)) await rememberCpfSession(inbound.phone, turn.session);
      return { ok: true, silenced: true, line };
    }
    await saveSession(inbound.phone, turn.session);
    return { ok: true, silenced: true, line };
  }
  if (turn.kind === "text" && turn.message === ASK_CPF_MESSAGE && turn.session.step === "await_cpf") {
    const claimedAt = new Date();
    const delivery = await sendClaimedCpfPrompt({
      claim: () => claimSupportCpfPrompt(inbound.phone, turn.session, claimedAt),
      send: () => sendText(inbound.phone, turn.message, line),
      release: () => releaseSupportCpfPrompt(inbound.phone, claimedAt),
    });
    if (delivery === "silent") return { ok: true, silenced: true, line };
    if (delivery === "failed") return { ok: false, error: "not_configured", line };
    return { ok: true, line };
  }
  if (
    turn.kind === "text"
    && turn.message === buildSupportUnknownMessage()
    && (turn.session.step === "await_lookup" || turn.session.step === "await_problem")
  ) {
    const claimedAt = new Date();
    const delivery = await sendClaimedCpfPrompt({
      claim: () => claimSupportUnknownPrompt(inbound.phone, turn.session, claimedAt),
      send: () => sendText(inbound.phone, turn.message, line),
      release: () => releaseSupportUnknownPrompt(inbound.phone, claimedAt),
    });
    if (delivery === "silent") return { ok: true, silenced: true, line };
    if (delivery === "failed") return { ok: false, error: "not_configured", line };
    return { ok: true, line };
  }
  const autoHuman = turn.kind === "text"
    && turn.message === SUPPORT_HUMAN_HANDOFF_TEXT
    && turn.session.step === "human"
    && listAlreadyOpen(session);
  if (
    turn.kind === "nudge"
    && isSupportAiCandidate({ text: inbound.text, choiceId: inbound.choiceId, session })
  ) {
    const aiText = await trySupportAiReply(inbound.text, line);
    if (aiText) {
      const aiSent = await sendText(inbound.phone, aiText, line);
      if (aiSent) {
        await saveSession(inbound.phone, session ?? { step: "menu", problem: null });
        return { ok: true, line };
      }
    }
  }
  if (turn.kind === "nudge" || autoHuman) {
    const claim = await claimSupportNudge(inbound.phone);
    if (claim === "cooldown") return { ok: true, silenced: true, line };
    const message = claim === "handoff"
      ? SUPPORT_HUMAN_HANDOFF_TEXT
      : turn.kind === "nudge"
        ? turn.message
        : `Toque em ${nudgeButtonLabel(menu, session ?? menuSession())} acima e escolha sua opção.`;
    const warned = await sendText(inbound.phone, message, line);
    if (!warned) return { ok: false, error: "not_configured", line };
    return { ok: true, line };
  }
  let nextSession = turn.session;
  let sent = false;
  // Conversa nova: só uma das mensagens que chegam juntas manda o menu.
  const menuClaimedAt = turn.kind === "list" && !session ? new Date() : null;
  if (menuClaimedAt && await claimSupportMenu(inbound.phone, menuClaimedAt) !== "claimed") {
    return { ok: true, silenced: true, line };
  }
  if (menuClaimedAt) {
    nextSession = { ...nextSession, lastNudgeAt: supportMenuNudgeMark(menuClaimedAt.getTime(), supportNudgeCooldownMs()) };
  }
  try {
    if (turn.kind === "list" && isSupportAiCandidate({ text: inbound.text, choiceId: inbound.choiceId, session })) {
      const aiText = await trySupportAiReply(inbound.text, line);
      if (aiText) {
        sent = await sendText(inbound.phone, aiText, line);
        if (sent) {
          if (!menuClaimedAt) await saveSession(inbound.phone, nextSession);
          return { ok: true, line };
        }
      }
    }
    if (turn.kind === "list") {
      sent = await sendList(inbound.phone, turn, line);
    } else if (turn.kind === "text") {
      sent = await sendText(inbound.phone, turn.message, line);
    } else {
      const found = await findSupportOrders(turn.intent);
      if (found.orders.length === 0) {
        sent = await sendText(inbound.phone, buildSupportNotFoundMessage(), line);
        nextSession = session?.step === "await_problem" || session?.step === "await_lookup" || session?.step === "await_cpf"
          ? session
          : turn.session;
      } else {
        sent = await sendText(inbound.phone, `${buildSupportOrdersMessage(found.orders, found.truncated)}${turn.followup}`, line);
      }
    }
  } catch (err) {
    if (menuClaimedAt) await releaseSupportMenu(inbound.phone, menuClaimedAt).catch(() => undefined);
    throw err;
  }
  if (!sent) {
    if (menuClaimedAt) await releaseSupportMenu(inbound.phone, menuClaimedAt).catch(() => undefined);
    return { ok: false, error: "not_configured", line };
  }
  // A reserva já gravou a conversa do menu. Gravar de novo apagaria um atendente ou uma escolha que chegou durante o envio.
  if (!menuClaimedAt) await saveSession(inbound.phone, nextSession);
  return { ok: true, line };
}
