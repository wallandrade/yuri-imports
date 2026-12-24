/**
 * Texto do card "PIX segurado" no admin.
 *
 * Duas origens usam a mesma tabela de pendências (order_payment_holds):
 * - proteção de 2º pedido do mesmo cliente (PR 82): o card fica como era;
 * - comprovante mandado no grupo interno do WhatsApp (source
 *   "whatsapp_group"): não tem valor recebido nem outro pedido, salvo
 *   quando é comprovante repetido. Aqui o card diz o que é de verdade.
 *
 * Só muda o texto. O botão continua fazendo a mesma coisa (marca pago).
 */

export const PROOF_GROUP_HOLD_SOURCE = "whatsapp_group";

/** Status em que o grupo considera o pedido aguardando pagamento. */
const AWAITING_PAYMENT_STATUSES = ["pending", "awaiting_payment"];

export type HeldPixCardInput = {
  orderId: string;
  source?: string | null;
  orderStatus?: string | null;
  otherOrderNumber?: string | null;
  otherOrderId?: string | null;
  message?: string | null;
  /** Conferência com extrato: "matched", "needs_review" ou null (sem conferência). */
  statementStatus?: string | null;
};

export type HeldPixGroupView = {
  kind: "group_pending" | "group_duplicate" | "group_not_awaiting";
  /** Linha de destaque logo abaixo do pedido. */
  headline: string;
  /** Pedido onde a mesma imagem já foi usada (só no repetido). */
  duplicateOf: string | null;
  /** Quem mandou no grupo, tirado da mensagem registrada. */
  senderName: string | null;
  /** Lembrete antes de apertar o botão. */
  hint: string;
  buttonLabel: string;
  successToast: string;
};

const STATUS_LABELS: Record<string, string> = {
  pending: "pendente",
  awaiting_payment: "aguardando pagamento",
  paid: "pago",
  completed: "concluído",
  cancelled: "cancelado",
  canceled: "cancelado",
  expired: "expirado",
};

export function orderStatusLabel(status: string | null | undefined): string {
  const key = String(status ?? "").trim().toLowerCase();
  if (!key) return "com status desconhecido";
  return STATUS_LABELS[key] ?? key;
}

export function isProofGroupHold(item: Pick<HeldPixCardInput, "source">): boolean {
  return String(item.source ?? "").trim() === PROOF_GROUP_HOLD_SOURCE;
}

/** "Remetente: Beatriz (5511...)" na mensagem do hold vira "Beatriz". */
export function proofSenderName(message: string | null | undefined): string | null {
  const match = /Remetente:\s*(.+?)\s*\(\d*\)/.exec(String(message ?? ""));
  const name = match?.[1]?.trim();
  if (!name || name === "?") return null;
  return name;
}

function duplicateOrderLabel(item: HeldPixCardInput): string | null {
  const number = String(item.otherOrderNumber ?? "").trim();
  const id = String(item.otherOrderId ?? "").trim();
  if (!number && !id) return null;
  const store = id.startsWith("ka:") ? "Ka " : "";
  return number ? `${store}#${number}` : store ? "da Ka" : "outro pedido";
}

/** Devolve null quando não é comprovante do grupo: aí o card antigo vale. */
export function heldPixGroupView(item: HeldPixCardInput): HeldPixGroupView | null {
  if (!isProofGroupHold(item)) return null;
  const senderName = proofSenderName(item.message);

  const duplicateOf = duplicateOrderLabel(item);
  if (duplicateOf) {
    const target = duplicateOf.startsWith("#") || duplicateOf.startsWith("Ka ")
      ? `no pedido ${duplicateOf}`
      : duplicateOf === "da Ka" ? "num pedido da Ka" : "em outro pedido";
    return {
      kind: "group_duplicate",
      headline: `Comprovante repetido: a mesma imagem já foi usada ${target}.`,
      duplicateOf,
      senderName,
      hint: "Só confirme se o extrato ou o banco mostrar um Pix separado para este pedido.",
      buttonLabel: "Confirmar pagamento mesmo assim",
      successToast: "Pagamento confirmado. O pedido ficou pago.",
    };
  }

  const status = String(item.orderStatus ?? "").trim().toLowerCase();
  if (status && !AWAITING_PAYMENT_STATUSES.includes(status)) {
    const label = orderStatusLabel(status);
    return {
      kind: "group_not_awaiting",
      headline: status === "paid" || status === "completed"
        ? `Comprovante recebido no grupo, mas este pedido já está ${label}.`
        : `Comprovante recebido no grupo, mas este pedido está ${label}.`,
      duplicateOf: null,
      senderName,
      hint: "Confira no extrato ou no banco antes de marcar como pago.",
      buttonLabel: "Marcar como pago mesmo assim",
      successToast: "Pedido marcado como pago.",
    };
  }

  const statement = String(item.statementStatus ?? "").trim();
  if (statement === "matched") {
    return {
      kind: "group_pending",
      headline: "O extrato confirmou o Pix deste pedido.",
      duplicateOf: null,
      senderName,
      hint: "O Pix com o valor do pedido e o nome do cliente apareceu no extrato. Confirme para marcar como pago.",
      buttonLabel: "Confirmar pagamento",
      successToast: "Pagamento confirmado. O pedido ficou pago.",
    };
  }
  if (statement === "needs_review") {
    return {
      kind: "group_pending",
      headline: "O extrato foi lido, mas não confirmou este Pix.",
      duplicateOf: null,
      senderName,
      hint: "Confira o Pix no banco antes de confirmar.",
      buttonLabel: "Confirmar pagamento",
      successToast: "Pagamento confirmado. O pedido ficou pago.",
    };
  }

  return {
    kind: "group_pending",
    headline: "Comprovante recebido no grupo, aguardando conferência.",
    duplicateOf: null,
    senderName,
    hint: "Confira o Pix no extrato ou no banco antes de confirmar.",
    buttonLabel: "Confirmar pagamento",
    successToast: "Pagamento confirmado. O pedido ficou pago.",
  };
}

