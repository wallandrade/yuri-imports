export function roundOrderMoney(value: unknown): number {
  const n = Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
  return Number.isFinite(n) ? n : 0;
}

export function effectivePrepaidAmount(
  paidAmount: number | string | null | undefined,
  storeCreditFromEdit: number | string | null | undefined,
  storeCreditWithheldFromEdit?: number | string | null,
): number {
  const paid = roundOrderMoney(paidAmount);
  const alreadySettled = Math.max(0, roundOrderMoney(storeCreditFromEdit))
    + Math.max(0, roundOrderMoney(storeCreditWithheldFromEdit));
  return roundOrderMoney(Math.max(0, paid - alreadySettled));
}

export type OrderCoverInput = {
  paidAmount?: number | string | null;
  storeCreditUsed?: number | string | null;
  storeCreditFromEdit?: number | string | null;
  storeCreditWithheldFromEdit?: number | string | null;
  status?: string | null;
  total?: number | string | null;
  subtotal?: number | string | null;
  shippingCost?: number | string | null;
  insuranceAmount?: number | string | null;
  discountAmount?: number | string | null;
  /** Na edição, o total de antes. Pedido pago antigo sem paidAmount fica quitado nesse valor. */
  legacyCoveredTotal?: number | string | null;
  /** Gravado na edição que subiu o preço de um pedido já coberto. */
  editDifferenceOpen?: boolean | number | string | null;
  /** Crédito da rota Shopee já lançado na carteira. Conta como valor que já saiu. */
  shopeeRouteReturned?: number | string | null;
  /** Sobra ainda pendente de devolução. Conta como valor que já saiu da cobertura. */
  surplusPendingReturn?: number | string | null;
  /** Pix pela chave da loja: ajuste de identificação em centavos, com sinal (−99 a −1 desconto; 1 a 99 somados nos primeiros pedidos). Faz parte do preço. */
  pixUniqueCents?: number | string | null;
};

/** Ajuste do Pix pela chave em reais, com sinal (−0,71 = desconto; 0 quando não há). */
export function pixUniqueCentsAmount(value: number | string | null | undefined): number {
  const n = Number(value);
  if (!Number.isInteger(n)) return 0;
  const abs = Math.abs(n);
  if (abs < 1 || abs > 99) return 0;
  return n / 100;
}

function isLegacySettledStatus(status: string | null | undefined): boolean {
  const value = String(status || "").trim().toLowerCase();
  return value === "paid" || value === "completed";
}

/**
 * Preço bruto: subtotal + frete + seguro − desconto. Não depende do status.
 * O `total` do pedido pode estar líquido do crédito; estas colunas não.
 * Sem essas colunas, usa o total gravado (pedido antigo).
 */
export function grossOrderPrice(input: OrderCoverInput): number {
  const parts = roundOrderMoney(input.subtotal)
    + roundOrderMoney(input.shippingCost)
    + roundOrderMoney(input.insuranceAmount)
    - roundOrderMoney(input.discountAmount);
  if (parts > 0.01) return roundOrderMoney(Math.max(0, parts + pixUniqueCentsAmount(input.pixUniqueCents)));
  return roundOrderMoney(input.total);
}

/**
 * O total gravado já é o que falta cobrar: há crédito e o preço bruto é maior.
 * Não olha o status. Com PIX gravado, a comparação passa a ser com o preço bruto.
 */
export function creditAlreadyNettedFromTotal(input: OrderCoverInput): boolean {
  if (roundOrderMoney(input.paidAmount) > 0) return false;
  if (roundOrderMoney(input.storeCreditUsed) <= 0) return false;
  return grossOrderPrice(input) > roundOrderMoney(input.total) + 0.01;
}

/**
 * Cobertura, sempre: PIX real − o que já saiu + crédito aplicado.
 * Pedido pago antigo, sem PIX gravado e sem crédito, continua quitado no preço bruto.
 */
/** PIX + crédito aplicado, antes de descontar o que já saiu. */
export function inflowBeforeReturns(input: OrderCoverInput): number {
  const paid = roundOrderMoney(input.paidAmount);
  const applied = Math.max(0, roundOrderMoney(input.storeCreditUsed));
  if (paid <= 0 && applied <= 0) {
    if (!isLegacySettledStatus(input.status)) return 0;
    const base = input.legacyCoveredTotal != null ? input.legacyCoveredTotal : grossOrderPrice(input);
    return roundOrderMoney(base);
  }
  return roundOrderMoney(paid + applied);
}

/** O que já foi devolvido ou enviado. A sobra ainda pendente não entra aqui. */
export function alreadySettledReturn(input: OrderCoverInput): number {
  return roundOrderMoney(
    Math.max(0, roundOrderMoney(input.storeCreditFromEdit))
    + Math.max(0, roundOrderMoney(input.storeCreditWithheldFromEdit))
    + Math.max(0, roundOrderMoney(input.shopeeRouteReturned)),
  );
}

/**
 * Sobra que ainda pode ficar pendente.
 * max(0, cobertura bruta − preço − tudo já devolvido ou enviado).
 */
export function pendingSurplusTarget(input: OrderCoverInput & { price: number }): number {
  const gap = roundOrderMoney(inflowBeforeReturns(input) - roundOrderMoney(input.price) - alreadySettledReturn(input));
  return gap > 0.01 ? gap : 0;
}

/** Envio da sobra grava o valor como devolvido. A fila zera; a cobertura continua descontando. */
export function surplusPayoutReturnPatch(input: {
  mode: "send" | "outside";
  amount: number;
  storeCreditFromEdit: number;
  storeCreditWithheldFromEdit: number;
}): { storeCreditFromEdit: number; storeCreditWithheldFromEdit: number } {
  const amount = roundOrderMoney(input.amount);
  const fromEdit = roundOrderMoney(input.storeCreditFromEdit);
  const withheld = roundOrderMoney(input.storeCreditWithheldFromEdit);
  if (input.mode === "send") {
    return { storeCreditFromEdit: roundOrderMoney(fromEdit + amount), storeCreditWithheldFromEdit: withheld };
  }
  return { storeCreditFromEdit: fromEdit, storeCreditWithheldFromEdit: roundOrderMoney(withheld + amount) };
}

export type SurplusCreditTarget = {
  userId: string | null;
  email: string | null;
  document: string | null;
};

function cleanSurplusIdentity(value: string | null | undefined): string | null {
  const text = String(value ?? "").trim();
  return text || null;
}

function asSurplusTarget(input: SurplusCreditTarget): SurplusCreditTarget {
  return {
    userId: cleanSurplusIdentity(input.userId),
    email: cleanSurplusIdentity(input.email),
    document: cleanSurplusIdentity(input.document),
  };
}

/** Há um destino congelado. E-mail novo do corpo não conta. */
export function surplusTargetIsSet(target: SurplusCreditTarget): boolean {
  const clean = asSurplusTarget(target);
  return Boolean(clean.userId || clean.email || clean.document);
}

/**
 * Destino da sobra. Nunca usa e-mail ou CPF do corpo.
 * Se a sobra já congelou o cliente que estava no pedido, é esse.
 * Senão, os dados gravados agora.
 */
export function surplusCreditTarget(input: {
  frozen: SurplusCreditTarget;
  stored: SurplusCreditTarget;
}): SurplusCreditTarget {
  if (surplusTargetIsSet(input.frozen)) return asSurplusTarget(input.frozen);
  return asSurplusTarget(input.stored);
}

