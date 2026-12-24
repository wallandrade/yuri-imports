import { Router, type IRouter } from "express";

import { requestBancoMcpSync } from "../banco-mcp-pix-job";
import { bancoMcpConfig, verifyBancoMcpSignature } from "../lib/banco-mcp-pix";

/**
 * Aviso (webhook) do Banco MCP: "a conta teve movimento". O aviso não traz
 * valor nem nome; ele só adianta a próxima leitura dos Pix. Sem segredo
 * configurado (BANCO_MCP_WEBHOOK_SECRET), o endereço não existe (404).
 * Assinatura X-MCP-Signature (HMAC-SHA256) conferida no corpo cru.
 */

const router: IRouter = Router();

router.post("/webhook/banco-mcp", (req, res) => {
  const config = bancoMcpConfig();
  if (!config?.webhookSecret) {
    res.status(404).json({ error: "NOT_FOUND" });
    return;
  }
  const raw = (req as { rawBody?: Buffer }).rawBody;
  if (!verifyBancoMcpSignature(raw, req.get("x-mcp-signature"), config.webhookSecret)) {
    res.status(401).json({ error: "UNAUTHENTICATED" });
    return;
  }
  res.status(202).json({ ok: true });
  requestBancoMcpSync();
});

export default router;
