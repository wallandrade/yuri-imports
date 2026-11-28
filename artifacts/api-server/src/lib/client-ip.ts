import crypto from "crypto";

/**
 * IP do cliente para o limite de taxa.
 *
 * Cadeia da loja: o browser chama `/api` no mesmo host. A Vercel reescreve para
 * `yuri-imports-9483v.ondigitalocean.app`. O DNS desse host cai na Cloudflare
 * que a App Platform coloca na frente, e só então no ingress da DigitalOcean.
 * `req.ip` com `trust proxy` 1 lê `x-forwarded-for`, e a DO documenta esse
 * header como o IP do ingress, não o do visitante. Por isso o limite juntava
 * todo mundo.
 *
 * `do-connecting-ip` não entra na conta. A página de suporte da DO só diz que
 * a plataforma adiciona o header com o IP do cliente e que `x-forwarded-for`
 * é o IP do ingress. Não diz que o ingress troca o valor quando o cliente
 * manda o header, nem que o container só recebe tráfego pelo ingress.
 * https://docs.digitalocean.com/support/where-can-i-find-the-client-ip-address-of-a-request-connecting-to-my-app/
 * Sem essa garantia, confiar no header deixa o cliente escolher o balde.
 *
 * O visitante só vale quando a requisição passou pela nossa Vercel. O
 * `vercel.json` apaga e regrava `x-storefront-proxy-secret` na borda. A
 * comparação é em tempo constante e o segredo precisa ter 32 caracteres.
 * Aí o IP sai de `x-vercel-forwarded-for` (a Vercel sobrescreve; não é o
 * `x-forwarded-for` que a DO troca). Sem o segredo, ou com header forjado,
 * todo mundo cai na mesma chave `direct-unverified`. Não dá para abrir um
 * balde novo inventando `x-forwarded-for`, `x-real-ip` ou `do-connecting-ip`.
 *
 * Fontes da Vercel: https://vercel.com/docs/headers/request-headers
 * e https://vercel.com/docs/project-configuration#transform-object-definition
 */

export const STOREFRONT_PROXY_SECRET_HEADER = "x-storefront-proxy-secret";
export const STOREFRONT_PROXY_SECRET_MIN = 32;
export const UNVERIFIED_CLIENT_KEY = "direct-unverified";

const IPV4 = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export type ClientIpSource = "vercel" | "unverified";

export type ClientIpDecision = {
  ip: string;
  source: ClientIpSource;
  reqIp: string;
  doConnectingIp: string;
};

export type ClientIpLookup = {
  get(name: string): string | undefined;
  reqIp?: string | null;
  secret?: string | null;
};

function logToken(value: string | null | undefined): string {
  const clean = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!clean) return "absent";
  return clean.slice(0, 64);
}

function isIp(value: string): boolean {
  if (IPV4.test(value)) return true;
  if (value.length < 2 || value.length > 45 || value.includes("%") || !value.includes(":")) return false;
  if (!/^[0-9a-f:]+$/i.test(value)) return false;
  const groups = value.split(":");
  return groups.length >= 3 && groups.length <= 8;
}

function firstIp(value: string | undefined): string | null {
  for (const part of String(value ?? "").split(",")) {
    const text = part.trim().replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "");
    if (isIp(text)) return text;
  }
  return null;
}

function secretsMatch(presented: string, expected: string): boolean {
  if (expected.trim().length < STOREFRONT_PROXY_SECRET_MIN) return false;
  const left = crypto.createHash("sha256").update(presented).digest();
  const right = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(left, right);
}

export function resolveClientIp(input: ClientIpLookup): ClientIpDecision {
  const reqIp = logToken(input.reqIp);
  const doConnectingIp = logToken(input.get("do-connecting-ip"));
  const secret = String(input.secret ?? "");
  const presented = String(input.get(STOREFRONT_PROXY_SECRET_HEADER) ?? "");
  const visitor = secretsMatch(presented, secret)
    ? firstIp(input.get("x-vercel-forwarded-for"))
    : null;
  if (visitor) {
    return { ip: visitor, source: "vercel", reqIp, doConnectingIp };
  }
  return { ip: UNVERIFIED_CLIENT_KEY, source: "unverified", reqIp, doConnectingIp };
}

export function shouldSampleClientIp(count: number): boolean {
  return count === 1 || count % 50 === 0;
}