/**
 * Enquanto houver sobra pendente e o destino ainda não foi gravado, congela o cliente
 * que já estava no pedido, mesmo se a fila não aumentou nesta edição.
 * Quando a fila zera, apaga o congelamento. Null = não mexer nas colunas.
 * Troca cadastral de e-mail/CPF não entra aqui.
 */
export function nextSurplusCreditFreeze(input: {
  pendingBefore: number | string | null | undefined;
  pendingAfter: number | string | null | undefined;
  frozen: SurplusCreditTarget;
  stored: SurplusCreditTarget;
}): SurplusCreditTarget | null {
  const after = roundOrderMoney(input.pendingAfter);
  if (after <= 0.01) {
    if (!surplusTargetIsSet(input.frozen)) return null;
    return { userId: null, email: null, document: null };
  }
  if (!surplusTargetIsSet(input.frozen)) {
    return asSurplusTarget(input.stored);
  }
  return null;
}

/**
 * Desconto do pedido vindo do corpo só vale para o admin principal.
 * Vendedor limitado fica com o desconto já gravado.
 */
export function resolveOrderEditDiscount(input: {
  isPrimary: boolean;
  bodyDiscountPresent: boolean;
  bodyDiscount?: number | string | null;
  storedDiscount?: number | string | null;
}): number {
  const stored = roundOrderMoney(Math.max(0, roundOrderMoney(input.storedDiscount)));
  if (!input.isPrimary || !input.bodyDiscountPresent) return stored;
  return roundOrderMoney(Math.max(0, roundOrderMoney(input.bodyDiscount)));
}

/** Desconto da linha: o limitado não aumenta nem troca o que já estava no item. */
export function orderEditLineDiscountSource(input: {
  isPrimary: boolean;
  bodyLineDiscount: unknown;
  storedLineDiscount: unknown;
}): unknown {
  if (input.isPrimary) return input.bodyLineDiscount;
  return input.storedLineDiscount ?? 0;
}

function lineDiscountMatchKey(productId: unknown, variants: unknown): string {
  const id = String(productId || "").trim();
  if (!id) return "";
  const parts: string[] = [];
  if (Array.isArray(variants)) {
    for (const item of variants) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const group = String(row.groupName || "").trim().toLowerCase();
      const option = String(row.option || "").trim().toLowerCase();
      if (!group && !option) continue;
      parts.push(`${group}=${option}`);
    }
  }
  parts.sort();
  return `${id}\n${parts.join("|")}`;
}

export type LimitedStoredEditLine = {
  id: string;
  name: string;
  price: number;
  image: string | null;
  selectedVariants: unknown;
};

function readStoredEditLine(row: Record<string, unknown>): LimitedStoredEditLine | null {
  const id = String(row.id || "").trim();
  if (!id) return null;
  const image = typeof row.image === "string" && row.image.trim() ? row.image.trim() : null;
  return {
    id,
    name: String(row.name || "Produto").trim() || "Produto",
    price: roundOrderMoney(row.price),
    image,
    selectedVariants: row.selectedVariants,
  };
}

function sameStoredEditLine(a: LimitedStoredEditLine, b: LimitedStoredEditLine): boolean {
  return Math.abs(a.price - b.price) <= 0.01;
}

/**
 * Linha fora do catálogo para quem não é admin principal.
 * Com a mesma quantidade de linhas, o preço segue a ordem gravada.
 * Se uma linha repetida sai e o preço é o mesmo, esse preço continua, mesmo com nome ou foto diferentes.
 * Se os preços são diferentes, não dá para saber qual linha ficou: responde 400
 * em vez de aplicar o preço da outra. Sem linha equivalente, também 400.
 * Preço, nome e imagem do corpo não entram. Produto que está no catálogo, mesmo esgotado, não passa aqui.
 */
export function classifyLimitedEditLines(input: {
  storedProducts: unknown;
  incoming: Array<{ id?: unknown; selectedVariants?: unknown; name?: unknown; price?: unknown; image?: unknown }>;
  catalogIds: ReadonlySet<string>;
}): { ok: true; lines: Array<{ source: "catalog" } | ({ source: "stored" } & LimitedStoredEditLine)> }
  | { ok: false; status: 400; error: "UNKNOWN_PRODUCT" | "AMBIGUOUS_LINE"; message: string } {
  const storedByKey = new Map<string, LimitedStoredEditLine[]>();
  if (Array.isArray(input.storedProducts)) {
    for (const item of input.storedProducts) {
      if (!item || typeof item !== "object") continue;
      const line = readStoredEditLine(item as Record<string, unknown>);
      if (!line) continue;
      const key = lineDiscountMatchKey(line.id, line.selectedVariants);
      if (!key) continue;
      const list = storedByKey.get(key) ?? [];
      list.push(line);
      storedByKey.set(key, list);
    }
  }
  const incomingKeys = input.incoming.map((item) => {
    const id = String(item?.id || "").trim();
    if (id && input.catalogIds.has(id)) return "";
    return lineDiscountMatchKey(item?.id, item?.selectedVariants);
  });
  const incomingCounts = new Map<string, number>();
  for (const key of incomingKeys) {
    if (!key) continue;
    incomingCounts.set(key, (incomingCounts.get(key) ?? 0) + 1);
  }
  const cursor = new Map<string, number>();
  const lines: Array<{ source: "catalog" } | ({ source: "stored" } & LimitedStoredEditLine)> = [];
  for (let index = 0; index < input.incoming.length; index += 1) {
    const item = input.incoming[index];
    const id = String(item?.id || "").trim();
    if (id && input.catalogIds.has(id)) {
      lines.push({ source: "catalog" });
      continue;
    }
    const key = incomingKeys[index] || "";
    const list = key ? storedByKey.get(key) ?? [] : [];
    const incomingCount = incomingCounts.get(key) ?? 0;
    if (!key || incomingCount > list.length || list.length === 0) {
      return {
        ok: false,
        status: 400,
        error: "UNKNOWN_PRODUCT",
        message: "Este item não está no catálogo nem neste pedido.",
      };
    }
    if (incomingCount < list.length && !list.every((line) => sameStoredEditLine(line, list[0]!))) {
      return {
        ok: false,
        status: 400,
        error: "AMBIGUOUS_LINE",
        message: "Há linhas repetidas deste item com preços diferentes. Só o admin principal pode tirar uma delas.",
      };
    }
    const cursorIndex = cursor.get(key) ?? 0;
    cursor.set(key, cursorIndex + 1);
    const stored = incomingCount === list.length ? list[cursorIndex] : list[0];
    if (!stored) {
      return {
        ok: false,
        status: 400,
        error: "UNKNOWN_PRODUCT",
        message: "Este item não está no catálogo nem neste pedido.",
      };
    }
    lines.push({ source: "stored", ...stored });
  }
  return { ok: true, lines };
}

/**
 * Desconto que o vendedor limitado pode manter, na ordem das linhas enviadas.
 * Cada linha repetida usa o desconto da ocorrência dela, não o da primeira.
 * Se entrou ou saiu linha daquele item, o desconto dessas linhas fica zero:
 * o valor de uma linha removida não passa para a que ficou.
 */
