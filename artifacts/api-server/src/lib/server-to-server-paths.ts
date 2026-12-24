/**
 * Webhook de pagamento, Z-API e chamada de servidor.
 * Não entram no balde direct-unverified e o limite da loja não responde 429.
 */

const EXACT = new Set([
  "/api/webhook",
  "/api/webhook/pix",
  "/api/webhook/raffle-pix",
  "/api/webhook/envioecom",
  "/api/webhook/banco-mcp",
  "/api/whatsapp/support/inbound",
  "/api/whatsapp/groups/inbound",
]);

const PATTERNS = [
  /^\/api\/webhook\/pix\/order\/[^/]+\/[^/]+$/,
  /^\/api\/webhook\/pix\/charge\/[^/]+\/[^/]+$/,
  /^\/api\/webhook\/superfrete\/[^/]+$/,
  /^\/api\/pix\/callback\/[^/]+$/,
  /^\/api\/custom-charges\/callback\/[^/]+\/[^/]+$/,
];

export function isServerToServerPath(path: string): boolean {
  const clean = String(path || "").split("?")[0];
  if (EXACT.has(clean)) return true;
  return PATTERNS.some((pattern) => pattern.test(clean));
}
