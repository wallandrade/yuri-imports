import crypto from "crypto";

export const SITE_PASSWORD_MIN_LENGTH = 10;

let plaintextRejected = false;

export function plaintextPasswordsRejected(): boolean {
  return plaintextRejected;
}

export function markPlaintextPasswordsRejected(): void {
  plaintextRejected = true;
}

export function clearPlaintextPasswordsRejected(): void {
  plaintextRejected = false;
}

/** Só recusa texto puro se esta passagem converteu e gravou. Falha de gravação volta a aceitar. */
export function plaintextRejectionDecision(
  sawPlaintext: boolean,
  writeSucceeded: boolean,
): "reject" | "allow" | "unchanged" {
  if (!sawPlaintext) return "unchanged";
  return writeSucceeded ? "reject" : "allow";
}

/**
 * Se a gravação do hash falhar, o cookie usa o valor que já conferiu.
 * Não transforma essa falha em erro 500.
 */
export function legacyUnlockValue(input: {
  stored: string;
  nextHash: string;
  wrote: boolean;
  writeThrew: boolean;
  fresh?: string | null;
  freshOk?: boolean;
}): { value: string; warn: boolean; reject: boolean } {
  if (input.writeThrew) return { value: input.stored, warn: true, reject: false };
  if (input.wrote) return { value: input.nextHash, warn: false, reject: false };
  if (input.fresh && input.freshOk) return { value: input.fresh, warn: true, reject: false };
  if (input.fresh && input.freshOk === false) return { value: input.stored, warn: true, reject: true };
  return { value: input.stored, warn: true, reject: false };
}

export function resetPlaintextPasswordsRejectedForTests(): void {
  clearPlaintextPasswordsRejected();
}
const SCRYPT_PREFIX = "scrypt";
const SCRYPT_KEYLEN = 32;

export function sitePasswordIsHashed(stored: string | undefined | null): boolean {
  return String(stored || "").startsWith(`${SCRYPT_PREFIX}$`);
}

export function hashSitePassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
  return `${SCRYPT_PREFIX}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

function digestsMatch(actual: Buffer, expected: Buffer): boolean {
  if (actual.length === 0 || actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * Compara a senha digitada com o valor gravado.
 * Hash scrypt usa timingSafeEqual nos bytes do hash.
 * Texto puro legado compara o SHA-256 dos dois lados e pede regravação.
 * Depois de markPlaintextPasswordsRejected, texto puro não entra. A
 * varredura regrava o que aparecer de novo e só então a senha volta a valer.
 */
export function matchSitePassword(
  password: string,
  stored: string | undefined | null,
  options?: { rejectPlaintext?: boolean },
): { ok: boolean; legacy: boolean } {
  const saved = String(stored || "");
  if (!saved) return { ok: false, legacy: false };
  if (!sitePasswordIsHashed(saved)) {
    if (plaintextRejected || options?.rejectPlaintext) return { ok: false, legacy: false };
    const actual = crypto.createHash("sha256").update(password).digest();
    const expected = crypto.createHash("sha256").update(saved).digest();
    return { ok: digestsMatch(actual, expected), legacy: true };
  }
  if (sitePasswordIsHashed(saved)) {
    const parts = saved.split("$");
    if (parts.length !== 3) return { ok: false, legacy: false };
    let salt: Buffer;
    let expected: Buffer;
    try {
      salt = Buffer.from(parts[1], "hex");
      expected = Buffer.from(parts[2], "hex");
    } catch {
      return { ok: false, legacy: false };
    }
    if (salt.length === 0 || expected.length !== SCRYPT_KEYLEN) return { ok: false, legacy: false };
    const actual = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
    return { ok: digestsMatch(actual, expected), legacy: false };
  }
  return { ok: false, legacy: false };
}

/** Plano da migração: texto puro vira scrypt. Hash pronto não muda. Não devolve o segredo no log. */
export function planLegacyPasswordUpgrade(stored: string): { changed: false } | { changed: true; next: string } {
  const value = String(stored || "");
  if (!value || sitePasswordIsHashed(value)) return { changed: false };
  return { changed: true, next: hashSitePassword(value) };
}

export function sitePasswordSaveError(value: unknown): string | null {
  const text = String(value ?? "");
  if (text.trim().length < SITE_PASSWORD_MIN_LENGTH) {
    return `A senha precisa ter pelo menos ${SITE_PASSWORD_MIN_LENGTH} caracteres.`;
  }
  return null;
}