export function limitedLineDiscountsForEdit(
  storedProducts: unknown,
  incoming: Array<{ id?: unknown; selectedVariants?: unknown }>,
): number[] {
  const storedByKey = new Map<string, number[]>();
  if (Array.isArray(storedProducts)) {
    for (const item of storedProducts) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const key = lineDiscountMatchKey(row.id, row.selectedVariants);
      if (!key) continue;
      const list = storedByKey.get(key) ?? [];
      list.push(roundOrderMoney(Math.max(0, roundOrderMoney(row.lineDiscount))));
      storedByKey.set(key, list);
    }
  }
  const incomingKeys = incoming.map((item) => lineDiscountMatchKey(item?.id, item?.selectedVariants));
  const incomingCounts = new Map<string, number>();
  for (const key of incomingKeys) {
    if (!key) continue;
    incomingCounts.set(key, (incomingCounts.get(key) ?? 0) + 1);
  }
  const cursor = new Map<string, number>();
  return incomingKeys.map((key) => {
    const storedList = key ? storedByKey.get(key) ?? [] : [];
    if (!key || (incomingCounts.get(key) ?? 0) !== storedList.length) return 0;
    const index = cursor.get(key) ?? 0;
    cursor.set(key, index + 1);
    return storedList[index] ?? 0;
  });
}

/**
 * E-mail e CPF do corpo. O limitado não grava. O admin principal pode corrigir o cadastro.
 * O destino do crédito é sempre o que já estava gravado, nunca o corpo.
 */
export function resolveOrderEditContactWrite(input: {
  isPrimary: boolean;
  bodyEmailPresent: boolean;
  bodyDocumentPresent: boolean;
  bodyEmail?: string | null;
  bodyDocument?: string | null;
  storedEmail?: string | null;
  storedDocument?: string | null;
}): {
  writeEmail: string | null | undefined;
  writeDocument: string | null | undefined;
  creditEmail: string | null;
  creditDocument: string | null;
} {
  const creditEmail = cleanSurplusIdentity(input.storedEmail);
  const creditDocument = cleanSurplusIdentity(input.storedDocument);
  if (!input.isPrimary) {
    return { writeEmail: undefined, writeDocument: undefined, creditEmail, creditDocument };
  }
  return {
    writeEmail: input.bodyEmailPresent ? cleanSurplusIdentity(input.bodyEmail) : undefined,
    writeDocument: input.bodyDocumentPresent ? cleanSurplusIdentity(input.bodyDocument) : undefined,
    creditEmail,
    creditDocument,
  };
}

/** Pedido já pago, sem diferença aberta: marcar pago de novo não mexe no valor. */
export function repeatPaidConfirmIsNoop(input: {
  status: unknown;
  confirmedDifference: number;
}): boolean {
  return isConfirmedPaidOrderStatus(input.status) && roundOrderMoney(input.confirmedDifference) <= 0.01;
}

export function coveredOrderAmount(input: OrderCoverInput): number {
  const paid = roundOrderMoney(input.paidAmount);
  const applied = Math.max(0, roundOrderMoney(input.storeCreditUsed));
  const returned = alreadySettledReturn(input) + Math.max(0, roundOrderMoney(input.surplusPendingReturn));
  if (paid <= 0 && applied <= 0 && returned <= 0) {
    if (!isLegacySettledStatus(input.status)) return 0;
    const base = input.legacyCoveredTotal != null ? input.legacyCoveredTotal : grossOrderPrice(input);
    return roundOrderMoney(base);
  }
  return roundOrderMoney(Math.max(0, paid - returned + applied));
}

/** O que ainda falta cobrar: preço bruto − cobertura. */
export function amountStillToCollect(input: OrderCoverInput): number {
  const due = roundOrderMoney(grossOrderPrice(input) - coveredOrderAmount(input));
  return due > 0.01 ? due : 0;
}

/** Valor que o webhook grava em paidAmount: o PIX que entrou, no máximo o total do pedido. */
export function paidAmountForConfirmedPix(input: {
  gatewayAmount?: number | string | null;
  orderTotal?: number | string | null;
  existingPaidAmount?: number | string | null;
}): string | null {
  if (roundOrderMoney(input.existingPaidAmount) > 0) return null;
  const fromGateway = roundOrderMoney(input.gatewayAmount);
  const fromOrder = roundOrderMoney(input.orderTotal);
  if (fromGateway > 0.01) {
    const capped = fromOrder > 0.01 ? Math.min(fromGateway, fromOrder) : fromGateway;
    return roundOrderMoney(capped).toFixed(2);
  }
  if (fromOrder > 0.01) return fromOrder.toFixed(2);
  return null;
}

/** Com valor do gateway, soma no máximo o teto. Sem valor confiável, usa o teto. */
export function cappedIncomingAmount(input: {
  gatewayAmount?: number | string | null;
  ceiling: number | string | null | undefined;
}): number {
  const ceiling = roundOrderMoney(input.ceiling);
  const gateway = roundOrderMoney(input.gatewayAmount);
  if (!(gateway > 0.01)) return ceiling;
  if (!(ceiling > 0.01)) return gateway;
  return roundOrderMoney(Math.min(gateway, ceiling));
}

/** Callback legado só confirma cobrança e pedido que ainda esperam pagamento. */
export function legacyChargeCallbackMayApply(input: {
  tokenValid: boolean;
  chargeStatus: string;
  hasOrder: boolean;
  orderStatus?: string | null;
}): boolean {
  if (!input.tokenValid) return false;
  if (String(input.chargeStatus || "").trim().toLowerCase() !== "awaiting_payment") return false;
  if (!input.hasOrder) return true;
  return String(input.orderStatus || "").trim().toLowerCase() === "awaiting_payment";
}

/** A devolução não entrou na carteira: a edição não pode ficar pela metade. */
/** A devolução só roda fora de pedido cancelado e com a carteira ligada. */
export function orderEditWillCreditWallet(
  status: string | null | undefined,
  walletCredit: number,
  skipWallet: boolean,
): boolean {
  const value = String(status || "").trim().toLowerCase();
  if (value === "cancelled" || value === "canceled" || value === "cancelado") return false;
  if (skipWallet) return false;
  return roundOrderMoney(walletCredit) > 0.01;
}

export function walletRefundBlocksEdit(input: {
  expectedCredit: number;
  skipped?: string | null;
  credited: number;
}): boolean {
  if (roundOrderMoney(input.expectedCredit) <= 0.01) return false;
  if (input.skipped === "cancelled") return false;
  return roundOrderMoney(input.credited) <= 0.01;
}

export class WalletCreditFailed extends Error {
  readonly code = "WALLET_CREDIT_FAILED";

  constructor() {
    super("WALLET_CREDIT_FAILED");
    this.name = "WalletCreditFailed";
  }
}

type WalletCreditOutcome = {
  credited: number;
  skipped: string | null;
  balance: number | null;
  userId: string | null;
};

/**
 * Grava o pedido e o crédito na mesma transação.
 * Qualquer falha, inclusive recusa da carteira, desfaz os dois.
 */
export async function saveOrderEditWithSurplus<TTx>(input: {
  transaction: <T>(fn: (tx: TTx) => Promise<T>) => Promise<T>;
  writeOrder: (tx: TTx) => Promise<void>;
  creditSurplus: (tx: TTx) => Promise<WalletCreditOutcome>;
  expectedCredit: number | (() => number);
}): Promise<WalletCreditOutcome> {
  return input.transaction(async (tx) => {
    await input.writeOrder(tx);
    const wallet = await input.creditSurplus(tx);
    const expectedCredit = typeof input.expectedCredit === "function"
      ? input.expectedCredit()
      : input.expectedCredit;
    if (walletRefundBlocksEdit({
      expectedCredit,
      skipped: wallet.skipped,
      credited: wallet.credited,
    })) {
      throw new WalletCreditFailed();
    }
    return wallet;
  });
}

