import express, { type Express, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import router from "./routes";
import { exec } from "child_process";
import crypto from "crypto";
import { adminSessionTokenIsActive } from "./routes/admin-auth";
import { customerSessionTokenIsActive } from "./middlewares/customer-auth";
import { acceptedCheckoutTokenSecret, hmacSignaturesMatch } from "./lib/checkout-token-secret";
import { sensitivePostCredentialBypass } from "./lib/checkout-write-guard";
import { VERIFY_PASSWORD_PATH, passwordAttemptLimiter } from "./lib/site-password-attempts";
import { clientIpEnforceEnabled, clientIpLogFields, clientIpSampleLog, limitForSource, selectRateLimitClient, shouldSampleClientIp } from "./lib/client-ip";
import {
  MOTOBOY_COVERAGE_LOOKUP_PATH,
  MOTOBOY_LOOKUP_RATE_MESSAGE,
  motoboyCoverageLookupRateRule,
} from "./lib/motoboy-lookup-rate";
import { isServerToServerPath } from "./lib/server-to-server-paths";
import { ordersPostSkipsRateLimit } from "./lib/orders-write-limit";

const DEFAULT_ALLOWED_ORIGINS = [
  "https://ka-imports.com",
  "https://www.ka-imports.com",
  "https://yury-imports.com",
  "https://www.yury-imports.com",
  "https://motoboy.yury-imports.com",
  "https://yuri-imports-py.com",
  "https://www.yuri-imports-py.com",
  "https://imports-py.com",
  "https://www.imports-py.com",
  "https://compras-yu.com",
  "https://www.compras-yu.com",
  "https://barbearia-ka-imports.vercel.app",
];

const SECURITY_ORIGIN_ENFORCE = String(process.env.SECURITY_ORIGIN_ENFORCE || "false").toLowerCase() === "true";

function normalizeOrigin(origin: string): string {
  try {
    return new URL(origin).origin;
  } catch {
    return origin.trim();
  }
}

function getAllowedOrigins(): Set<string> {
  const fromEnv = String(process.env.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map(normalizeOrigin);
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...fromEnv]);
}

const allowedOrigins = getAllowedOrigins();

function isProjectVercelOrigin(origin: string): boolean {
  return /^https:\/\/barbearia-ka-imports(?:-[a-z0-9-]+)?\.vercel\.app$/i.test(origin);
}

function isOriginAllowed(origin?: string | null): boolean {
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  return allowedOrigins.has(normalized) || isProjectVercelOrigin(normalized);
}

