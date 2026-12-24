import { BANCO_MCP_API_BASE, type BancoMcpConfig } from "./banco-mcp-pix";

/**
 * Chamadas à API REST do Banco MCP (só leitura da conta). Endereço fixo no
 * código (a chave nunca vai pra outro lugar). Chave em BANCO_MCP_API_KEY,
 * nunca no log. Limite do Banco MCP: 2 pedidos/s; 429 traz Retry-After.
 */

const TIMEOUT_MS = 20_000;
const MIN_GAP_MS = 600;

let lastCallAt = 0;

export class BancoMcpError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly retryAfterSeconds: number | null;

  constructor(message: string, status: number, code: string | null, retryAfterSeconds: number | null) {
    super(message);
    this.name = "BancoMcpError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type BancoMcpPost = (path: string, body: Record<string, unknown>) => Promise<unknown>;

export function bancoMcpPoster(config: Pick<BancoMcpConfig, "apiKey">, fetchImpl: typeof fetch = fetch): BancoMcpPost {
  return async (path, body) => {
    if (!/^\/[a-z0-9/_-]+$/.test(path)) throw new BancoMcpError("caminho inválido", 0, "bad_path", null);
    const wait = lastCallAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetchImpl(`${BANCO_MCP_API_BASE}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: "error",
      });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      if (!res.ok) {
        const record = json && typeof json === "object" ? json as Record<string, unknown> : {};
        const code = typeof record.error === "string" ? record.error.slice(0, 60)
          : typeof record.code === "string" ? record.code.slice(0, 60) : null;
        const retry = Number(res.headers.get("retry-after"));
        throw new BancoMcpError(`Banco MCP respondeu ${res.status}`, res.status, code, Number.isFinite(retry) ? retry : null);
      }
      const record = json && typeof json === "object" ? json as Record<string, unknown> : null;
      if (record && record.ok === false) {
        const code = typeof record.error === "string" ? record.error.slice(0, 60) : null;
        throw new BancoMcpError("Banco MCP recusou o pedido", res.status, code, null);
      }
      return json;
    } catch (err) {
      if (err instanceof BancoMcpError) throw err;
      const aborted = err instanceof Error && err.name === "AbortError";
      throw new BancoMcpError(aborted ? "Banco MCP demorou demais" : "falha de rede com o Banco MCP", 0, aborted ? "timeout" : "network", null);
    } finally {
      clearTimeout(timer);
    }
  };
}