export type OrderEditCoverage = {
  covered: number;
  /** Crédito já aplicado que volta para a carteira. */
  creditReturned: number;
  nextStoreCreditUsed: number;
  /** Sobra do PIX, no caminho antigo da carteira. */
  paidSurplus: number;
};

/**
 * Quanto ainda dá para devolver: valor coberto − novo total.
 * O crédito aplicado volta primeiro. O que sobrar do PIX segue storeCreditFromEdit.
 */
export function orderEditCoverageAdjustment(input: OrderCoverInput & { newTotal: number }): OrderEditCoverage {
  const covered = coveredOrderAmount(input);
  const applied = Math.max(0, roundOrderMoney(input.storeCreditUsed));
  const excess = roundOrderMoney(covered - roundOrderMoney(input.newTotal));
  if (excess <= 0.01) {
    return { covered, creditReturned: 0, nextStoreCreditUsed: applied, paidSurplus: 0 };
  }
  const creditReturned = roundOrderMoney(Math.min(applied, excess));
  const paidSurplus = roundOrderMoney(Math.max(0, excess - creditReturned));
  return {
    covered,
    creditReturned,
    nextStoreCreditUsed: roundOrderMoney(applied - creditReturned),
    paidSurplus: paidSurplus > 0.01 ? paidSurplus : 0,
  };
}

/**
 * Quanto ainda dá para mandar à carteira: valor coberto − novo total.
 * Já creditado e já retido na loja saem dessa conta. O crédito aplicado entra.
 */
export function computeOrderEditSurplus(input: OrderCoverInput & { newTotal: number }): number {
  const paid = roundOrderMoney(input.paidAmount);
  if (paid <= 0 && roundOrderMoney(input.storeCreditUsed) <= 0) return 0;
  const adjustment = orderEditCoverageAdjustment(input);
  const surplus = roundOrderMoney(adjustment.creditReturned + adjustment.paidSurplus);
  return surplus > 0.01 ? surplus : 0;
}

export type OrderEditSurplusDisposition = {
  covered: number;
  /** A edição não credita carteira. Fica zero. */
  walletCredit: number;
  nextStoreCreditUsed: number;
  /** Sobra do PIX que fica na loja. A edição não usa mais este caminho. */
  withheldIncrease: number;
  /** Sobra do PIX que foi para a carteira. A edição não usa mais este caminho. */
  fromEditIncrease: number;
  /** Sobra que fica pendente para o admin principal devolver. */
  pendingIncrease: number;
  /** Sobra pendente depois da edição. Cai quando o preço sobe e consome a fila. */
  pendingAfter: number;
  /** Quanto da fila a subida do preço consumiu. Nunca abaixo de zero. */
  pendingConsumed: number;
};

/**
 * A sobra nunca entra na carteira sozinha. Fica pendente no pedido.
 * O crédito já aplicado continua na cobertura. A caixa antiga não muda isso.
 */
export function planOrderEditSurplusDisposition(input: OrderCoverInput & {
  newTotal: number;
  skipWallet?: boolean;
}): OrderEditSurplusDisposition {
  const adjustment = orderEditCoverageAdjustment(input);
  const target = pendingSurplusTarget({ ...input, price: roundOrderMoney(input.newTotal) });
  const pendingAfter = target > 0.01 ? target : 0;
  const currentPending = roundOrderMoney(input.surplusPendingReturn);
  const pendingConsumed = roundOrderMoney(Math.max(0, currentPending - pendingAfter));
  const pendingIncrease = roundOrderMoney(Math.max(0, pendingAfter - currentPending));
  return {
    covered: adjustment.covered,
    walletCredit: 0,
    nextStoreCreditUsed: Math.max(0, roundOrderMoney(input.storeCreditUsed)),
    withheldIncrease: 0,
    fromEditIncrease: 0,
    pendingIncrease: pendingIncrease > 0.01 ? pendingIncrease : 0,
    pendingAfter,
    pendingConsumed: pendingConsumed > 0.01 ? pendingConsumed : 0,
  };
}

/**
 * Uma conta só para status, marcador e sobra.
 * A subida do preço consome a sobra pendente antes de abrir diferença.
 * O que o admin principal já devolveu (carteira ou por fora) não volta.
 */
export function planOrderEditSettlement(input: OrderCoverInput & {
  newTotal: number;
  currentStatus: string;
  isPaidStatus: boolean;
  previousTotal: number;
  editDifferenceOpen?: boolean | number | string | null;
  skipWallet?: boolean;
}): OrderEditSurplusDisposition & {
  status: string;
  editDifferenceOpen: boolean;
  openDifference: number;
} {
  const price = roundOrderMoney(input.newTotal);
  const disposition = planOrderEditSurplusDisposition({ ...input, newTotal: price });
  const cover: OrderCoverInput = {
    ...input,
    surplusPendingReturn: disposition.pendingAfter,
    legacyCoveredTotal: input.previousTotal,
    status: input.currentStatus,
    total: input.previousTotal,
  };
  const covered = coveredOrderAmount(cover);
  const status = nextStatusAfterOrderEdit({
    currentStatus: input.currentStatus,
    newTotal: price,
    paidAmount: input.paidAmount != null ? roundOrderMoney(input.paidAmount) : null,
    storeCreditFromEdit: roundOrderMoney(input.storeCreditFromEdit),
    storeCreditWithheldFromEdit: roundOrderMoney(input.storeCreditWithheldFromEdit),
    isPaidStatus: input.isPaidStatus,
    previousTotal: input.previousTotal,
    storeCreditUsed: roundOrderMoney(input.storeCreditUsed),
    shopeeRouteReturned: roundOrderMoney(input.shopeeRouteReturned),
    surplusPendingReturn: disposition.pendingAfter,
  });
  const editDifferenceOpen = nextEditDifferenceOpen({
    previous: {
      ...cover,
      editDifferenceOpen: input.editDifferenceOpen ?? false,
    },
    merchandiseTotal: price,
  });
  const gap = roundOrderMoney(Math.max(0, price - covered));
  return {
    ...disposition,
    covered,
    status,
    editDifferenceOpen,
    openDifference: editDifferenceOpen && gap > 0.01 ? gap : 0,
  };
}

/** Quanto da sobra pendente esta ação pode usar. O valor vem do pedido, não do corpo. */
export function planSurplusPayout(input: {
  pending: number | string | null | undefined;
  amount?: number | string | null;
}): { ok: true; amount: number; pendingAfter: number } | { ok: false; reason: "none" | "too_much" } {
  const pending = roundOrderMoney(input.pending);
  if (pending <= 0.01) return { ok: false, reason: "none" };
  const requested = input.amount == null || input.amount === ""
    ? pending
    : roundOrderMoney(input.amount);
  if (requested <= 0.01 || requested > pending + 0.001) return { ok: false, reason: "too_much" };
  return { ok: true, amount: requested, pendingAfter: roundOrderMoney(pending - requested) };
}

export function nextStatusAfterOrderEdit(input: {
  currentStatus: string;
  newTotal: number;
  paidAmount: number | null | undefined;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
  isPaidStatus: boolean;
  previousTotal: number;
  storeCreditUsed?: number | null;
  shopeeRouteReturned?: number | null;
  surplusPendingReturn?: number | string | null;
}): string {
  const status = String(input.currentStatus || "").trim().toLowerCase();
  if (status === "cancelled" || status === "canceled" || status === "cancelado") {
    return input.currentStatus;
  }

  const covered = coveredOrderAmount({
    ...input,
    status: input.currentStatus,
    legacyCoveredTotal: input.previousTotal,
  });
  if (covered > 0) {
    if (roundOrderMoney(input.newTotal) > covered + 0.01) {
      // Concluído não volta para a fila. Pago fica segurado até a diferença.
      if (status === "completed") return input.currentStatus;
      return "awaiting_payment";
    }
    if (status === "paid" || status === "completed") return input.currentStatus;
    return "paid";
  }

  if (input.isPaidStatus && roundOrderMoney(input.newTotal) > roundOrderMoney(input.previousTotal) + 0.01) {
    if (status === "completed") return input.currentStatus;
    return "awaiting_payment";
  }

  return input.currentStatus;
}