function getRefererOrigin(referer?: string | null): string | null {
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

const sensitivePublicWritePaths = new Set([
  "/api/orders",
  "/api/checkout/pix",
  "/api/checkout/draft",
  "/api/checkout/catalog-grant",
  "/api/custom-charges",
  "/api/support/orders-by-cpf",
  "/api/support/tickets",
  VERIFY_PASSWORD_PATH,
]);

const sensitivePublicWritePathPatterns = [
  /^\/api\/raffles\/reservations\/[^/]+\/refresh-pix$/,
  /^\/api\/kyc\/[^/]+$/,
];

const sensitivePublicReadPaths = new Set([
  "/api/raffles/reservations/lookup",
  MOTOBOY_COVERAGE_LOOKUP_PATH,
]);

const sensitivePublicReadPathPatterns = [
  /^\/api\/kyc\/check-cpf\/[^/]+$/,
  /^\/api\/kyc\/[^/]+$/,
  /^\/api\/checkout\/draft\/[^/]+$/,
  /^\/api\/products\/[^/]+\/page-stock$/,
];

const CHECKOUT_TOKEN_TTL_MS = Number(process.env.CHECKOUT_TOKEN_TTL_MS || 5 * 60 * 1000);

function currentCheckoutTokenSecret(): string | null {
  return acceptedCheckoutTokenSecret(process.env.CHECKOUT_TOKEN_SECRET);
}

type CheckoutTokenPayload = {
  ts: number;
  nonce: string;
  uaHash: string;
};

function toBase64Url(value: Buffer | string): string {
  return Buffer.from(value)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function fromBase64Url(value: string): Buffer {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, "base64");
}

function hashUserAgent(ua: string): string {
  return crypto.createHash("sha256").update(ua || "unknown").digest("hex");
}

function signCheckoutPayload(payloadB64: string): string | null {
  const secret = currentCheckoutTokenSecret();
  if (!secret) return null;
  return toBase64Url(
    crypto.createHmac("sha256", secret).update(payloadB64).digest(),
  );
}

function createCheckoutToken(userAgent: string): string | null {
  const payload: CheckoutTokenPayload = {
    ts: Date.now(),
    nonce: crypto.randomBytes(8).toString("hex"),
    uaHash: hashUserAgent(userAgent),
  };
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const signature = signCheckoutPayload(payloadB64);
  if (!signature) return null;
  return `${payloadB64}.${signature}`;
}

function verifyCheckoutToken(token: string, userAgent: string): boolean {
  if (!currentCheckoutTokenSecret()) return false;
  const [payloadB64, signature] = token.split(".");
  if (!payloadB64 || !signature) return false;

  const expectedSignature = signCheckoutPayload(payloadB64);
  if (!expectedSignature || !hmacSignaturesMatch(signature, expectedSignature)) return false;

  let payload: CheckoutTokenPayload;
  try {
    payload = JSON.parse(fromBase64Url(payloadB64).toString("utf8")) as CheckoutTokenPayload;
  } catch {
    return false;
  }

  if (!payload?.ts || !payload?.uaHash) return false;
  const age = Date.now() - Number(payload.ts);
  if (age < 0 || age > CHECKOUT_TOKEN_TTL_MS) return false;
  if (payload.uaHash !== hashUserAgent(userAgent)) return false;
  return true;
}

type RateLimitRule = {
  windowMs: number;
  max: number;
};

type RateBucket = {
  count: number;
  resetAt: number;
};

const publicWriteRateRules: Record<string, RateLimitRule> = {
  "/api/orders": {
    windowMs: Number(process.env.RL_PUBLIC_ORDERS_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_ORDERS_MAX || 40),
  },
  "/api/checkout/pix": {
    windowMs: Number(process.env.RL_PUBLIC_CHECKOUT_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_CHECKOUT_MAX || 40),
  },
  "/api/checkout/draft": {
    windowMs: Number(process.env.RL_PUBLIC_CHECKOUT_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_CHECKOUT_MAX || 40),
  },
  "/api/checkout/catalog-grant": {
    windowMs: Number(process.env.RL_PUBLIC_CATALOG_GRANT_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_CATALOG_GRANT_MAX || 120),
  },
  "/api/custom-charges": {
    windowMs: Number(process.env.RL_PUBLIC_CUSTOM_CHARGES_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_CUSTOM_CHARGES_MAX || 25),
  },
  "/api/support/orders-by-cpf": {
    windowMs: Number(process.env.RL_PUBLIC_SUPPORT_LOOKUP_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_SUPPORT_LOOKUP_MAX || 40),
  },
  "/api/support/tickets": {
    windowMs: Number(process.env.RL_PUBLIC_SUPPORT_TICKETS_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_SUPPORT_TICKETS_MAX || 20),
  },
  [VERIFY_PASSWORD_PATH]: {
    windowMs: 10 * 60 * 1000,
    max: 10,
  },
  "/api/raffles/reservations/:id/refresh-pix": {
    windowMs: Number(process.env.RL_PUBLIC_RAFFLE_REFRESH_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_RAFFLE_REFRESH_MAX || 12),
  },
  "/api/kyc/:orderId": {
    windowMs: Number(process.env.RL_PUBLIC_KYC_SUBMIT_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_KYC_SUBMIT_MAX || 12),
  },
};

const publicReadRateRules: Record<string, RateLimitRule> = {
  "/api/checkout/draft/:id": {
    windowMs: Number(process.env.RL_PUBLIC_CHECKOUT_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_CHECKOUT_MAX || 40),
  },
  "/api/raffles/reservations/lookup": {
    windowMs: Number(process.env.RL_PUBLIC_RAFFLE_LOOKUP_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_RAFFLE_LOOKUP_MAX || 25),
  },
  "/api/kyc/check-cpf/:cpf": {
    windowMs: Number(process.env.RL_PUBLIC_KYC_CHECK_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_KYC_CHECK_MAX || 40),
  },
  "/api/kyc/:orderId": {
    windowMs: Number(process.env.RL_PUBLIC_KYC_LOOKUP_WINDOW_MS || 10 * 60 * 1000),
    max: Number(process.env.RL_PUBLIC_KYC_LOOKUP_MAX || 25),
  },
  [MOTOBOY_COVERAGE_LOOKUP_PATH]: motoboyCoverageLookupRateRule(),
  "/api/products/:id/page-stock": {
    windowMs: 60 * 1000,
    max: Number(process.env.RL_PAGE_STOCK_MAX || 30),
  },
};

const rateBuckets = new Map<string, RateBucket>();
const readRateBuckets = new Map<string, RateBucket>();

function isSensitivePublicWritePath(path: string): boolean {
  if (sensitivePublicWritePaths.has(path)) return true;
  return sensitivePublicWritePathPatterns.some((pattern) => pattern.test(path));
}

function isSensitivePublicReadPath(path: string): boolean {
  if (sensitivePublicReadPaths.has(path)) return true;
  return sensitivePublicReadPathPatterns.some((pattern) => pattern.test(path));
}

function resolvePublicWriteRule(path: string): RateLimitRule | undefined {
  const direct = publicWriteRateRules[path];
  if (direct) return direct;
  if (/^\/api\/raffles\/reservations\/[^/]+\/refresh-pix$/.test(path)) {
    return publicWriteRateRules["/api/raffles/reservations/:id/refresh-pix"];
  }
  if (/^\/api\/kyc\/[^/]+$/.test(path)) {
    return publicWriteRateRules["/api/kyc/:orderId"];
  }
  return undefined;
}

function resolvePublicReadRule(path: string): RateLimitRule | undefined {
  const direct = publicReadRateRules[path];
  if (direct) return direct;
  if (/^\/api\/kyc\/check-cpf\/[^/]+$/.test(path)) {
    return publicReadRateRules["/api/kyc/check-cpf/:cpf"];
  }
  if (/^\/api\/kyc\/[^/]+$/.test(path)) {
    return publicReadRateRules["/api/kyc/:orderId"];
  }
  if (/^\/api\/checkout\/draft\/[^/]+$/.test(path)) {
    return publicReadRateRules["/api/checkout/draft/:id"];
  }
  if (/^\/api\/products\/[^/]+\/page-stock$/.test(path)) {
    return publicReadRateRules["/api/products/:id/page-stock"];
  }
  return undefined;
}

function verifyCheckoutTokenOrReject(req: express.Request, res: express.Response): boolean {
  if (!currentCheckoutTokenSecret()) {
    res.status(503).json({
      error: "SECURITY_MISCONFIGURED",
      message: "Configuração de segurança incompleta.",
    });
    return false;
  }

  const checkoutToken = req.get("x-checkout-token") || "";
  if (!checkoutToken || !verifyCheckoutToken(checkoutToken, req.get("user-agent") || "")) {
    const who = rateClient(req);
    console.warn("[SECURITY] Missing/invalid checkout token", {
      ...clientIpLogFields(who.observed.ip, who.observed.source, process.env.STOREFRONT_PROXY_SECRET),
      origin: req.get("origin"),
    });
    res.status(403).json({
      error: "INVALID_CHECKOUT_TOKEN",
      message: "Sessão de checkout inválida. Recarregue a página e tente novamente.",
    });
    return false;
  }
  return true;
}

function rateClient(req: express.Request) {
  return selectRateLimitClient({
    get: (name) => req.get(name),
    reqIp: req.ip,
    secret: process.env.STOREFRONT_PROXY_SECRET,
    enforce: clientIpEnforceEnabled(),
  });
}

let clientIpSamples = 0;

function noteClientIp(req: express.Request): void {
  if (!req.path.startsWith("/api") || isServerToServerPath(req.path)) return;
  clientIpSamples += 1;
  if (!shouldSampleClientIp(clientIpSamples)) return;
  const decision = rateClient(req);
  console.info("[client-ip]", clientIpSampleLog({
    enforce: decision.enforce,
    observedIp: decision.observed.ip,
    observedSource: decision.observed.source,
    limitIp: decision.limitIp,
    secret: process.env.STOREFRONT_PROXY_SECRET,
  }));
}

function cleanupExpiredRateBuckets(now: number): void {
  for (const [key, bucket] of rateBuckets.entries()) {
    if (bucket.resetAt <= now) {
      rateBuckets.delete(key);
    }
  }
}

const app: Express = express();
// Um salto. req.ip fica o que a DO põe em x-forwarded-for: o IP do ingress, não o visitante.
// O limite não usa req.ip. A chave está em lib/client-ip.ts.
app.set("trust proxy", 1);
app.disable("x-powered-by");

if (!process.env.CORS_ALLOWED_ORIGINS) {
  console.info("[SECURITY] CORS_ALLOWED_ORIGINS não definido. Usando fallback interno.");
}
if (!currentCheckoutTokenSecret()) {
  console.error("[SECURITY] CHECKOUT_TOKEN_SECRET ausente ou com menos de 32 caracteres. Writes que exigem checkout token respondem 503 até existir um segredo aleatório.");
}

// Selective logging middleware - only log sensitive paths and errors
const VERBOSE_LOG_PATHS = new Set([
  "/api/orders",
  "/api/admin",
  "/api/checkout/pix",
  "/api/kyc",
  "/api/raffles/reservations",
  "/api/custom-charges",
]);

const NOISY_LOG_PATH_PREFIXES = [
  "/api/admin/tracking/live",
];

const LOG_REQUEST_HEADERS = String(process.env.LOG_REQUEST_HEADERS || "false").toLowerCase() === "true";

function isNoisyLogPath(path: string): boolean {
  return NOISY_LOG_PATH_PREFIXES.some((prefix) => path.startsWith(prefix));
}

app.use((req, res, next) => {
  // Only log if it's a sensitive path or development mode, excluding known poll endpoints.
  const isVerbosePath = Array.from(VERBOSE_LOG_PATHS).some((path) => req.path.startsWith(path));
  const shouldLog = (process.env.NODE_ENV === "development" || isVerbosePath) && !isNoisyLogPath(req.path);

  if (shouldLog) {
    const startedAt = Date.now();
    res.on("finish", () => {
      if (LOG_REQUEST_HEADERS) {
        const safeHeaders = {
          ...req.headers,
          authorization: req.headers.authorization ? "[REDACTED]" : undefined,
          cookie: req.headers.cookie ? "[REDACTED]" : undefined,
        };
        console.log(`[REQ] ${req.method} ${req.originalUrl} -> ${res.statusCode} ${Date.now() - startedAt}ms | headers:`, safeHeaders);
      } else {
        console.log(`[REQ] ${req.method} ${req.originalUrl} -> ${res.statusCode} ${Date.now() - startedAt}ms`);
      }
    });
  }
  next();
});

const corsMethods = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const corsAllowedHeaders = ["Content-Type", "Authorization", "x-checkout-token", "x-catalog-grant"];

app.use(cors((req, callback) => {
  // A Z-API chama este webhook de servidor e manda Origin. A senha da rota valida a chamada.
  if (req.path === "/api/whatsapp/support/inbound" || req.path === "/api/whatsapp/groups/inbound") {
    callback(null, {
      origin: true,
      credentials: true,
      methods: corsMethods,
      allowedHeaders: corsAllowedHeaders,
    });
    return;
  }
  callback(null, {
    origin: (origin, originCallback) => {
      if (isOriginAllowed(origin)) {
        originCallback(null, true);
        return;
      }
      originCallback(new Error("CORS_ORIGIN_DENIED"));
    },
    credentials: true,
    methods: corsMethods,
    allowedHeaders: corsAllowedHeaders,
  });
}));

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=(), payment=()");
  next();
});

