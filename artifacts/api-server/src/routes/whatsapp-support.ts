import { Router, type IRouter } from "express";
import { requirePrimaryAdmin } from "./admin-auth";
import { supportAiEnabled, setSupportAiEnabled } from "../lib/whatsapp-support-ai";
import { startWhatsappHistoryImport, supportExampleTotal, whatsappHistoryImportStatus } from "../lib/whatsapp-history-import";
import { handleGroupModeration, isGroupModerationCandidate } from "../lib/whatsapp-group-moderation";
import { diagnoseProofInbound, isProofGroupCandidate, proofDiagnosisLogLine } from "../lib/whatsapp-proof-group";
import { handleProofGroupInbound } from "../lib/whatsapp-proof-group-handler";
import { diagnoseStatementInbound, statementDiagnosisLogLine } from "../lib/whatsapp-statement";
import { handleStatementInbound } from "../lib/whatsapp-statement-store";
import { handleSupportInbound, supportInboundLog, supportToken, supportTokensMatch } from "../lib/whatsapp-support";
import { listWhatsappOutboundQueue } from "../lib/whatsapp-outbound-queue";

const router: IRouter = Router();

router.post("/whatsapp/support/inbound", async (req, res) => {
  try {
    const expected = await supportToken();
    const got = String(req.query.token || req.get("x-whatsapp-support-token") || "").trim();
    const tokenOk = supportTokensMatch(expected, got);
    console.log("[WhatsApp atendimento] inbound", supportInboundLog(req.body, tokenOk));
    if (!tokenOk) {
      res.status(401).json({ error: "UNAUTHORIZED" });
      return;
    }
    const proofDiagLine = proofDiagnosisLogLine(diagnoseProofInbound(req.body));
    if (proofDiagLine) {
      console.log("[WhatsApp comprovantes][diag]", proofDiagLine);
    }
    if (isProofGroupCandidate(req.body)) {
      const proof = await handleProofGroupInbound(req.body);
      console.log("[WhatsApp comprovantes] resultado", proof);
      res.status(200).json(proof);
      return;
    }
    const statementDiag = diagnoseStatementInbound(req.body);
    const statementDiagLine = statementDiagnosisLogLine(statementDiag);
    if (statementDiagLine) {
      console.log("[WhatsApp extratos][diag]", statementDiagLine);
    }
    if (statementDiag.candidate) {
      const statement = await handleStatementInbound(req.body);
      console.log("[WhatsApp extratos] resultado", statement);
      res.status(200).json(statement);
      return;
    }
    if (isGroupModerationCandidate(req.body)) {
      const moderated = await handleGroupModeration(req.body);
      console.log("[WhatsApp grupos] moderação", {
        ok: moderated.ok,
        skipped: moderated.skipped === true,
        reason: moderated.reason || "",
        action: moderated.action || "",
        groupTail: moderated.groupTail || "",
      });
      res.status(200).json(moderated);
      return;
    }
    const result = await handleSupportInbound(req.body);
    console.log("[WhatsApp atendimento] resultado", result);
    res.status(200).json(result);
  } catch (err) {
    console.error("[WhatsApp atendimento]", err instanceof Error ? err.message : err);
    res.status(200).json({ ok: false, error: "exception" });
  }
});

router.post("/whatsapp/groups/inbound", async (req, res) => {
  try {
    const expected = await supportToken();
    const got = String(req.query.token || req.get("x-whatsapp-support-token") || "").trim();
    if (!supportTokensMatch(expected, got)) {
      res.status(401).json({ error: "UNAUTHORIZED" });
      return;
    }
    const proofDiagLine = proofDiagnosisLogLine(diagnoseProofInbound(req.body));
    if (proofDiagLine) {
      console.log("[WhatsApp comprovantes][diag]", proofDiagLine);
    }
    if (isProofGroupCandidate(req.body)) {
      const proof = await handleProofGroupInbound(req.body);
      console.log("[WhatsApp comprovantes] resultado", proof);
      res.status(200).json(proof);
      return;
    }
    const statementDiag = diagnoseStatementInbound(req.body);
    const statementDiagLine = statementDiagnosisLogLine(statementDiag);
    if (statementDiagLine) {
      console.log("[WhatsApp extratos][diag]", statementDiagLine);
    }
    if (statementDiag.candidate) {
      const statement = await handleStatementInbound(req.body);
      console.log("[WhatsApp extratos] resultado", statement);
      res.status(200).json(statement);
      return;
    }
    const moderated = await handleGroupModeration(req.body);
    console.log("[WhatsApp grupos] moderação", {
      ok: moderated.ok,
      skipped: moderated.skipped === true,
      reason: moderated.reason || "",
      action: moderated.action || "",
      groupTail: moderated.groupTail || "",
    });
    res.status(200).json(moderated);
  } catch (err) {
    console.error("[WhatsApp grupos]", err instanceof Error ? err.message : err);
    res.status(200).json({ ok: false, error: "exception" });
  }
});

router.get("/admin/whatsapp/outbound-queue", requirePrimaryAdmin, async (_req, res) => {
  try {
    res.json(await listWhatsappOutboundQueue());
  } catch (err) {
    console.error("[WhatsApp fila] painel", err instanceof Error ? err.message.slice(0, 160) : "falha");
    res.status(500).json({ error: "QUEUE_UNAVAILABLE" });
  }
});

router.get("/admin/whatsapp/support/ai", requirePrimaryAdmin, async (_req, res) => {
  const [enabled, total] = await Promise.all([supportAiEnabled(), supportExampleTotal().catch(() => 0)]);
  const job = whatsappHistoryImportStatus();
  res.json({ enabled, total, running: job.running, saved: job.saved, chatsRead: job.chatsRead, error: job.error });
});

router.post("/admin/whatsapp/support/ai", requirePrimaryAdmin, async (req, res) => {
  const enabled = req.body?.enabled === true || req.body?.enabled === "1";
  const result = await setSupportAiEnabled(enabled);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json({ ok: true, enabled });
});

router.post("/admin/whatsapp/support/import", requirePrimaryAdmin, async (_req, res) => {
  const result = startWhatsappHistoryImport();
  if ("error" in result) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

export default router;