export function hasEditDifferenceMarker(value: boolean | number | string | null | undefined): boolean {
  if (value === true || value === 1) return true;
  const text = String(value ?? "").trim().toLowerCase();
  return text === "1" || text === "true";
}

/**
 * Diferença só existe quando a edição gravou o marcador e ainda falta cobrar.
 * Pedido awaiting_payment comum, cartão e PIX parcial ficam em zero.
 */
/** O marcador entra na chamada. Omitir a chave é erro de typecheck. */
export type EditDifferenceOrder = OrderCoverInput & {
  editDifferenceOpen: boolean | number | string | null;
};

export function openEditBalance(input: EditDifferenceOrder): number {
  if (!hasEditDifferenceMarker(input.editDifferenceOpen)) return 0;
  const due = amountStillToCollect(input);
  return due > 0.01 ? due : 0;
}

/**
 * Liga o marcador só se o pedido já estava quitado (pago ou concluído,
 * cobertura >= preço anterior) e a edição sobe o preço acima disso.
 * Pendente com saldo, PIX parcial e cartão não ligam.
 */
export function editRaisesCoveredPrice(input: {
  previous: EditDifferenceOrder;
  merchandiseTotal: number;
}): boolean {
  const status = String(input.previous.status || "").trim().toLowerCase();
  if (status !== "paid" && status !== "completed") return false;
  const covered = coveredOrderAmount({
    ...input.previous,
    legacyCoveredTotal: input.previous.legacyCoveredTotal ?? input.previous.total,
  });
  const previousPrice = roundOrderMoney(input.previous.total);
  if (covered + 0.01 < previousPrice) return false;
  return roundOrderMoney(input.merchandiseTotal) > covered + 0.01;
}

/** Desliga quando o novo preço cabe na cobertura. Senão mantém o que já estava ligado, ou liga se a edição quitada subiu o preço. */
export function nextEditDifferenceOpen(input: {
  previous: EditDifferenceOrder;
  merchandiseTotal: number;
}): boolean {
  const covered = coveredOrderAmount({
    ...input.previous,
    legacyCoveredTotal: input.previous.legacyCoveredTotal ?? input.previous.total,
  });
  if (roundOrderMoney(input.merchandiseTotal) <= covered + 0.01) return false;
  if (editRaisesCoveredPrice(input)) return true;
  return hasEditDifferenceMarker(input.previous.editDifferenceOpen);
}

/** Quanto o PIX precisa ficar para a cobertura alcançar o preço. Soma só o que ainda falta. */
export function paidAmountThatCoversPrice(order: OrderCoverInput): number {
  return roundOrderMoney(roundOrderMoney(order.paidAmount) + amountStillToCollect(order));
}

/**
 * Marcar pago no admin.
 * Diferença aberta: o limitado trava; o principal sobe paidAmount só o que falta.
 * Já pago ou concluído, sem diferença: o valor fica como está. Nada de max(paid, total).
 * A primeira confirmação, ainda fora de pago, grava o total quando ainda não há paidAmount.
 */
export function reconcileManualPaidAmount(input: {
  isPrimary: boolean;
  order: EditDifferenceOrder;
}): { blocked: boolean; paidAmount: number | null; editDifferenceOpen: boolean; confirmedDifference: number } {
  const due = openEditBalance(input.order);
  const marker = hasEditDifferenceMarker(input.order.editDifferenceOpen);
  const paid = roundOrderMoney(input.order.paidAmount);
  if (due > 0.01 && !input.isPrimary) {
    return { blocked: true, paidAmount: null, editDifferenceOpen: marker, confirmedDifference: 0 };
  }
  if (due > 0.01 && input.isPrimary) {
    const paidAmount = paidAmountThatCoversPrice(input.order);
    return { blocked: false, paidAmount, editDifferenceOpen: false, confirmedDifference: due };
  }
  if (isConfirmedPaidOrderStatus(input.order.status)) {
    return {
      blocked: false,
      paidAmount: paid > 0.01 ? paid : null,
      editDifferenceOpen: false,
      confirmedDifference: 0,
    };
  }
  const total = roundOrderMoney(input.order.total);
  const next = roundOrderMoney(Math.max(paid, total));
  return {
    blocked: false,
    paidAmount: next > 0.01 ? next : null,
    editDifferenceOpen: false,
    confirmedDifference: 0,
  };
}

/** Texto da auditoria. Diferença confirmada leva quem e o valor. Sem mudança, não grava. */
/** Cobrança de diferença entra no pedido uma vez. A segunda chamada não soma. */
export function planDifferenceChargeApply(input: {
  alreadyApplied: boolean;
  chargeAmount: number;
  gatewayAmount?: number | null;
  order: OrderCoverInput;
}): {
  applied: boolean;
  addedAmount: number;
  paidAmount: number;
  status: string;
  editDifferenceOpen: boolean;
} {
  const currentPaid = roundOrderMoney(input.order.paidAmount);
  const currentStatus = String(input.order.status || "");
  const marker = hasEditDifferenceMarker(input.order.editDifferenceOpen);
  if (input.alreadyApplied) {
    return {
      applied: false,
      addedAmount: 0,
      paidAmount: currentPaid,
      status: currentStatus,
      editDifferenceOpen: marker,
    };
  }
  const addedAmount = cappedIncomingAmount({
    gatewayAmount: input.gatewayAmount,
    ceiling: input.chargeAmount,
  });
  const settled = statusAfterDifferencePix(input.order, addedAmount);
  return {
    applied: true,
    addedAmount,
    paidAmount: settled.paidAmount,
    status: settled.status,
    editDifferenceOpen: settled.editDifferenceOpen,
  };
}

/** Cobrança paga não volta para outro status. */
export function chargeStatusLeavePaidBlocked(current: string, next: string): boolean {
  return String(current || "").trim().toLowerCase() === "paid" && String(next || "").trim().toLowerCase() !== "paid";
}

/** Só o admin principal marca a cobrança como paga ou propaga o comprovante. */
export function manualChargeMayMarkPaid(isPrimary: boolean): boolean {
  return isPrimary === true;
}

/** Cobrança que já está paga, inclusive de antes do marcador, não propaga de novo. */
export function differenceChargeMayPropagate(input: { status: string; alreadyApplied: boolean }): boolean {
  if (String(input.status || "").trim().toLowerCase() === "paid") return false;
  if (input.alreadyApplied) return false;
  return true;
}

/** Metadados de uma cobrança que já não propaga: grava comprovante e o primeiro transactionId. */
export function planSettledChargeMetadata(input: {
  existingTransactionId?: string | null;
  incomingTransactionId?: string | null;
  proofUrl?: string | null;
  proofUrls?: string | null;
}): {
  proofUrl: string | null;
  proofUrls: string | null;
  transactionId: string | null;
  transactionConflict: boolean;
} {
  const proofUrl = String(input.proofUrl || "").trim();
  const incoming = String(input.incomingTransactionId || "").trim();
  const existing = String(input.existingTransactionId || "").trim();
  let transactionId: string | null = null;
  let transactionConflict = false;
  if (incoming) {
    if (!existing) transactionId = incoming;
    else if (existing !== incoming) transactionConflict = true;
  }
  return {
    proofUrl: proofUrl || null,
    proofUrls: proofUrl ? String(input.proofUrls || "").trim() || null : null,
    transactionId,
    transactionConflict,
  };
}

