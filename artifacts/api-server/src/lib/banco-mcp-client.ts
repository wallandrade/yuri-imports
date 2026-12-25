import { BANCO_MCP_API_BASE, redactBancoMcpText, type BancoMcpConfig } from "./banco-mcp-pix";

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
  /** Mensagem curta do Banco MCP (sem chave nem link), pro log. */
  readonly detail: string | null;

  constructor(message: string, status: number, code: string | null, retryAfterSeconds: number | null, detail: string | null = null) {
    super(message);
    this.name = "BancoMcpError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.detail = detail;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type BancoMcpPostOptions = {
  /** Tempo máximo desta chamada (padrão 20 s). O pedido de busca nova espera mais. */
  timeoutMs?: number;
};

export type BancoMcpPost = (path: string, body: Record<string, unknown>, options?: BancoMcpPostOptions) => Promise<unknown>;

function errorDetail(record: Record<string, unknown>): string | null {
  for (const key of ["message", "detail", "error_description", "error"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return redactBancoMcpText(value);
    if (value && typeof value === "object" && typeof (value as Record<string, unknown>).message === "string") {
      return redactBancoMcpText((value as Record<string, unknown>).message);
    }
  }
  return null;
}

export function bancoMcpPoster(config: Pick<BancoMcpConfig, "apiKey">, fetchImpl: typeof fetch = fetch): BancoMcpPost {
  return async (path, body, options = {}) => {
    if (!/^\/[a-z0-9/_-]+$/.test(path)) throw new BancoMcpError("caminho inválido", 0, "bad_path", null);
    const wait = lastCallAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    const controller = new AbortController();
    const timeoutMs = Number.isFinite(options.timeoutMs) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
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
        throw new BancoMcpError(`Banco MCP respondeu ${res.status}`, res.status, code, Number.isFinite(retry) ? retry : null, errorDetail(record));
      }
      const record = json && typeof json === "object" ? json as Record<string, unknown> : null;
      if (record && record.ok === false) {
        const code = typeof record.error === "string" ? record.error.slice(0, 60) : null;
        throw new BancoMcpError("Banco MCP recusou o pedido", res.status, code, null, errorDetail(record));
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
