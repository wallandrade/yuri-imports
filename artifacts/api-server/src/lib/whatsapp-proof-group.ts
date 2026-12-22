import { phonesMatch } from "./whatsapp-group-moderation";

/**
 * Comprovantes de pagamento no grupo interno "Comprovantes pagamento ka/yuri".
 *
 * Ramo do webhook que a Z-API já chama (POST /whatsapp/support/inbound e
 * /whatsapp/groups/inbound). Nasce INERTE: sem INTERNAL_PROOF_GROUP_ID e
 * PROOF_ALLOWED_SENDERS no ambiente, nada muda no atendimento.
 *
 * Fluxo: vendedora (ou o Wallace) manda a foto/PDF do comprovante no grupo
 * com o número do pedido na legenda (#3379 ou só o número). O servidor baixa
 * a mídia na hora, calcula o SHA-256, confere duplicidade em
 * order_payment_proof_hashes e registra uma pendência (hold) em
 * order_payment_holds pro Wallace aprovar. NUNCA confirma pagamento sozinho.
 *
 * Fora da v1 (de propósito):
 * - OCR/extração de valor, pagador e ID da transação da imagem. A conferência
 *   de valor acontece no passo de aprovação, com o hash e os metadados salvos.
 *
 * Ka × Yuri (dez/2026): o grupo recebe comprovante das duas lojas. A loja
 * do comprovante sai, nesta ordem, de: "ka" ou "yuri" escrito na legenda;
 * remetente na lista PROOF_KA_SENDERS (vendedoras da Ka) → Ka; qualquer
 * outro remetente → Yuri (como antes). Pedido da Ka é consultado na API da
 * Ka (ka-proof-orders.ts) e fica no banco da Yuri com a referência
 * "ka:<id>": a base de hashes, as pendências e a conferência com extrato
 * passam a ser uma só pras duas lojas. Número de pedido igual nas duas
 * lojas nunca troca de loja sozinho: só cai pra Ka quando a loja não veio
 * explícita e o número não existe na Yuri.
 *
 * v2 (extratos): o Wallace manda os extratos (PDF/CSV) no mesmo grupo, de
 * bancos diferentes, várias vezes ao dia. O ramo guarda todos (acumulativo),
 * extrai os créditos Pix dos CSVs e cruza com os comprovantes pendentes —
 * na chegada do comprovante, na chegada de extrato novo e numa varredura
 * de hora em hora. Parsing em whatsapp-statement.ts; banco em
 * whatsapp-statement-store.ts. Extrato só vale do número do Wallace
 * (PROOF_STATEMENT_SENDERS); sem esse env, a ingestão de extrato fica
 * desligada. PDF fica guardado sem parse (sem lib de extração no repo).
 *
 * Este arquivo é só parsing/config (sem banco), testável isolado.
 * O lado com banco fica em whatsapp-proof-group-handler.ts.
 *
 * Diagnóstico (dez/2026): os testes reais no grupo não geraram nenhum log
 * "[WhatsApp comprovantes]" — o ramo era silencioso pra não-candidato e não
 * dava pra saber se o webhook não chegou ou se o payload não casou.
 * diagnoseProofInbound() expõe o motivo exato da recusa e o parser ficou
 * tolerante ao formato (grupo via phone/chatId/groupId, isGroup como string,
 * remetente como JID/LID) sem afrouxar as exigências de segurança: grupo
 * certo + remetente autorizado + número do pedido na legenda.
 */

export const PROOF_GROUP_SOURCE = "whatsapp_group";

export type ProofStore = "yuri" | "ka";

/** Prefixo da referência de pedido da Ka guardada nas tabelas da Yuri (order_id = "ka:<id do pedido na Ka>"). */
export const KA_ORDER_REF_PREFIX = "ka:";

export function kaOrderRef(kaOrderId: string): string {
  return `${KA_ORDER_REF_PREFIX}${String(kaOrderId || "").trim()}`;
}