/** Aviso da lista de cobranças, só depois que a transação gravou. */
export function chargeEventsToBroadcast(input: {
  becamePaid: boolean;
  becameCancelled: boolean;
}): Array<"charge_paid" | "charge_status_updated"> {
  const events: Array<"charge_paid" | "charge_status_updated"> = [];
  if (input.becamePaid) events.push("charge_paid");
  if (input.becameCancelled) events.push("charge_status_updated");
  return events;
}

export function manualPaidAuditDetail(input: {
  confirmedDifference: number;
  who: string;
  fromStatus: string;
  toStatus: string;
}): string | null {
  if (input.confirmedDifference > 0.01) {
    const who = input.who.trim();
    return `Confirmou diferença de R$ ${input.confirmedDifference.toFixed(2)}${who ? ` por ${who}` : ""}. De ${input.fromStatus} para ${input.toStatus}`;
  }
  if (input.fromStatus !== input.toStatus) return `De ${input.fromStatus} para ${input.toStatus}`;
  return null;
}

/** Comprovante não iguala paidAmount ao total enquanto a diferença da edição está aberta. */
export function proofConfirmedPaidAmount(order: EditDifferenceOrder): number | null {
  if (openEditBalance(order) > 0.01) return null;
  const next = roundOrderMoney(Math.max(roundOrderMoney(order.paidAmount), roundOrderMoney(order.total)));
  return next > 0.01 ? next : null;
}

/** Com diferença aberta o comprovante só anexa o arquivo. Sem diferença, segue como na main. */
export function proofUploadKeepsOpenDifference(order: EditDifferenceOrder): boolean {
  return openEditBalance(order) > 0.01;
}

/**
 * PIX da diferença entra na cobertura (PIX + crédito − devolvido).
 * A trava sai quando o coberto alcança o preço, e fica se o PIX não cobre o que voltou à carteira.
 */
export function statusAfterDifferencePix(order: OrderCoverInput, addedAmount: number): {
  paidAmount: number;
  status: string;
  editDifferenceOpen: boolean;
} {
  const nextPaid = roundOrderMoney(roundOrderMoney(order.paidAmount) + roundOrderMoney(addedAmount));
  const due = amountStillToCollect({ ...order, paidAmount: nextPaid });
  const current = String(order.status || "").trim().toLowerCase();
  let status = due <= 0.01
    ? (current === "completed" ? "completed" : "paid")
    : "awaiting_payment";
  if ((current === "paid" || current === "completed") && status === "awaiting_payment") {
    status = current;
  }
  return {
    paidAmount: nextPaid,
    status,
    editDifferenceOpen: due > 0.01 && hasEditDifferenceMarker(order.editDifferenceOpen),
  };
}

export type LockedEditRow = EditDifferenceOrder & {
  proofUrl?: string | null;
  proofUrls?: string[] | string | null;
  shopeeWalletCreditedAt?: Date | string | null;
  shopeeSurplusQueuedAt?: Date | string | null;
  shopeeReturnedAmount?: number | string | null;
};

/** Plano de dinheiro a partir da linha já travada. Duas edições seguidas não creditam a mesma sobra. */
export function recomputeLockedOrderEdit(input: {
  merchandiseTotal: number;
  skipWallet: boolean;
  actor: SellerItemEditActor;
  row: LockedEditRow;
}) {
  const row = input.row;
  const paidAmount = row.paidAmount != null ? roundOrderMoney(row.paidAmount) : null;
  const shopeeRouteReturned = shopeeRouteReturnedAmount({
    ...row,
    shopeeReturnedAmount: row.shopeeReturnedAmount,
  });
  const editPlan = planSellerOrderItemEdit({
    actor: input.actor,
    currentStatus: String(row.status || ""),
    previousTotal: roundOrderMoney(row.total),
    newTotal: input.merchandiseTotal,
    paidAmount: paidAmount && paidAmount > 0 ? paidAmount : null,
    storeCreditFromEdit: roundOrderMoney(row.storeCreditFromEdit),
    storeCreditWithheldFromEdit: roundOrderMoney(row.storeCreditWithheldFromEdit),
    storeCreditUsed: roundOrderMoney(row.storeCreditUsed),
    proofUrl: row.proofUrl,
    proofUrls: row.proofUrls,
    shopeeRouteReturned,
  });
  const netEdit = pendingNetEditSettlement({
    merchandiseTotal: input.merchandiseTotal,
    status: row.status,
    paidAmount,
    storeCreditUsed: row.storeCreditUsed,
    storeCreditFromEdit: row.storeCreditFromEdit,
    storeCreditWithheldFromEdit: row.storeCreditWithheldFromEdit,
    total: row.total,
    subtotal: row.subtotal,
    shippingCost: row.shippingCost,
    insuranceAmount: row.insuranceAmount,
    discountAmount: row.discountAmount,
    pixUniqueCents: row.pixUniqueCents,
    skipWallet: input.skipWallet,
    shopeeRouteReturned,
  });
  const settlement = planOrderEditSettlement({
    newTotal: input.merchandiseTotal,
    currentStatus: String(row.status || ""),
    isPaidStatus: isConfirmedPaidOrderStatus(row.status),
    previousTotal: roundOrderMoney(row.total),
    editDifferenceOpen: row.editDifferenceOpen,
    paidAmount,
    storeCreditUsed: row.storeCreditUsed,
    storeCreditFromEdit: row.storeCreditFromEdit,
    storeCreditWithheldFromEdit: row.storeCreditWithheldFromEdit,
    total: row.total,
    subtotal: row.subtotal,
    shippingCost: row.shippingCost,
    insuranceAmount: row.insuranceAmount,
    discountAmount: row.discountAmount,
    pixUniqueCents: row.pixUniqueCents,
    status: row.status,
    legacyCoveredTotal: row.total,
    skipWallet: input.skipWallet,
    shopeeRouteReturned,
    surplusPendingReturn: row.surplusPendingReturn,
  });
  const surplus = settlement;
  const status = !editPlan.allowed
    ? editPlan.status
    : (netEdit?.status || settlement.status);
  const editDifferenceOpen = editPlan.allowed
    ? settlement.editDifferenceOpen
    : hasEditDifferenceMarker(row.editDifferenceOpen);
  const recordPaidAmount = shouldFillMissingPaidAmount({
    paidAmount,
    isPaidStatus: isConfirmedPaidOrderStatus(row.status),
    storeCreditUsed: roundOrderMoney(row.storeCreditUsed),
  })
    ? roundOrderMoney(row.total)
    : null;
  return {
    status,
    storedTotal: netEdit ? netEdit.storedTotal : input.merchandiseTotal,
    surplus,
    paidAmount,
    recordPaidAmount,
    storeCreditFromEdit: roundOrderMoney(row.storeCreditFromEdit),
    storeCreditWithheldFromEdit: roundOrderMoney(row.storeCreditWithheldFromEdit),
    storeCreditUsed: roundOrderMoney(row.storeCreditUsed),
    willCredit: orderEditWillCreditWallet(status, surplus.walletCredit, input.skipWallet),
    editDifferenceOpen,
  };
}

