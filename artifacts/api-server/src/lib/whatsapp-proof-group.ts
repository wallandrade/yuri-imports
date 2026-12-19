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
 * - Cruzamento com a Ka: este banco é o da Yuri. A base de hashes compartilhada
 *   entre as lojas depende da Ka rodar o mesmo ramo contra a mesma base.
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
 */

export const PROOF_GROUP_SOURCE = "whatsapp_group";

export type ProofGroupConfig = {
  groupId: string;
  allowedSenders: string[];
  /** Números do Wallace autorizados a mandar extrato. Vazio = ingestão de extrato desligada. */
  statementSenders: string[];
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
};

function switchOn(value: string | undefined): boolean {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function normalizeGroupId(value: string): string {
  return String(value || "").trim().replace(/@g\.us$/i, "");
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
    replyEnabled: switchOn(env.PROOF_GROUP_REPLY_ENABLED),
  };
}

/** Número do pedido na legenda: "#3379" em qualquer posição, ou a legenda inteira sendo só o número. */
export function parseProofOrderNumber(caption: string): number | null {
  const text = String(caption || "").trim();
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

/** Lê o payload da Z-API no formato do webhook atual. Só mensagem de grupo com mídia entra. */
export function readProofInbound(body: unknown): ProofInbound | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  const group = row.isGroup === true || row.isGroup === "true";
  if (!group || row.isNewsletter === true || row.broadcast === true) return null;
  const type = String(row.type || "");
  if (type && !/received/i.test(type)) return null;
  const media = mediaBlock(row);
  if (!media) return null;
  const participant = typeof row.participantPhone === "string"
    ? row.participantPhone
    : typeof row.participant === "string"
      ? row.participant
      : "";
  const textCaption = typeof row.text === "string" ? row.text : "";
  const caption = media.caption || textCaption;
  return {
    groupId: normalizeGroupId(String(row.phone || "")),
    chatId: String(row.phone || "").trim(),
    senderPhone: participant.trim(),
    senderName: String(row.senderName || row.notifyName || "").trim(),
    messageId: String(row.messageId || "").trim(),
    mediaKind: media.kind,
    mediaUrl: media.url,
    mimeType: media.mimeType,
    caption,
    orderNumber: parseProofOrderNumber(caption),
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
  return config.allowedSenders.some((phone) => phonesMatch(phone, inbound.senderPhone));
}

