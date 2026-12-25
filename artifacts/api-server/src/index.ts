import app from "./app";
import { startReconciliationJob } from "./reconciliation";
import { ensureRuntimeSchema } from "./runtime-schema";
import { startRaffleExpiryJob } from "./raffle-expiry";
import { startFlashExpiryJob } from "./flash-expiry";
import { startEnvioEcomStatusSyncJob } from "./envioecom-status-job";
import { startSuperfreteStatusSyncJob } from "./superfrete-status-job";
import { startWhatsappGroupJob } from "./whatsapp-group-job";
import { startWhatsappGroupMemberCountJob } from "./whatsapp-group-member-count-job";
import { startWhatsappStatementSweepJob } from "./whatsapp-statement-job";
import { startBancoMcpPixJob } from "./banco-mcp-pix-job";
import { startWhatsappOutboundJob } from "./whatsapp-outbound-job";
import { startMetaAdsSyncJob } from "./meta-ads-job";
import { startCellTechJob } from "./cell-tech-job";
import { startSupplierPriceJob } from "./supplier-price-job";
import { closeTrackedOpenReshipments } from "./lib/reshipment-label-tracked-apply";
import { bootstrapShippingQueue } from "./lib/shipping-queue-allocator";
import { warnPaymentProofSecretAtBoot } from "./lib/payment-proof";
import { logClientIpBoot } from "./lib/client-ip";
import { startLegacyPasswordUpgradeJob, upgradeLegacyGatePasswords } from "./lib/site-password-migrate";

function resolvePort(): number {
  const rawPort = process.env["PORT"];
  const parsed = Number(rawPort);
  if (rawPort && Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }

  const fallbackPort = 3000;
  console.warn(`[Server] Invalid or missing PORT (received: ${rawPort ?? "undefined"}). Using fallback ${fallbackPort}.`);
  return fallbackPort;
}

const port = resolvePort();

// Prevent unhandled promise rejections from crashing the server
process.on("unhandledRejection", (reason, promise) => {
  console.error("[Server] Unhandled Rejection at:", promise, "reason:", reason);
});

// Prevent uncaught exceptions from crashing the server
process.on("uncaughtException", (err) => {
  console.error("[Server] Uncaught Exception:", err.message, err.stack);
  // Do NOT exit — keep the server running
});

async function bootstrap(): Promise<void> {
  warnPaymentProofSecretAtBoot();
  logClientIpBoot();
  const migrated = await upgradeLegacyGatePasswords();
  if (!migrated.ok) {
    console.error("[site-password] migração adiada");
  } else if (migrated.upgraded.length > 0) {
    console.log(`[site-password] senhas legadas regravadas: ${migrated.upgraded.join(", ")}`);
  }
  startLegacyPasswordUpgradeJob();
  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`Server listening on port ${port}`);
    startReconciliationJob();
    startRaffleExpiryJob();
    startFlashExpiryJob();
    startEnvioEcomStatusSyncJob();
    startSuperfreteStatusSyncJob();
    startWhatsappGroupJob();
    startWhatsappGroupMemberCountJob();
    startWhatsappStatementSweepJob();
    startBancoMcpPixJob();
    startWhatsappOutboundJob();
    startMetaAdsSyncJob();
    startCellTechJob();
    startSupplierPriceJob();
    void bootstrapShippingQueue();
    void closeTrackedOpenReshipments()
      .then((closed) => {
        if (closed > 0) {
          console.log(`[Reshipment] ${closed} reenvio(s) marcado(s) como enviado na subida (etiqueta com rastreio real).`);
        }
      })
      .catch((err) => {
        console.error("[Reshipment] varredura na subida falhou:", err);
      });

    // Run schema sync in background to avoid blocking boot/health checks.
    void ensureRuntimeSchema();
  });

  server.on("error", (err) => {
    console.error("[Server] Failed to listen:", err);
  });
}

void bootstrap().catch((err) => {
  console.error("[Server] Bootstrap failed:", err);
});