/** O que a carteira grava a partir do plano já fechado. Não recalcula a cobertura. */
export function surplusOrderPatch(input: {
  plan: OrderEditSurplusDisposition;
  credited: number;
  storeCreditFromEdit: number;
  storeCreditWithheldFromEdit: number;
  storeCreditUsed: number;
  skipWallet: boolean;
}): {
  storeCreditUsed: number | null;
  storeCreditFromEdit: number | null;
  storeCreditWithheldFromEdit: number | null;
} {
  const usedChanged = Math.abs(input.plan.nextStoreCreditUsed - input.storeCreditUsed) > 0.01;
  let storeCreditUsed: number | null = null;
  let storeCreditFromEdit: number | null = null;
  let storeCreditWithheldFromEdit: number | null = null;
  if (usedChanged && (input.skipWallet || input.credited > 0.01)) {
    storeCreditUsed = input.plan.nextStoreCreditUsed;
  }
  if (input.plan.withheldIncrease > 0.01) {
    storeCreditWithheldFromEdit = roundOrderMoney(input.storeCreditWithheldFromEdit + input.plan.withheldIncrease);
  }
  if (input.plan.fromEditIncrease > 0.01 && input.credited > 0.01) {
    const paidPart = roundOrderMoney(Math.min(
      input.plan.fromEditIncrease,
      Math.max(0, input.credited - (input.plan.walletCredit - input.plan.fromEditIncrease)),
    ));
    if (paidPart > 0.01) {
      storeCreditFromEdit = roundOrderMoney(input.storeCreditFromEdit + paidPart);
    }
  }
  return { storeCreditUsed, storeCreditFromEdit, storeCreditWithheldFromEdit };
}

/** Duas edições da mesma sobra, uma depois da outra, creditam o delta uma vez. */
export function applySerializedEdits(input: {
  start: LockedEditRow;
  merchandiseTotal: number;
  times: number;
  skipWallet?: boolean;
}): {
  credited: number;
  pending: number;
  storeCreditFromEdit: number;
  storeCreditWithheldFromEdit: number;
  total: number;
  paidAmount: number | null;
} {
  let row = { ...input.start };
  const skipWallet = input.skipWallet === true;
  for (let i = 0; i < input.times; i += 1) {
    const fresh = recomputeLockedOrderEdit({
      merchandiseTotal: input.merchandiseTotal,
      skipWallet,
      actor: { role: "admin", isPrimary: true },
      row,
    });
    row = {
      ...row,
      total: fresh.storedTotal,
      status: fresh.status,
      paidAmount: fresh.recordPaidAmount ?? fresh.paidAmount,
      surplusPendingReturn: fresh.surplus.pendingAfter,
      editDifferenceOpen: fresh.editDifferenceOpen,
      storeCreditUsed: fresh.surplus.nextStoreCreditUsed,
    };
  }
  return {
    credited: 0,
    pending: roundOrderMoney(row.surplusPendingReturn),
    storeCreditFromEdit: roundOrderMoney(row.storeCreditFromEdit),
    storeCreditWithheldFromEdit: roundOrderMoney(row.storeCreditWithheldFromEdit),
    total: roundOrderMoney(row.total),
    paidAmount: row.paidAmount != null ? roundOrderMoney(row.paidAmount) : null,
  };
}

/** Receita já recebida, no máximo o preço bruto. Sem cobertura, vale o preço bruto. */
export function recognizedOrderReceipt(input: OrderCoverInput): number {
  const gross = grossOrderPrice(input);
  const stored = roundOrderMoney(input.total);
  const applied = Math.max(0, roundOrderMoney(input.storeCreditUsed));
  if (gross <= 0.01 && stored <= 0.01 && applied > 0) return applied;
  const covered = coveredOrderAmount(input);
  if (covered <= 0) return stored > 0.01 ? stored : gross;
  const price = gross > 0.01 ? gross : stored;
  return roundOrderMoney(Math.min(price, Math.max(0, covered)));
}

/**
 * Edição de pendente líquido grava o que ainda falta (preço − crédito),
 * não o preço cheio. O PIX antigo é substituído por esse valor, não somado.
 */
export function pendingNetEditSettlement(input: OrderCoverInput & {
  merchandiseTotal: number;
  skipWallet?: boolean;
}): { storedTotal: number; status: string; amountToCollect: number; replacesPendingPix: boolean } | null {
  if (!creditAlreadyNettedFromTotal(input)) return null;
  const plan = planOrderEditSurplusDisposition({
    ...input,
    newTotal: input.merchandiseTotal,
  });
  const amountToCollect = roundOrderMoney(Math.max(0, roundOrderMoney(input.merchandiseTotal) - plan.nextStoreCreditUsed));
  const merchandise = roundOrderMoney(input.merchandiseTotal);
  const storedTotal = amountToCollect <= 0.01
    ? merchandise
    : amountToCollect;
  const previousDue = roundOrderMoney(input.total);
  return {
    storedTotal,
    status: amountToCollect <= 0.01 ? "paid" : "pending",
    amountToCollect,
    replacesPendingPix: amountToCollect > 0.01 && Math.abs(amountToCollect - previousDue) > 0.01,
  };
}

export const OPEN_BALANCE_HOLD_MESSAGE = "Este pedido tem diferença em aberto. Quite a diferença antes de enviar ou emitir etiqueta.";

export function shouldFillMissingPaidAmount(input: {
  paidAmount: number | null | undefined;
  isPaidStatus: boolean;
  storeCreditUsed?: number | null;
}): boolean {
  if (roundOrderMoney(input.storeCreditUsed) > 0) return false;
  return roundOrderMoney(input.paidAmount) <= 0 && input.isPaidStatus;
}

/**
 * Valor fixo que a rota Shopee já devolveu.
 * Conta sempre: com a fila ligada, depois do envio da sobra, ou só com a data antiga.
 * Não usa o total atual, que encolhe numa edição.
 */
export function shopeeRouteReturnedAmount(input: {
  shopeeWalletCreditedAt?: Date | string | null;
  shopeeSurplusQueuedAt?: Date | string | null;
  shopeeReturnedAmount?: number | string | null;
  total?: number | string | null;
  paidAmount?: number | string | null;
}): number {
  const stored = roundOrderMoney(input.shopeeReturnedAmount);
  if (stored > 0.01) return stored;
  if (input.shopeeWalletCreditedAt == null || input.shopeeWalletCreditedAt === "") return 0;
  const paid = roundOrderMoney(input.paidAmount);
  return paid > 0.01 ? paid : 0;
}

/** Linha do pedido, com os nomes das colunas. A cobertura não aceita um recorte. */
export type OrderCoverageRow = {
  status?: string | null;
  total?: number | string | null;
  paidAmount?: number | string | null;
  storeCreditUsed?: number | string | null;
  storeCreditFromEdit?: number | string | null;
  storeCreditWithheldFromEdit?: number | string | null;
  subtotal?: number | string | null;
  shippingCost?: number | string | null;
  insuranceAmount?: number | string | null;
  discountAmount?: number | string | null;
  editDifferenceOpen?: boolean | number | string | null;
  surplusPendingReturn?: number | string | null;
  shopeeRouteReturned?: number | string | null;
  shopeeReturnedAmount?: number | string | null;
  shopeeWalletCreditedAt?: Date | string | null;
  shopeeSurplusQueuedAt?: Date | string | null;
  legacyCoveredTotal?: number | string | null;
  pixUniqueCents?: number | string | null;
};

/**
 * O pedido decide. Com edit_difference_open, a sobra e a Shopee saem da cobertura.
 * Sem o marcador, essas colunas não entram — igual ao pedido quitado de antes.
 */
