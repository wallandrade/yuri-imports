/**
 * Leitura dos Pix recebidos no Inter pelo Banco MCP (lib/banco-mcp-sync.ts).
 *
 * Liga sozinho quando BANCO_MCP_API_KEY existe. Desligar: BANCO_MCP_PIX=0.
 * Intervalo: BANCO_MCP_SYNC_INTERVAL_MS (mínimo e padrão 1 min).
 * O aviso (webhook) assinado do Banco MCP só adianta a próxima leitura
 * (requestBancoMcpSync); a leitura em si é sempre a mesma.
 * Recusa por limite (429) ou plano (402) pausa as leituras um tempo.
 *
 * NUNCA confirma pagamento: só guarda o Pix como linha de extrato, confere
 * comprovantes e grava "Depósito confirmado 100%".
 */

import { bancoMcpBackoffMs, bancoMcpConfig } from "./lib/banco-mcp-pix";
import { runBancoMcpSync } from "./lib/banco-mcp-sync";

const START_DELAY_MS = 90 * 1000;
const WEBHOOK_DEBOUNCE_MS = 5 * 1000;
const WEBHOOK_MIN_GAP_MS = 20 * 1000;

let running = false;
let lastRunAt = 0;
let pending: ReturnType<typeof setTimeout> | null = null;
let pausedUntil = 0;

async function runOnce(trigger: "timer" | "webhook"): Promise<void> {
  const config = bancoMcpConfig();
  if (!config || running) return;
  if (Date.now() < pausedUntil) return;
  running = true;
  lastRunAt = Date.now();
  try {
    const result = await runBancoMcpSync(config);
    if (!result.ok) {
      const pause = bancoMcpBackoffMs(result.reason, result.retryAfterSeconds);
      if (pause > 0) pausedUntil = Date.now() + pause;
      console.log(`[Banco MCP][Pix] leitura (${trigger}) não concluída: ${result.reason}${pause > 0 ? `; pausa de ${Math.round(pause / 60000)} min` : ""}`);
    }
  } catch (err) {
    console.error("[Banco MCP][Pix] erro na leitura:", err instanceof Error ? err.message : "unknown");
  } finally {
    running = false;
  }
}

/** Aviso do Banco MCP chegou: lê em alguns segundos (vários avisos juntos viram uma leitura). */
export function requestBancoMcpSync(): void {
  if (!bancoMcpConfig() || pending || Date.now() < pausedUntil) return;
  const wait = Math.max(WEBHOOK_DEBOUNCE_MS, lastRunAt + WEBHOOK_MIN_GAP_MS - Date.now());
  pending = setTimeout(() => {
    pending = null;
    void runOnce("webhook");
  }, wait);
}

export function startBancoMcpPixJob(): void {
  const config = bancoMcpConfig();
  if (!config) {
    console.log("[Banco MCP][Pix] leitura desligada (sem BANCO_MCP_API_KEY).");
    return;
  }
  console.log(`[Banco MCP][Pix] leitura dos Pix do Inter a cada ${Math.round(config.intervalMs / 60000)} min, últimos ${config.lookbackDays} dia(s).`);
  setTimeout(() => void runOnce("timer"), START_DELAY_MS);
  setInterval(() => void runOnce("timer"), config.intervalMs);
}