app.use((req, _res, next) => {
  noteClientIp(req);
  next();
});

app.use(cookieParser());
app.use(express.json({
  limit: "15mb",
  verify: (req, _res, buf) => {
    if (String(req.url || "").includes("/webhook/superfrete")) {
      (req as { rawBody?: Buffer }).rawBody = buf;
    }
  },
}));
app.use(express.urlencoded({ extended: true, limit: "15mb" }));

app.get("/api/security/checkout-token", (req, res) => {
  if (!currentCheckoutTokenSecret()) {
    res.status(503).json({ error: "SECURITY_MISCONFIGURED", message: "Configuração de segurança incompleta." });
    return;
  }

  const origin = req.get("origin");
  if (origin && !isOriginAllowed(origin)) {
    res.status(403).json({ error: "FORBIDDEN_ORIGIN", message: "Origem não autorizada." });
    return;
  }

  const token = createCheckoutToken(req.get("user-agent") || "");
  if (!token) {
    res.status(503).json({ error: "SECURITY_MISCONFIGURED", message: "Configuração de segurança incompleta." });
    return;
  }
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");
  res.json({ token, expiresInMs: CHECKOUT_TOKEN_TTL_MS });
});

// Emergency anti-clone gate: reject non-official browser origins on public write routes.
app.use((req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
    next();
    return;
  }

  if (!isSensitivePublicWritePath(req.path)) {
    next();
    return;
  }

  const origin = req.get("origin");
  const referer = req.get("referer");
  const refererOrigin = getRefererOrigin(referer);

  const hasSuspiciousOrigin = Boolean(origin && !isOriginAllowed(origin));
  const hasSuspiciousReferer = Boolean(refererOrigin && !isOriginAllowed(refererOrigin));

  if (hasSuspiciousOrigin || hasSuspiciousReferer) {
    const who = rateClient(req);
    const logPayload = {
      path: req.path,
      origin,
      referer,
      refererOrigin,
      ...clientIpLogFields(who.observed.ip, who.observed.source, process.env.STOREFRONT_PROXY_SECRET),
    };

    if (SECURITY_ORIGIN_ENFORCE) {
      console.warn("[SECURITY] Blocked public write by suspicious origin/referer", logPayload);
      res.status(403).json({ error: "FORBIDDEN_ORIGIN", message: "Origem não autorizada." });
      return;
    }

    console.warn("[SECURITY] Suspicious origin/referer detected (monitor mode)", logPayload);
  }

  next();
});

