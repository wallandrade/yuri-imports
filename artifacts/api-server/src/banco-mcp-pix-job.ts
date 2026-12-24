/**
 * Leitura dos Pix recebidos no Inter pelo Banco MCP (lib/banco-mcp-sync.ts).
 *
 * Liga sozinho quando BANCO_MCP_API_KEY existe. Desligar: BANCO_MCP_PIX=0.
 * Intervalo: BANCO_MCP_SYNC_INTERVAL_MS (mínimo 2 min, padrão 10 min).
 * O aviso (webhook) assinado do Banco MCP só adianta a próxima leitura
 * (requestBancoMcpSync); a leitura em si é sempre a mesma.
 *
 * NUNCA confirma pagamento: só guarda o Pix como linha de extrato, confere
 * comprovantes e grava "Depósito confirmado 100%".
 */

import { bancoMcpConfig } from "./lib/banco-mcp-pix";
import { runBancoMcpSync } from "./lib/banco-mcp-sync";

const START_DELAY_MS = 90 * 1000;
const WEBHOOK_DEBOUNCE_MS = 5 * 1000;
const WEBHOOK_MIN_GAP_MS = 60 * 1000;

let running = false;
let lastRunAt = 0;
let pending: ReturnType<typeof setTimeout> | null = null;

async function runOnce(trigger: "timer" | "webhook"): Promise<void> {
  const config = bancoMcpConfig();
  if (!config || running) return;
  running = true;
  lastRunAt = Date.now();
  try {
    const result = await runBancoMcpSync(config);
    if (!result.ok) console.log(`[Banco MCP][Pix] leitura (${trigger}) não concluída: ${result.reason}`);
  } catch (err) {
    console.error("[Banco MCP][Pix] erro na leitura:", err instanceof Error ? err.message : "unknown");
  } finally {
    running = false;
  }
}

/** Aviso do Banco MCP chegou: lê em alguns segundos (vários avisos juntos viram uma leitura). */
export function requestBancoMcpSync(): void {
  if (!bancoMcpConfig() || pending) return;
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
