/**
 * Varredura dos comprovantes do grupo interno que estão "aguardando
 * extrato": re-conferiu os pendentes contra a base acumulada de extratos
 * que o Wallace manda no grupo (whatsapp_bank_statement_lines).
 *
 * Só roda com o ramo de comprovantes ligado E a ingestão de extrato
 * configurada (INTERNAL_PROOF_GROUP_ID + PROOF_ALLOWED_SENDERS +
 * PROOF_STATEMENT_SENDERS). Sem isso, o job nem agenda.
 *
 * Desligar: PROOF_STATEMENT_SWEEP=0
 * Intervalo: PROOF_STATEMENT_SWEEP_INTERVAL_MS (mínimo 60s, padrão 1h)
 * Lote: PROOF_STATEMENT_SWEEP_BATCH (1–200, padrão 50)
 *
 * A varredura NUNCA confirma pagamento: só marca o comprovante como
 * "casou com o extrato, pronto pra aprovação do Wallace".
 */

import { proofGroupConfig } from "./lib/whatsapp-proof-group";
import { sweepAwaitingStatementChecks } from "./lib/whatsapp-statement-store";

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
const START_DELAY_MS = 60 * 1000;

let running = false;

function sweepEnabled(): boolean {
  const raw = String(process.env.PROOF_STATEMENT_SWEEP ?? "1").trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "off") return false;
  const config = proofGroupConfig();
  return Boolean(config && config.statementSenders.length > 0);
}

function readIntervalMs(): number {
  const parsed = Number(process.env.PROOF_STATEMENT_SWEEP_INTERVAL_MS);
  if (Number.isFinite(parsed) && parsed >= 60_000) return parsed;
  return DEFAULT_INTERVAL_MS;
}

function readBatchSize(): number {
  const parsed = Number(process.env.PROOF_STATEMENT_SWEEP_BATCH);
  if (Number.isFinite(parsed) && parsed >= 1) return Math.min(200, Math.floor(parsed));
  return 50;
}

async function runOnce(): Promise<void> {
  if (!sweepEnabled()) return;
  if (running) return;
  running = true;
  try {
    const result = await sweepAwaitingStatementChecks(readBatchSize());
    if (result.matched > 0) {
      console.log(
        `[WhatsApp extratos] varredura: ${result.checked} pendente(s), ${result.matched} casou(aram) com o extrato`,
      );
    }
  } catch (err) {
    console.error("[WhatsApp extratos] erro na varredura:", err);
  } finally {
    running = false;
  }
}

export function startWhatsappStatementSweepJob(): void {
  if (!sweepEnabled()) {
    console.log("[WhatsApp extratos] varredura desligada (ramo de comprovantes/extratos não configurado).");
    return;
  }

  const intervalMs = readIntervalMs();
  console.log(
    `[WhatsApp extratos] varredura de pendentes a cada ${Math.round(intervalMs / 60000)} min, lote ${readBatchSize()}.`,
  );

  setTimeout(() => {
    void runOnce();
  }, START_DELAY_MS);

  setInterval(() => {
    void runOnce();
  }, intervalMs);
}