// Emergency anti-abuse limiter for public write endpoints.
app.use(async (req, res, next) => {
  try {
  if (isServerToServerPath(req.path)) {
    next();
    return;
  }
  if (!isSensitivePublicWritePath(req.path) || req.method !== "POST") {
    next();
    return;
  }

  // Só sessão conferida dispensa o token e o limite. Header inválido segue na proteção.
  const authenticated = await sensitivePostCredentialBypass({
    authorizationHeader: req.get("authorization"),
    customerTokenValid: customerSessionTokenIsActive,
    adminTokenValid: adminSessionTokenIsActive,
  });
  if (authenticated) {
    next();
    return;
  }

  if (req.path === VERIFY_PASSWORD_PATH) {
    const who = rateClient(req);
    const decision = passwordAttemptLimiter(who.limitIp, who.enforce).take(who.limitIp, Date.now());
    if (!decision.ok) {
      res.setHeader("Retry-After", String(decision.retryAfterSec));
      res.status(429).json({
        error: "RATE_LIMITED",
        message: "Muitas tentativas. Tente novamente em instantes.",
        retryAfterSec: decision.retryAfterSec,
      });
      return;
    }
    next();
    return;
  }

  // Loja com Origin/Referer permitido segue sem token e sem limite (bundle antigo).
  // Sem os dois headers, cai no limite abaixo e não exige token — webhook não chega aqui.
  if (req.path === "/api/orders") {
    const origin = req.get("origin");
    const refererOrigin = getRefererOrigin(req.get("referer"));
    if (ordersPostSkipsRateLimit({
      origin,
      refererOrigin,
      isAllowed: (value) => isOriginAllowed(value),
    })) {
      next();
      return;
    }
    if (!String(origin || "").trim() && !refererOrigin) {
      const baseRule = resolvePublicWriteRule(req.path);
      const who = rateClient(req);
      const rule = baseRule && who.enforce ? limitForSource(baseRule, who.observed.source) : baseRule;
      if (rule && rule.max > 0 && rule.windowMs > 0) {
        const now = Date.now();
        cleanupExpiredRateBuckets(now);
        const bucketKey = `${req.path}|${who.limitIp}`;
        const current = rateBuckets.get(bucketKey);
        if (!current || current.resetAt <= now) {
          rateBuckets.set(bucketKey, { count: 1, resetAt: now + rule.windowMs });
        } else if (current.count >= rule.max) {
          const retryAfterSec = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
          res.setHeader("Retry-After", String(retryAfterSec));
          res.status(429).json({
            error: "RATE_LIMITED",
            message: "Muitas tentativas. Tente novamente em instantes.",
            retryAfterSec,
          });
          return;
        } else {
          current.count += 1;
        }
      }
      next();
      return;
    }
  }

  if (!verifyCheckoutTokenOrReject(req, res)) return;

  const baseRule = resolvePublicWriteRule(req.path);
  const who = rateClient(req);
  const rule = baseRule && who.enforce ? limitForSource(baseRule, who.observed.source) : baseRule;
  if (!rule || rule.max <= 0 || rule.windowMs <= 0) {
    next();
    return;
  }

  const now = Date.now();
  cleanupExpiredRateBuckets(now);

  const bucketKey = `${req.path}|${who.limitIp}`;
  const current = rateBuckets.get(bucketKey);

  if (!current || current.resetAt <= now) {
    rateBuckets.set(bucketKey, { count: 1, resetAt: now + rule.windowMs });
    next();
    return;
  }

  if (current.count >= rule.max) {
    const retryAfterSec = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
    res.setHeader("Retry-After", String(retryAfterSec));
    console.warn("[SECURITY] Rate limit exceeded", {
      ...clientIpLogFields(who.observed.ip, who.observed.source, process.env.STOREFRONT_PROXY_SECRET),
      count: current.count,
      max: rule.max,
      retryAfterSec,
    });
    res.status(429).json({
      error: "RATE_LIMITED",
      message: "Muitas tentativas. Tente novamente em instantes.",
      retryAfterSec,
    });
    return;
  }

  current.count += 1;
  next();
  } catch (err) {
    next(err);
  }
});

