import crypto from "crypto";

/**
 * IP do cliente para o limite de taxa da loja.
 *
 * O browser chama `/api` no mesmo host. A rota da Vercel, com dest e o
 * segredo no mesmo item, encaminha para a App Platform. `req.ip` com
 * `trust proxy` 1 é o IP do ingress, não o do visitante.
 *
 * `do-connecting-ip` não entra. A DO só diz que adiciona o header e que
 * `x-forwarded-for` é o IP do ingress. Não documenta que o ingress troca
 * um valor enviado pelo cliente, nem que o container só recebe tráfego
 * por ali.
 * https://docs.digitalocean.com/support/where-can-i-find-the-client-ip-address-of-a-request-connecting-to-my-app/
 *
 * Com `x-storefront-proxy-secret` válido, o visitante é `x-real-ip`.
 * Se esse header vier em lista, ou se só houver `x-forwarded-for`, vale o
 * último IP, o salto que a Vercel acrescenta. O primeiro IP fica com quem
 * chamou e não entra na conta. `x-vercel-forwarded-for` não entra: a página
 * de rewrite para origem externa garante `x-real-ip` e `x-forwarded-for`.
 * https://vercel.com/docs/routing/rewrites
 * https://vercel.com/docs/headers/request-headers
 *
 * Sem o segredo, a chave é `direct-unverified`. Header forjado não abre
 * outro balde. Esse balde tem teto próprio, mais baixo, e não inclui
 * webhook, Z-API nem chamada de servidor.
 */

export const STOREFRONT_PROXY_SECRET_HEADER = "x-storefront-proxy-secret";
export const STOREFRONT_PROXY_SECRET_MIN = 32;
export const UNVERIFIED_CLIENT_KEY = "direct-unverified";
export const UNVERIFIED_RATE_MAX = 5;
export const UNVERIFIED_RATE_CAP = 1000;

export type ClientIpEnforceParse = {
  enabled: boolean;
  invalid: boolean;
};

export type UnverifiedMaxParse = {
  max: number;
  ignored: boolean;
  clamped: boolean;
};

/**
 * Só a palavra true liga, sem diferença de maiúsculas.
 * Vazio e false ficam desligados. 1, yes, on e qualquer outro texto são inválidos e também ficam desligados.
 */
export function parseClientIpEnforce(raw: string | undefined | null): ClientIpEnforceParse {
  const text = String(raw ?? "").trim().toLowerCase();
  if (!text || text === "false") return { enabled: false, invalid: false };
  if (text === "true") return { enabled: true, invalid: false };
  return { enabled: false, invalid: true };
}

/** Ligado só depois que o log mostrar source=vercel com hashes distintos. Padrão: desligado. */
export function clientIpEnforceEnabled(raw = process.env.CLIENT_IP_ENFORCE): boolean {
  return parseClientIpEnforce(raw).enabled;
}

/** Teto do balde sem prova. Só inteiro decimal puro. Acima de 1000 corta. Vazio volta ao padrão 5. */
export function parseUnverifiedRateMax(raw: string | undefined | null): UnverifiedMaxParse {
  const text = String(raw ?? "").trim();
  if (!text) return { max: UNVERIFIED_RATE_MAX, ignored: false, clamped: false };
  if (!/^\d+$/.test(text)) return { max: UNVERIFIED_RATE_MAX, ignored: true, clamped: false };
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { max: UNVERIFIED_RATE_MAX, ignored: true, clamped: false };
  }
  if (parsed > UNVERIFIED_RATE_CAP) {
    return { max: UNVERIFIED_RATE_CAP, ignored: false, clamped: true };
  }
  return { max: parsed, ignored: false, clamped: false };
}

export function unverifiedRateMax(raw = process.env.RL_UNVERIFIED_MAX): number {
  return parseUnverifiedRateMax(raw).max;
}

/** Uma vez na subida. Não leva o texto inválido, que pode ser longo. */
export function logClientIpBoot(env: Record<string, string | undefined> = process.env): void {
  const enforce = parseClientIpEnforce(env.CLIENT_IP_ENFORCE);
  const max = parseUnverifiedRateMax(env.RL_UNVERIFIED_MAX);
  if (enforce.invalid) {
    console.warn("[client-ip] CLIENT_IP_ENFORCE inválido; só true liga. Ficou off.");
  }
  if (max.ignored) {
    console.warn("[client-ip] RL_UNVERIFIED_MAX inválido; usando 5.");
  }
  if (max.clamped) {
    console.warn("[client-ip] RL_UNVERIFIED_MAX acima de 1000; cortado em 1000.");
  }
  console.info(`[client-ip] CLIENT_IP_ENFORCE=${enforce.enabled ? "on" : "off"}`);
  console.info(`[client-ip] RL_UNVERIFIED_MAX=${max.max}`);
}

/** O mesmo critério da main: o primeiro item de x-forwarded-for. */
export function mainClientIp(forwardedFor: string | undefined, reqIp?: string | null): string {
  const first = String(forwardedFor ?? "").split(",")[0]?.trim();
  return first || String(reqIp ?? "").trim() || "unknown";
}

