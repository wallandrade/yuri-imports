/**
 * Widgets globais da vitrine (prova social, promoção relâmpago, chat)
 * só montam com o site aberto. Enquanto a senha bloqueia, ou enquanto
 * GET /api/is-protected ainda não respondeu, eles ficam desmontados.
 * O sorteio da relâmpago grava a visita única no POST /api/flash-offers/draw;
 * sem montar o host, essa visita não é gasta na tela de senha.
 */

const PAYMENT_PATHS = ["/checkout", "/pix", "/success", "/pagamento", "/payment-link", "/redefinir-senha", "/corrigir-entrega"];

export function normalizeSitePath(location: string): string {
  const raw = String(location || "").split("#")[0]?.split("?")[0] || "/";
  let path = raw;
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    try {
      path = new URL(raw).pathname;
    } catch {
      path = raw;
    }
  }
  if (!path.startsWith("/")) path = `/${path}`;
  path = path.replace(/\/{2,}/g, "/");
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return path || "/";
}

function isPathOrChild(path: string, base: string): boolean {
  return path === base || path.startsWith(`${base}/`);
}

export function isPaymentPath(location: string): boolean {
  const path = normalizeSitePath(location);
  return PAYMENT_PATHS.some((base) => isPathOrChild(path, base));
}

/** Rotas que o SitePasswordGate já deixava passar sem esperar a senha do site. */
export function isSitePasswordExemptPath(location: string): boolean {
  const path = normalizeSitePath(location);
  return isPathOrChild(path, "/admin")
    || isPathOrChild(path, "/kyc")
    || isPathOrChild(path, "/motoboy")
    || isPaymentPath(path);
}

export function shouldMountStorefrontWidgets(input: {
  location: string;
  sessionUnlocked: boolean;
  /** null enquanto GET /api/is-protected não voltou. true = site bloqueado. */
  siteProtected: boolean | null;
}): boolean {
  if (isSitePasswordExemptPath(input.location) || input.sessionUnlocked) return true;
  if (input.siteProtected === null) return false;
  return input.siteProtected === false;
}