export function isKaOrderRef(orderRef: string | null | undefined): boolean {
  return String(orderRef || "").startsWith(KA_ORDER_REF_PREFIX);
}

export function storeOfOrderRef(orderRef: string | null | undefined): ProofStore {
  return isKaOrderRef(orderRef) ? "ka" : "yuri";
}

/** Rótulo do pedido nas mensagens: Yuri segue "#3379" (texto de antes); Ka vira "Ka #3379". */
export function proofOrderLabel(orderNumber: number | null, store: ProofStore = "yuri"): string {
  const number = `#${orderNumber ?? "?"}`;
  return store === "ka" ? `Ka ${number}` : number;
}

export type ProofGroupConfig = {
  groupId: string;
  allowedSenders: string[];
  /** Números do Wallace autorizados a mandar extrato. Vazio = ingestão de extrato desligada. */
  statementSenders: string[];
  /** Vendedoras da Ka (PROOF_KA_SENDERS): comprovante delas é da Ka, salvo "yuri" na legenda. Também são remetentes autorizados. */
  kaSenders: string[];
  replyEnabled: boolean;
};

export type ProofInbound = {
  groupId: string;
  /** ID cru do chat (com @g.us), usado só como destino da resposta opcional. */
  chatId: string;
  senderPhone: string;
  senderName: string;
  messageId: string;
  mediaKind: "image" | "document";
  mediaUrl: string;
  mimeType: string;
  caption: string;
  orderNumber: number | null;
  /** Loja escrita na legenda ("ka"/"yuri"), ou null. */
  storeHint: ProofStore | null;
};