// Protection for sensitive public read endpoints that expose customer-linked records.
app.use((req, res, next) => {
  if (isServerToServerPath(req.path)) {
    next();
    return;
  }
  if (req.method !== "GET" || !isSensitivePublicReadPath(req.path)) {
    next();
    return;
  }

  const motoboyLookup = req.path === MOTOBOY_COVERAGE_LOOKUP_PATH;
  const pageStockRead = /^\/api\/products\/[^/]+\/page-stock$/.test(req.path);
  if (!motoboyLookup && !pageStockRead && !verifyCheckoutTokenOrReject(req, res)) return;

  const baseRule = resolvePublicReadRule(req.path);
  const who = rateClient(req);
  const rule = baseRule && who.enforce ? limitForSource(baseRule, who.observed.source) : baseRule;
  if (!rule || rule.max <= 0 || rule.windowMs <= 0) {
    next();
    return;
  }

  const now = Date.now();
  cleanupExpiredRateBuckets(now);
  for (const [key, bucket] of readRateBuckets.entries()) {
    if (bucket.resetAt <= now) readRateBuckets.delete(key);
  }

  const bucketKey = `${req.path}|${who.limitIp}`;
  const current = readRateBuckets.get(bucketKey);

  if (!current || current.resetAt <= now) {
    readRateBuckets.set(bucketKey, { count: 1, resetAt: now + rule.windowMs });
    next();
    return;
  }

  if (current.count >= rule.max) {
    const retryAfterSec = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
    res.setHeader("Retry-After", String(retryAfterSec));
    res.status(429).json({
      error: "RATE_LIMITED",
      message: motoboyLookup
        ? MOTOBOY_LOOKUP_RATE_MESSAGE
        : "Muitas tentativas. Tente novamente em instantes.",
      retryAfterSec,
    });
    return;
  }

  current.count += 1;
  next();
});