const IPV4 = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export type ClientIpSource = "vercel" | "unverified";

export type ClientIpDecision = {
  ip: string;
  source: ClientIpSource;
};

export type ClientIpLookup = {
  get(name: string): string | undefined;
  secret?: string | null;
};

export type RateLimitRule = {
  windowMs: number;
  max: number;
};

function isIp(value: string): boolean {
  if (IPV4.test(value)) return true;
  if (value.length < 2 || value.length > 45 || value.includes("%") || !value.includes(":")) return false;
  if (!/^[0-9a-f:]+$/i.test(value)) return false;
  const groups = value.split(":");
  return groups.length >= 3 && groups.length <= 8;
}

function listedIps(value: string | undefined): string[] {
  const found: string[] = [];
  for (const part of String(value ?? "").split(",")) {
    const text = part.trim().replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "");
    if (isIp(text)) found.push(text);
  }
  return found;
}

/** Um IP só, ou o último de uma lista. Nunca o primeiro quando há mais de um. */
function lastHop(value: string | undefined): string | null {
  const ips = listedIps(value);
  if (ips.length === 0) return null;
  return ips[ips.length - 1];
}

function secretsMatch(presented: string, expected: string): boolean {
  if (expected.trim().length < STOREFRONT_PROXY_SECRET_MIN) return false;
  const left = crypto.createHash("sha256").update(presented).digest();
  const right = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(left, right);
}

/**
 * IP da reserva da página. Só o visitante provado pela Vercel.
 * `req.ip` com trust proxy 1 é o ingress e travaria a loja inteira no teto de 3.
 * Sem o segredo, não há IP: o pedido segue e não reserva.
 */
export function reservationClientIp(input: ClientIpLookup): string | null {
  const decision = resolveClientIp(input);
  if (decision.source !== "vercel") return null;
  return decision.ip;
}

export function resolveClientIp(input: ClientIpLookup): ClientIpDecision {
  const secret = String(input.secret ?? "");
  const presented = String(input.get(STOREFRONT_PROXY_SECRET_HEADER) ?? "");
  if (!secretsMatch(presented, secret)) {
    return { ip: UNVERIFIED_CLIENT_KEY, source: "unverified" };
  }
  const visitor = lastHop(input.get("x-real-ip")) ?? lastHop(input.get("x-forwarded-for"));
  if (!visitor) return { ip: UNVERIFIED_CLIENT_KEY, source: "unverified" };
  return { ip: visitor, source: "vercel" };
}

export type RateLimitClient = {
  limitIp: string;
  enforce: boolean;
  observed: ClientIpDecision;
};

/**
 * O log sempre usa `observed` (a regra nova).
 * Com CLIENT_IP_ENFORCE desligado, o balde usa o primeiro IP de x-forwarded-for e o teto da rota.
 * Ligado, o balde usa a regra nova, e o unverified fica em RL_UNVERIFIED_MAX.
 */
export function selectRateLimitClient(input: ClientIpLookup & {
  reqIp?: string | null;
  enforce: boolean;
}): RateLimitClient {
  const observed = resolveClientIp(input);
  if (!input.enforce) {
    return {
      limitIp: mainClientIp(input.get("x-forwarded-for"), input.reqIp),
      enforce: false,
      observed,
    };
  }
  return { limitIp: observed.ip, enforce: true, observed };
}

/** Teto do unverified. Não usa Math.min com o teto da rota. */
export function limitForSource(
  rule: RateLimitRule,
  source: ClientIpSource,
  unverifiedMax = unverifiedRateMax(),
): RateLimitRule {
  if (source !== "unverified") return rule;
  return { windowMs: rule.windowMs, max: unverifiedMax };
}

/** HMAC truncado. O log não leva o IP. Sem segredo de 32 caracteres, não há hash. */
export function clientIpLogFields(
  ip: string,
  source: ClientIpSource,
  secret: string | null | undefined,
): { source: ClientIpSource; ipHash: string | null } {
  const key = String(secret ?? "").trim();
  if (key.length < STOREFRONT_PROXY_SECRET_MIN) return { source, ipHash: null };
  const ipHash = crypto.createHmac("sha256", key).update(ip).digest("hex").slice(0, 12);
  return { source, ipHash };
}

/** Sample do log. No modo off inclui o hash da chave do limite de senha, sem o IP. */
export function clientIpSampleLog(input: {
  enforce: boolean;
  observedIp: string;
  observedSource: ClientIpSource;
  limitIp: string;
  secret: string | null | undefined;
}): { enforce: "on" | "off"; source: ClientIpSource; ipHash: string | null; passwordKey?: string | null } {
  const observed = clientIpLogFields(input.observedIp, input.observedSource, input.secret);
  const enforce = input.enforce ? "on" as const : "off" as const;
  if (input.enforce) return { enforce, ...observed };
  return {
    enforce,
    ...observed,
    passwordKey: clientIpLogFields(input.limitIp, input.observedSource, input.secret).ipHash,
  };
}

export function shouldSampleClientIp(count: number): boolean {
  return count === 1 || count % 50 === 0;
}
