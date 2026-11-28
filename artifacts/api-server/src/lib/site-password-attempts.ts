import { UNVERIFIED_CLIENT_KEY } from "./client-ip";

export const VERIFY_PASSWORD_PATH = "/api/verify-password";

type Bucket = {
  requests: number;
  windowEnd: number;
  failures: number;
  blockedUntil: number;
};

export type PasswordAttemptLimiter = {
  take: (ip: string, now: number) => { ok: true } | { ok: false; retryAfterSec: number };
  fail: (ip: string, now: number) => { blocked: boolean; retryAfterSec: number };
  succeed: (ip: string) => void;
  reset: () => void;
};

export function createPasswordAttemptLimiter(options?: {
  windowMs?: number;
  maxRequests?: number;
  maxFailures?: number;
  blockMs?: number;
}): PasswordAttemptLimiter {
  const windowMs = options?.windowMs ?? 10 * 60 * 1000;
  const maxRequests = options?.maxRequests ?? 10;
  const maxFailures = options?.maxFailures ?? 8;
  const blockMs = options?.blockMs ?? 15 * 60 * 1000;
  const buckets = new Map<string, Bucket>();

  const retry = (until: number, now: number) => Math.max(1, Math.ceil((until - now) / 1000));

  return {
    take(ip: string, now: number) {
      const key = String(ip || "unknown");
      const current = buckets.get(key);
      if (current && current.blockedUntil > now) {
        return { ok: false, retryAfterSec: retry(current.blockedUntil, now) };
      }
      if (!current || current.windowEnd <= now) {
        buckets.set(key, {
          requests: 1,
          windowEnd: now + windowMs,
          failures: current && current.blockedUntil <= now ? 0 : (current?.failures ?? 0),
          blockedUntil: 0,
        });
        return { ok: true };
      }
      if (current.requests >= maxRequests) {
        return { ok: false, retryAfterSec: retry(current.windowEnd, now) };
      }
      current.requests += 1;
      return { ok: true };
    },
    fail(ip: string, now: number) {
      const key = String(ip || "unknown");
      const current = buckets.get(key) ?? {
        requests: 0,
        windowEnd: now + windowMs,
        failures: 0,
        blockedUntil: 0,
      };
      current.failures += 1;
      if (current.failures >= maxFailures) {
        current.blockedUntil = now + blockMs;
        current.failures = 0;
        buckets.set(key, current);
        return { blocked: true, retryAfterSec: retry(current.blockedUntil, now) };
      }
      buckets.set(key, current);
      return { blocked: false, retryAfterSec: 0 };
    },
    succeed(ip: string) {
      buckets.delete(String(ip || "unknown"));
    },
    reset() {
      buckets.clear();
    },
  };
}

export const verifyPasswordLimiter = createPasswordAttemptLimiter();

/** Quem não passou pela Vercel divide um balde menor, separado do visitante. */
export const unverifiedPasswordLimiter = createPasswordAttemptLimiter({
  maxRequests: 5,
  maxFailures: 3,
  blockMs: 15 * 60 * 1000,
});

export function passwordLimiterFor(ip: string): PasswordAttemptLimiter {
  return ip === UNVERIFIED_CLIENT_KEY ? unverifiedPasswordLimiter : verifyPasswordLimiter;
}

/** No modo observação o limite de senha usa o IP da main, com o teto de hoje. */
export function passwordAttemptLimiter(limitIp: string, enforce: boolean): PasswordAttemptLimiter {
  if (!enforce) return verifyPasswordLimiter;
  return passwordLimiterFor(limitIp);
}