app.get("/", (_req, res) => {
  res.status(200).send("OK");
});

app.get("/force-migrate", (req, res) => {
  if (process.env.ENABLE_FORCE_MIGRATE !== "true") {
    res.status(404).json({ error: "NOT_FOUND" });
    return;
  }

  const maintenanceKey = process.env.FORCE_MIGRATE_KEY;
  const providedKey = req.get("x-maintenance-key");
  if (!maintenanceKey || providedKey !== maintenanceKey) {
    res.status(403).json({ error: "FORBIDDEN", message: "Acesso negado." });
    return;
  }

  exec(
    "cd ../../lib/db && npx --yes drizzle-kit push --force --config ./drizzle.config.ts",
    { cwd: process.cwd() },
    (error, stdout, stderr) => {
      res.json({ error: error?.message, stdout, stderr, cwd: process.cwd(), date: new Date().toISOString() });
    }
  );
});

app.get("/health", (req, res) => {
  res.send("OK");
});


app.use("/api", router);

// Middleware global de tratamento de erros
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const typedError = err as { status?: number; message?: string; stack?: string };
  console.error("[GLOBAL ERROR]", err);
  res.status(typedError.status || 500).json({
    error: true,
    message: typedError.message || "Internal Server Error",
    stack: process.env.NODE_ENV === "development" ? typedError.stack : undefined,
  });
});

export default app;