export function coverageInputFromOrderRow(row: OrderCoverageRow): EditDifferenceOrder {
  const countReturns = hasEditDifferenceMarker(row.editDifferenceOpen);
  const shopeeRouteReturned = countReturns
    ? (row.shopeeRouteReturned != null ? row.shopeeRouteReturned : shopeeRouteReturnedAmount(row))
    : 0;
  return {
    status: row.status,
    total: row.total,
    paidAmount: row.paidAmount,
    storeCreditUsed: row.storeCreditUsed,
    storeCreditFromEdit: row.storeCreditFromEdit,
    storeCreditWithheldFromEdit: row.storeCreditWithheldFromEdit,
    subtotal: row.subtotal,
    shippingCost: row.shippingCost,
    insuranceAmount: row.insuranceAmount,
    discountAmount: row.discountAmount,
    pixUniqueCents: row.pixUniqueCents,
    editDifferenceOpen: row.editDifferenceOpen ?? false,
    surplusPendingReturn: countReturns ? row.surplusPendingReturn : 0,
    shopeeRouteReturned,
    legacyCoveredTotal: row.legacyCoveredTotal,
  };
}

/** Marcador ligado: não envia, não emite etiqueta e não entra na fila. */
export function shippingBlockedByOpenDifference(row: OrderCoverageRow): boolean {
  if (hasEditDifferenceMarker(row.editDifferenceOpen)) return true;
  return openEditBalance(coverageInputFromOrderRow(row)) > 0;
}

/** O abate só apaga o marcador se, depois do débito, a cobertura da diferença alcança o preço. */
export function storeCreditMayClearEditDifference(input: {
  before: OrderCoverageRow;
  nextStoreCreditUsed: number;
  nextPaidAmount: number | null;
  nextTotal: number;
  nextStatus: string;
}): boolean {
  if (!hasEditDifferenceMarker(input.before.editDifferenceOpen)) return false;
  const after = coverageInputFromOrderRow({
    ...input.before,
    editDifferenceOpen: true,
    storeCreditUsed: input.nextStoreCreditUsed,
    paidAmount: input.nextPaidAmount,
    total: input.nextTotal,
    status: input.nextStatus,
  });
  return amountStillToCollect(after) <= 0.01;
}

export function isConfirmedPaidOrderStatus(status: unknown): boolean {
  const value = String(status || "").trim().toLowerCase();
  return value === "paid" || value === "completed";
}

function pushProof(urls: string[], value: unknown) {
  const text = String(value || "").trim();
  if (!text || urls.includes(text)) return;
  urls.push(text);
}

/** Lista estável: o comprovante único entra na frente se ainda não estiver na galeria. */
export function listPaymentProofs(
  proofUrl: string | null | undefined,
  proofUrls: string[] | string | null | undefined,
): string[] {
  const urls: string[] = [];
  if (Array.isArray(proofUrls)) {
    for (const item of proofUrls) pushProof(urls, item);
  } else if (typeof proofUrls === "string" && proofUrls.trim()) {
    try {
      const parsed = JSON.parse(proofUrls) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) pushProof(urls, item);
      }
    } catch {
      pushProof(urls, proofUrls);
    }
  }
  const single = String(proofUrl || "").trim();
  if (single && !urls.includes(single)) urls.unshift(single);
  return urls;
}

/** Acrescenta um arquivo na galeria já lida com a linha travada. Não substitui a lista. */
export function appendPaymentProof(
  current: { proofUrl?: string | null; proofUrls?: string | string[] | null },
  incoming: string | null | undefined,
): { proofUrl: string | null; proofUrls: string[] } {
  const urls = listPaymentProofs(current.proofUrl, current.proofUrls);
  const next = String(incoming || "").trim();
  if (next && !urls.includes(next)) urls.push(next);
  const proofUrl = next || String(current.proofUrl || "").trim() || urls[0] || null;
  return { proofUrl, proofUrls: urls };
}

export type SellerItemEditActor = {
  role: "admin" | "vendedora";
  isPrimary: boolean;
  /** Liberação "editar pedido" do admin principal. Só conta para a vendedora aqui. */
  canEditOrders?: boolean;
};

export type SellerItemEditPlan = {
  allowed: boolean;
  status: string;
  proofUrl: string | null;
  proofUrls: string[];
  mustResubmitProofs: boolean;
};

/**
 * Vendedor limitado (admin sem acesso global) edita item com comprovantes já anexados.
 * A vendedora só edita com a liberação do admin principal, e com as mesmas regras do limitado
 * (preço do catálogo, sem mexer em desconto, e-mail ou CPF). Comprovante antigo não sai e não precisa ser enviado de novo.
 * Total maior que o pago segura o pedido. Total menor ou igual mantém o status. Concluído não muda.
 */
export function planSellerOrderItemEdit(input: {
  actor: SellerItemEditActor;
  currentStatus: string;
  previousTotal: number;
  newTotal: number;
  paidAmount: number | null | undefined;
  storeCreditFromEdit?: number | null;
  storeCreditWithheldFromEdit?: number | null;
  storeCreditUsed?: number | null;
  shopeeRouteReturned?: number | null;
  proofUrl?: string | null;
  proofUrls?: string[] | string | null;
}): SellerItemEditPlan {
  const proofUrls = listPaymentProofs(input.proofUrl, input.proofUrls);
  const proofUrl = String(input.proofUrl || "").trim() || proofUrls[0] || null;
  const status = String(input.currentStatus || "");
  if (input.actor.role === "vendedora" && input.actor.canEditOrders !== true) {
    return {
      allowed: false,
      status,
      proofUrl,
      proofUrls,
      mustResubmitProofs: false,
    };
  }

  const isPaidStatus = isConfirmedPaidOrderStatus(status);
  const paidAmount = shouldFillMissingPaidAmount({
    paidAmount: input.paidAmount,
    isPaidStatus,
    storeCreditUsed: input.storeCreditUsed,
  })
    ? input.previousTotal
    : input.paidAmount;
  const nextStatus = nextStatusAfterOrderEdit({
    currentStatus: status,
    newTotal: input.newTotal,
    paidAmount,
    storeCreditFromEdit: input.storeCreditFromEdit,
    storeCreditWithheldFromEdit: input.storeCreditWithheldFromEdit,
    storeCreditUsed: input.storeCreditUsed,
    shopeeRouteReturned: input.shopeeRouteReturned,
    isPaidStatus,
    previousTotal: input.previousTotal,
  });

  return {
    allowed: true,
    status: nextStatus,
    proofUrl,
    proofUrls,
    mustResubmitProofs: false,
  };
}

/**
 * Quem não é o admin principal não coloca no pedido um produto oculto da loja que o pedido ainda não tinha.
 * Assim um produto recém-cadastrado (que entra oculto) não vira item de pedido antes do admin ativar.
 */
export function limitedEditAddsHiddenProduct(input: {
  isPrimary: boolean;
  previousProductIds: ReadonlyArray<string>;
  incomingIds: ReadonlyArray<string>;
  catalog: ReadonlyMap<string, { isActive?: boolean | null }>;
}): boolean {
  if (input.isPrimary) return false;
  const before = new Set(input.previousProductIds.map((id) => String(id || "").trim()).filter(Boolean));
  return input.incomingIds.some((raw) => {
    const id = String(raw || "").trim();
    if (!id || before.has(id)) return false;
    const row = input.catalog.get(id);
    return Boolean(row) && row!.isActive !== true;
  });
}
