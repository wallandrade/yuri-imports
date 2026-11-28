import crypto from "crypto";
import type { CookieOptions, Request, Response } from "express";

export const SITE_ACCESS_COOKIE = "yury_site_unlock";
export const PAYMENT_ACCESS_COOKIE = "yury_payment_unlock";
export const SITE_ACCESS_TTL_MS = 12 * 60 * 60 * 1000;
export const SITE_ACCESS_COOKIE_SECRET_MIN = 32;

export type SiteAccessKind = "site" | "payment";

type TokenPayload = {
  kind: SiteAccessKind;
  exp: number;
  fp: string;
};

/** Segredo próprio do cookie. Não reutiliza CHECKOUT_TOKEN_SECRET, para o checkout seguir se este env faltar. */
export function siteAccessSecretFromEnv(env: Record<string, string | undefined> = process.env): string | null {
  const value = String(env.SITE_ACCESS_COOKIE_SECRET ?? "").trim();
  if (value.length < SITE_ACCESS_COOKIE_SECRET_MIN) return null;
  return value;
}

export function passwordFingerprint(storedHash: string): string {
  return crypto.createHash("sha256").update(String(storedHash || "")).digest("hex").slice(0, 16);
}

function toBase64Url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string): Buffer {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, "base64");
}

export function signSiteAccessToken(input: {
  kind: SiteAccessKind;
  now: number;
  ttlMs?: number;
  secret: string;
  fingerprint: string;
}): string {
  const payload: TokenPayload = {
    kind: input.kind,
    exp: input.now + (input.ttlMs ?? SITE_ACCESS_TTL_MS),
    fp: String(input.fingerprint || ""),
  };
  const body = toBase64Url(JSON.stringify(payload));
  const signature = toBase64Url(crypto.createHmac("sha256", input.secret).update(body).digest());
  return `${body}.${signature}`;
}

export function readSiteAccessToken(
  token: string | undefined | null,
  secret: string,
  now: number,
): { ok: true; kind: SiteAccessKind; exp: number; fp: string } | { ok: false; reason: "invalid" | "expired" } {
  const raw = String(token || "");
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return { ok: false, reason: "invalid" };
  const body = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  const expected = toBase64Url(crypto.createHmac("sha256", secret).update(body).digest());
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length === 0 || left.length !== right.length || !crypto.timingSafeEqual(left, right)) {
    return { ok: false, reason: "invalid" };
  }
  let payload: TokenPayload;
  try {
    payload = JSON.parse(fromBase64Url(body).toString("utf8")) as TokenPayload;
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (payload.kind !== "site" && payload.kind !== "payment") return { ok: false, reason: "invalid" };
  if (!Number.isFinite(payload.exp)) return { ok: false, reason: "invalid" };
  if (payload.exp <= now) return { ok: false, reason: "expired" };
  if (!payload.fp) return { ok: false, reason: "invalid" };
  return { ok: true, kind: payload.kind, exp: payload.exp, fp: payload.fp };
}

export function siteAccessFingerprintMatches(
  parsed: { ok: true; kind: SiteAccessKind; fp: string } | { ok: false; reason: string },
  kind: SiteAccessKind,
  fingerprint: string,
): boolean {
  return parsed.ok && parsed.kind === kind && parsed.fp === fingerprint && fingerprint.length > 0;
}

export function siteAccessCookieOptions(): CookieOptions {
  const sameSite = process.env.NODE_ENV === "production" ? "none" : "lax";
  return {
    httpOnly: true,
    secure: sameSite === "none" || process.env.NODE_ENV === "production",
    sameSite,
    path: "/api",
    maxAge: SITE_ACCESS_TTL_MS,
  };
}

export function readRequestSiteAccess(
  req: Request,
  kind: SiteAccessKind,
  fingerprint: string,
  now = Date.now(),
): boolean {
  const secret = siteAccessSecretFromEnv();
  if (!secret) return false;
  const name = kind === "site" ? SITE_ACCESS_COOKIE : PAYMENT_ACCESS_COOKIE;
  const token = String(req.cookies?.[name] || "");
  return siteAccessFingerprintMatches(readSiteAccessToken(token, secret, now), kind, fingerprint);
}

export function setSiteAccessCookie(res: Response, kind: SiteAccessKind, fingerprint: string, now = Date.now()): boolean {
  const secret = siteAccessSecretFromEnv();
  if (!secret || !fingerprint) return false;
  const token = signSiteAccessToken({ kind, now, secret, fingerprint });
  const name = kind === "site" ? SITE_ACCESS_COOKIE : PAYMENT_ACCESS_COOKIE;
  res.cookie(name, token, siteAccessCookieOptions());
  return true;
}

export function clearSiteAccessCookie(res: Response, kind: SiteAccessKind): void {
  const name = kind === "site" ? SITE_ACCESS_COOKIE : PAYMENT_ACCESS_COOKIE;
  res.clearCookie(name, siteAccessCookieOptions());
}