function switchOn(value: string | undefined): boolean {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

/**
 * Endereço do grupo pro ENVIO de mensagens pela Z-API: é o mesmo formato
 * que o webhook dela usa pra identificar o grupo — ID novo (só dígitos)
 * ganha o sufixo "-group"; ID antigo (numero-timestamp) já vem completo.
 * O formato "@g.us" a API aceita (sent:true) mas a mensagem não cai no
 * grupo — comprovado em produção em 20/12/2026 (pedido #3634).
 */
export function proofGroupChatId(config: ProofGroupConfig): string {
  return config.groupId.includes("-") ? config.groupId : `${config.groupId}-group`;
}

/**
 * Etapa 1 no grupo: o comprovante casou com o pedido na loja dele. Não
 * confirma pagamento — quem aprova é o Wallace. Texto da Yuri inalterado.
 */
export function proofReceivedMessage(orderNumber: number, store: ProofStore = "yuri"): string {
  const storeName = store === "ka" ? "Ka" : "Yuri";
  return `Pedido #${orderNumber} confirmado somente na ${storeName} ✅\nComprovante registrado, aguardando extrato.`;
}

/** Etapa 2 no grupo: o Pix do comprovante apareceu no extrato que o Wallace mandou. Não confirma pagamento. */
export function proofStatementMatchedMessage(orderNumber: number | null, store: ProofStore = "yuri"): string {
  return `Comprovante do pedido ${proofOrderLabel(orderNumber, store)} confirmado no extrato ✅`;
}

/** Etapa 2 com dúvida: há Pix de mesmo valor no extrato, mas não dá pra garantir que é deste pedido. Sem ✅. */
export function proofStatementReviewMessage(orderNumber: number | null, store: ProofStore = "yuri"): string {
  return `Comprovante do pedido ${proofOrderLabel(orderNumber, store)}: Pix de mesmo valor no extrato, mas precisa de conferência manual ⚠️`;
}

/** Etapa 2 sem Pix: o extrato que cobre o dia do comprovante não tem Pix desse valor. Sem ✅. */
export function proofStatementNotFoundMessage(orderNumber: number | null, store: ProofStore = "yuri"): string {
  return `Comprovante do pedido ${proofOrderLabel(orderNumber, store)}: o Pix não apareceu no extrato, precisa de conferência manual ⚠️`;
}

/** Aviso no grupo: o comprovante chegou, mas o pedido já estava pago. Não diz que ESTE comprovante pagou o pedido — ele fica registrado pra conferência do Wallace. */
export function proofAlreadyPaidMessage(orderNumber: number, store: ProofStore = "yuri"): string {
  return `Pedido ${proofOrderLabel(orderNumber, store)} já estava pago ✅\nComprovante registrado pra conferência.`;
}

/** Status em que o pedido está de fato pago (o "já estava pago ✅" só sai pra estes). */
export const PROOF_PAID_ORDER_STATUSES = ["paid", "completed"] as const;
const PROOF_CANCELLED_ORDER_STATUSES = ["cancelled", "canceled", "cancelado"] as const;

/**
 * Aviso no grupo pra comprovante de pedido que não está aguardando
 * pagamento. Só pedido pago (paid/completed) ganha "já estava pago ✅";
 * cancelado ganha aviso de cancelado; qualquer outro status, um aviso
 * neutro. Nenhum deles confirma pagamento.
 */
export function proofNotAwaitingPaymentMessage(orderNumber: number, status: string, store: ProofStore = "yuri"): string {
  const normalized = String(status || "").trim().toLowerCase();
  const label = proofOrderLabel(orderNumber, store);
  if ((PROOF_PAID_ORDER_STATUSES as readonly string[]).includes(normalized)) {
    return proofAlreadyPaidMessage(orderNumber, store);
  }
  if ((PROOF_CANCELLED_ORDER_STATUSES as readonly string[]).includes(normalized)) {
    return `Pedido ${label} está cancelado ⚠️\nComprovante registrado pra conferência do Wallace.`;
  }
  return `Pedido ${label} não está aguardando pagamento.\nComprovante registrado pra conferência do Wallace.`;
}

export function normalizeGroupId(value: string): string {
  // A Z-API entrega o ID do grupo ora como "120363...@g.us" (metadados),
  // ora como "120363...-group" (payload do webhook). Os dois viram só os
  // dígitos. IDs antigos "numero-timestamp" não terminam em "-group" e
  // passam intactos.
  return String(value || "").trim().replace(/@g\.us$/i, "").replace(/-group$/i, "");
}

function phoneList(raw: string | undefined): string[] {
  return String(raw || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Sem grupo configurado ou sem remetente autorizado, o ramo não existe:
 * retorna null e o webhook segue exatamente como hoje.
 */
export function proofGroupConfig(env: NodeJS.ProcessEnv = process.env): ProofGroupConfig | null {
  const groupId = normalizeGroupId(String(env.INTERNAL_PROOF_GROUP_ID || ""));
  const allowedSenders = phoneList(env.PROOF_ALLOWED_SENDERS);
  if (!groupId || allowedSenders.length === 0) return null;
  return {
    groupId,
    allowedSenders,
    statementSenders: phoneList(env.PROOF_STATEMENT_SENDERS),
    kaSenders: phoneList(env.PROOF_KA_SENDERS),
    replyEnabled: switchOn(env.PROOF_GROUP_REPLY_ENABLED),
  };
}

/** Remetente autorizado a mandar comprovante: PROOF_ALLOWED_SENDERS ou PROOF_KA_SENDERS. */
export function isProofSenderAllowed(config: ProofGroupConfig, senderPhone: string): boolean {
  return [...config.allowedSenders, ...(config.kaSenders || [])].some((phone) => phonesMatch(phone, senderPhone));
}

/** Loja escrita na legenda: a palavra "ka" ou "yuri" (sem diferenciar maiúscula). As duas juntas = nenhuma. */
export function parseProofStoreHint(caption: string): ProofStore | null {
  const text = String(caption || "");
  const ka = /(^|[^\p{L}\p{N}])ka($|[^\p{L}\p{N}])/iu.test(text);
  const yuri = /(^|[^\p{L}\p{N}])yur[iy]($|[^\p{L}\p{N}])/iu.test(text);
  if (ka && !yuri) return "ka";
  if (yuri && !ka) return "yuri";
  return null;
}

export type ProofStoreDecision = {
  store: ProofStore;
  /** caption = escrito na legenda; ka_sender = vendedora da Ka; default = regra de antes (Yuri). */
  source: "caption" | "ka_sender" | "default";
};

/**
 * Loja do comprovante: legenda manda; senão, vendedora da Ka → Ka;
 * senão Yuri (comportamento de antes).
 */
export function resolveProofStore(
  inbound: Pick<ProofInbound, "storeHint" | "senderPhone">,
  config: Pick<ProofGroupConfig, "kaSenders">,
): ProofStoreDecision {
  if (inbound.storeHint) return { store: inbound.storeHint, source: "caption" };
  if ((config.kaSenders || []).some((phone) => phonesMatch(phone, inbound.senderPhone))) {
    return { store: "ka", source: "ka_sender" };
  }
  return { store: "yuri", source: "default" };
}

/**
 * Número do pedido na legenda: "#3379" em qualquer posição, ou a legenda
 * inteira sendo só o número — também com a loja junto ("ka 3379", "3379 yuri").
 */
export function parseProofOrderNumber(caption: string): number | null {
  const text = String(caption || "")
    .trim()
    .replace(/^(ka|yur[iy])\s*[:\-]?\s*/i, "")
    .replace(/\s*[:\-]?\s*(ka|yur[iy])$/i, "")
    .trim();
  if (!text) return null;
  const hashed = text.match(/#(\d{1,10})\b/);
  if (hashed) {
    const value = Number(hashed[1]);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (/^\d{1,10}$/.test(text)) {
    const value = Number(text);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  return null;
}

function mediaBlock(body: Record<string, unknown>): { kind: "image" | "document"; url: string; mimeType: string; caption: string } | null {
  const image = body.image;
  if (image && typeof image === "object") {
    const block = image as { imageUrl?: unknown; caption?: unknown; mimeType?: unknown };
    const url = typeof block.imageUrl === "string" ? block.imageUrl.trim() : "";
    if (url) {
      return {
        kind: "image",
        url,
        mimeType: typeof block.mimeType === "string" ? block.mimeType : "",
        caption: typeof block.caption === "string" ? block.caption : "",
      };
    }
  }
  const document = body.document;
  if (document && typeof document === "object") {
    const block = document as { documentUrl?: unknown; caption?: unknown; mimeType?: unknown };
    const url = typeof block.documentUrl === "string" ? block.documentUrl.trim() : "";
    if (url) {
      return {
        kind: "document",
        url,
        mimeType: typeof block.mimeType === "string" ? block.mimeType : "",
        caption: typeof block.caption === "string" ? block.caption : "",
      };
    }
  }
  return null;
}

/** isGroup pode vir como boolean, string "true" ou número 1, conforme a origem do payload. */
function isGroupFlagValue(value: unknown): boolean {
  return value === true || value === "true" || value === 1;
}

function stringField(row: Record<string, unknown>, field: string): string {
  const value = row[field];
  return typeof value === "string" ? value : "";
}

/**
 * Um valor "parece id de grupo" quando termina em @g.us ou é um id longo
 * (grupos novos têm 18+ dígitos; os antigos são "numero-timestamp").
 * Telefone de conversa 1:1 tem no máximo 13 dígitos e nunca casa aqui.
 */
function looksLikeGroupId(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  if (/@g\.us$/i.test(text)) return true;
  const bare = text.replace(/@.*$/, "");
  if (/^\d+-\d+$/.test(bare)) return bare.replace(/\D/g, "").length >= 15;
  return /^\d+$/.test(bare) && bare.length >= 15;
}

/** Primeiro campo, entre phone/chatId/groupId, que parecer id de grupo. */
function pickGroupValue(row: Record<string, unknown>): string {
  for (const field of ["phone", "chatId", "groupId"]) {
    const value = stringField(row, field);
    if (value && looksLikeGroupId(value)) return value;
  }
  return "";
}

/** Remove o sufixo de JID/LID ("@s.whatsapp.net"/"@lid") do remetente. */
function cleanSenderValue(value: string): string {
  return value.trim().replace(/@(s\.whatsapp\.net|lid)$/i, "").trim();
}

const SENDER_FIELDS = ["participantPhone", "participant", "author", "senderPhone", "participantLid"] as const;

/** Remetente bruto + campo de origem + valor limpo (sem sufixo de JID/LID). */
function pickSender(row: Record<string, unknown>): { raw: string; field: string; cleaned: string } {
  for (const field of SENDER_FIELDS) {
    const value = stringField(row, field);
    if (value.trim()) return { raw: value, field, cleaned: cleanSenderValue(value) };
  }
  return { raw: "", field: "", cleaned: "" };
}

/** Lê o payload da Z-API no formato do webhook atual. Só mensagem de grupo com mídia entra. */
export function readProofInbound(body: unknown): ProofInbound | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  const groupValue = pickGroupValue(row);
  const group = isGroupFlagValue(row.isGroup) || groupValue !== "";
  if (!group || row.isNewsletter === true || row.broadcast === true) return null;
  const type = String(row.type || "");
  if (type && !/received/i.test(type)) return null;
  const media = mediaBlock(row);
  if (!media) return null;
  const groupRaw = groupValue || stringField(row, "phone");
  const sender = pickSender(row);
  const textCaption = typeof row.text === "string" ? row.text : "";
  const caption = media.caption || textCaption;
  return {
    groupId: normalizeGroupId(groupRaw),
    chatId: groupRaw.trim(),
    senderPhone: sender.cleaned,
    senderName: String(row.senderName || row.notifyName || "").trim(),
    messageId: String(row.messageId || "").trim(),
    mediaKind: media.kind,
    mediaUrl: media.url,
    mimeType: media.mimeType,
    caption,
    orderNumber: parseProofOrderNumber(caption),
    storeHint: parseProofStoreHint(caption),
  };
}

/**
 * Candidato = ramo ligado + grupo certo + remetente autorizado + mídia com
 * número de pedido na legenda. Qualquer outra mensagem nem é tocada.
 */
export function isProofGroupCandidate(body: unknown, config: ProofGroupConfig | null = proofGroupConfig()): boolean {
  if (!config) return false;
  const inbound = readProofInbound(body);
  if (!inbound) return false;
  if (inbound.groupId !== config.groupId) return false;
  if (inbound.orderNumber == null) return false;
  return isProofSenderAllowed(config, inbound.senderPhone);
}

export type ProofDiagnoseReason =
  | "ok"
  | "config_missing"
  | "not_group"
  | "no_media"
  | "group_mismatch"
  | "no_order_number"
  | "sender_not_allowed";

export type ProofInboundDiagnosis = {
  /** Parece mensagem de grupo (pra decidir se vale logar o diagnóstico). */
  isGroupLike: boolean;
  /** Valor bruto do campo que trouxe o id do grupo ("" se nenhum). */
  groupIdRaw: string;
  groupIdNormalizado: string;
  /** Valor bruto do campo de remetente encontrado ("" se nenhum). */
  senderRaw: string;
  /** Qual campo trouxe o remetente ("" se nenhum). */
  senderField: string;
  hasMedia: "image" | "document" | "none";
  orderNumber: number | null;
  candidate: boolean;
  reason: ProofDiagnoseReason;
};

const PARTICIPANT_FIELDS = ["participantPhone", "participant", "participantLid", "author"] as const;

/**
 * Diagnóstico do payload pro log "[WhatsApp comprovantes][diag]": diz se a
 * mensagem é candidata e, se não for, exatamente por quê — sem lançar
 * exceção pra payload malformado. isGroupLike usa um critério mais largo
 * que o do parser (inclui presença de campo de participante) porque a
 * função dele é decidir se a chegada vale ser logada; candidate/reason
 * seguem as mesmas regras do isProofGroupCandidate.
 */
export function diagnoseProofInbound(
  body: unknown,
  config: ProofGroupConfig | null = proofGroupConfig(),
): ProofInboundDiagnosis {
  const empty: ProofInboundDiagnosis = {
    isGroupLike: false,
    groupIdRaw: "",
    groupIdNormalizado: "",
    senderRaw: "",
    senderField: "",
    hasMedia: "none",
    orderNumber: null,
    candidate: false,
    reason: config ? "not_group" : "config_missing",
  };
  try {
    if (!body || typeof body !== "object") return empty;
    const row = body as Record<string, unknown>;
    const sender = pickSender(row);
    const groupValue = pickGroupValue(row);
    const groupRaw = groupValue || stringField(row, "phone");
    const participantPresent = PARTICIPANT_FIELDS.some((field) => stringField(row, field).trim() !== "");
    const isGroupLike =
      isGroupFlagValue(row.isGroup) ||
      /@g\.us/i.test(stringField(row, "phone")) ||
      /@g\.us/i.test(stringField(row, "chatId")) ||
      groupValue !== "" ||
      participantPresent;
    const media = mediaBlock(row);
    const textCaption = typeof row.text === "string" ? row.text : "";
    const caption = media ? media.caption || textCaption : textCaption;
    const diagnosis: ProofInboundDiagnosis = {
      isGroupLike,
      groupIdRaw: groupRaw,
      groupIdNormalizado: normalizeGroupId(groupRaw),
      senderRaw: sender.raw,
      senderField: sender.field,
      hasMedia: media ? media.kind : "none",
      orderNumber: parseProofOrderNumber(caption),
      candidate: false,
      reason: "not_group",
    };
    if (!config) {
      diagnosis.reason = "config_missing";
      return diagnosis;
    }
    const group = isGroupFlagValue(row.isGroup) || groupValue !== "";
    const type = String(row.type || "");
    if (!group || row.isNewsletter === true || row.broadcast === true || (type && !/received/i.test(type))) {
      diagnosis.reason = "not_group";
      return diagnosis;
    }
    if (!media) {
      diagnosis.reason = "no_media";
      return diagnosis;
    }
    if (diagnosis.groupIdNormalizado !== config.groupId) {
      diagnosis.reason = "group_mismatch";
      return diagnosis;
    }
    if (diagnosis.orderNumber == null) {
      diagnosis.reason = "no_order_number";
      return diagnosis;
    }
    if (!isProofSenderAllowed(config, sender.cleaned)) {
      diagnosis.reason = "sender_not_allowed";
      return diagnosis;
    }
    diagnosis.reason = "ok";
    diagnosis.candidate = true;
    return diagnosis;
  } catch {
    return empty;
  }
}


/** Telefone mascarado pro log: só os 4 últimos dígitos. */
export function maskPhoneForLog(value: string): string {
  const digits = String(value || "").replace(/\D/g, "");
  if (!digits) return "";
  return `***${digits.slice(-4)}`;
}

/**
 * Linha do log "[WhatsApp comprovantes][diag]", ou null quando não deve
 * logar. Só loga mensagem do grupo de comprovantes configurado — conversa
 * de qualquer outro grupo que passa pelo webhook não vai pro log — e o
 * remetente sai mascarado (4 últimos dígitos).
 */
export function proofDiagnosisLogLine(
  diagnosis: ProofInboundDiagnosis,
  config: ProofGroupConfig | null = proofGroupConfig(),
): string | null {
  if (!config || !diagnosis.isGroupLike) return null;
  if (!diagnosis.groupIdNormalizado || diagnosis.groupIdNormalizado !== config.groupId) return null;
  return JSON.stringify({ ...diagnosis, senderRaw: maskPhoneForLog(diagnosis.senderRaw) });
}