/**
 * Linha de destaque no aviso de pedido da Ka, conforme o extrato. Null
 * quando não há conferência registrada (aviso antigo): fica só a mensagem.
 */
export function kaProofStatementLine(statementStatus: string | null | undefined): string | null {
  const status = String(statementStatus ?? "").trim();
  if (status === "matched") return "O extrato confirmou o Pix. Confirme o pagamento no painel da Ka.";
  if (status === "needs_review") return "O extrato foi lido, mas não confirmou este Pix. Confira no banco.";
  return null;
}

export type HoldMessageParts = {
  /** Frase explicativa, sem a parte técnica. */
  text: string;
  /** "3a2af5f94078…" (já vem cortado do servidor). */
  hash: string;
  senderName: string;
  senderPhone: string;
  messageId: string;
};

/**
 * Separa a parte técnica que o servidor cola no fim da mensagem do hold
 * ("… Hash abc… Remetente: Nome (5511…). Mensagem: 3EB0….") pra mostrar
 * em linhas com rótulo. Só visual: os textos são os mesmos. Devolve null
 * quando a mensagem não tem esse formato, e aí ela aparece inteira.
 */
export function splitHoldMessage(message: string | null | undefined): HoldMessageParts | null {
  const raw = String(message ?? "").trim();
  if (!raw) return null;
  const match = /^([\s\S]*?)\s*Hash\s+(\S+)\s+Remetente:\s*([\s\S]*?)\s*\((\d*)\)\.\s*Mensagem:\s*(\S+?)\.?$/.exec(raw);
  if (!match) return null;
  const [, text, hash, senderName, senderPhone, messageId] = match;
  if (!text.trim()) return null;
  return {
    text: text.trim(),
    hash,
    senderName: senderName.trim(),
    senderPhone,
    messageId,
  };
}

export type HoldDateInput = {
  source?: string | null;
  statementStatus?: string | null;
  /** Quando o pedido foi feito (ISO). */
  orderCreatedAt?: string | null;
  /** Dia do Pix na linha do extrato que confirmou ("AAAA-MM-DD", dia do banco). */
  statementPostedDate?: string | null;
  /** Hora dessa linha ("HH:MM", horário do banco), quando o extrato traz hora. */
  statementPostedTime?: string | null;
  /** Quando o aviso foi criado (ISO). No 2º pedido, é quando o PIX chegou. */
  createdAt?: string | null;
};

export type HoldDateRow = { label: string; value: string };

const SAO_PAULO_PARTS = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Instante (ISO) em "23/12/2026 às 14:05", no horário de São Paulo. */
export function formatSaoPauloDateTime(iso: string | null | undefined): string | null {
  const text = String(iso ?? "").trim();
  if (!text) return null;
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) return null;
  const parts: Record<string, string> = {};
  for (const part of SAO_PAULO_PARTS.formatToParts(date)) parts[part.type] = part.value;
  if (!parts.day || !parts.month || !parts.year || !parts.hour || !parts.minute) return null;
  return `${parts.day}/${parts.month}/${parts.year} às ${parts.hour}:${parts.minute}`;
}

/**
 * Dia (e hora) da linha do extrato, como o banco mandou: "23/12/2026 às
 * 14:05", ou só "23/12/2026" quando o extrato não traz hora (Inter).
 * Não passa por fuso: já é o horário de Brasília do banco.
 */
export function formatStatementDateTime(day: string | null | undefined, time: string | null | undefined): string | null {
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? "").trim());
  if (!dayMatch) return null;
  const [, year, month, dayOfMonth] = dayMatch;
  const date = `${dayOfMonth}/${month}/${year}`;
  const timeText = String(time ?? "").trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(timeText) ? `${date} às ${timeText}` : date;
}

/**
 * Linhas de data do card: quando o pedido foi feito e quando o Pix caiu.
 * - "Data do pedido": sempre que houver.
 * - "Data do Pix (extrato)": só quando o extrato confirmou o comprovante.
 * - "PIX recebido em": no 2º pedido do cliente, quando o PIX chegou.
 */
export function holdDateRows(item: HoldDateInput): HoldDateRow[] {
  const rows: HoldDateRow[] = [];
  const orderDate = formatSaoPauloDateTime(item.orderCreatedAt);
  if (orderDate) rows.push({ label: "Data do pedido", value: orderDate });
  if (isProofGroupHold(item)) {
    if (String(item.statementStatus ?? "").trim() === "matched") {
      const pixDate = formatStatementDateTime(item.statementPostedDate, item.statementPostedTime);
      if (pixDate) rows.push({ label: "Data do Pix (extrato)", value: pixDate });
    }
  } else {
    const received = formatSaoPauloDateTime(item.createdAt);
    if (received) rows.push({ label: "PIX recebido em", value: received });
  }
  return rows;
}
