// Route A — rotas de leitura do WhatsApp para o Muse (só GET, instância "main").
// Aprovado pelo Wallace em 06/12/2026.
// Montar em artifacts/api-server/src/routes/index.ts: importar e dar router.use(whatsappMuseRouter).
// Montado sob /api pelo app (app.use("/api", router)), então as rotas finais são:
//   GET /api/whatsapp/muse/status
//   GET /api/whatsapp/muse/chats?page=1&pageSize=20
//   GET /api/whatsapp/muse/messages?phone=<só dígitos>&amount=20
// Só leitura (GET). Não envia WhatsApp, não mexe no menu, não escreve no banco.
// Auth: UM token só, novo e dedicado, env var MUSE_WHATSAPP_READ_TOKEN (DigitalOcean,
// App-Level Environment Variables, scope Run time, Encrypt on). Aceito no header
// "x-muse-read-token" ou "Authorization: Bearer <token>". NÃO aceita token na query
// (query vaza em log). Sem o token, ou com o token errado, é 401 — e o token nunca
// entra no log nem na resposta. Sem a env var configurada, tudo é 503 (falha fechada).
// A trava vale só em /whatsapp/muse. Sem esse prefixo ela barrava o resto da API,
// inclusive a pré-confirmação do PIX.

import { Router, type IRouter, type Request, type Response } from "express";
import { supportTokensMatch } from "../lib/whatsapp-support";
import {
  listMuseChats,
  listMuseMessages,
  museReadAmount,
  museReadPage,
  museReadPageSize,
  museReadPhone,
  museSessionStep,
  museZapiStatus,
} from "../lib/whatsapp-muse-read";

const router: IRouter = Router();

const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 30; // o cron do Muse faz ~3 chamadas a cada 10 min; 30/min sobra e trava abuso
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function museReadToken(): string {
  return String(process.env.MUSE_WHATSAPP_READ_TOKEN || "").trim();
}

function readToken(req: Request): string {
  const auth = String(req.get("authorization") || "").trim();
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  return String(req.get("x-muse-read-token") || "").trim();
}

function rateOk(): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get("muse") ?? { count: 0, resetAt: now + RATE_WINDOW_MS };
  if (now > bucket.resetAt) {
    bucket.count = 0;
    bucket.resetAt = now + RATE_WINDOW_MS;
  }
  bucket.count += 1;
  rateBuckets.set("muse", bucket);
  return bucket.count <= RATE_MAX;
}

/** Log seguro: só o caminho, quantidades e os últimos 4 dígitos do telefone. Nunca texto, nunca token. */
function safeLog(req: Request, extra: Record<string, unknown>): void {
  const phone = museReadPhone(req.query.phone);
  console.log("[WhatsApp muse]", {
    path: req.path,
    phoneTail: phone ? phone.slice(-4) : "",
    ...extra,
  });
}

router.use("/whatsapp/muse", (req, res, next) => {
  const expected = museReadToken();
  if (!expected) {
    res.status(503).json({ error: "MUSE_READ_NOT_CONFIGURED" });
    return;
  }
  if (!supportTokensMatch(expected, readToken(req))) {
    res.status(401).json({ error: "UNAUTHORIZED" });
    return;
  }
  if (!rateOk()) {
    res.status(429).json({ error: "RATE_LIMITED" });
    return;
  }
  next();
});

function zapiError(res: Response, err: unknown): void {
  const message = err instanceof Error ? err.message : "falha";
  if (message === "zapi_timeout" || message === "zapi_unreachable" || message.startsWith("zapi_")) {
    res.status(502).json({ error: "ZAPI_UNAVAILABLE" });
    return;
  }
  console.error("[WhatsApp muse] erro", message.slice(0, 160));
  res.status(500).json({ error: "READ_FAILED" });
}

router.get("/whatsapp/muse/status", async (_req, res) => {
  try {
    const status = await museZapiStatus();
    res.json({ ok: true, connected: status.connected });
  } catch (err) {
    zapiError(res, err);
  }
});

router.get("/whatsapp/muse/chats", async (req, res) => {
  try {
    const page = museReadPage(req.query.page);
    const pageSize = museReadPageSize(req.query.pageSize);
    const chats = await listMuseChats(page, pageSize);
    safeLog(req, { page, pageSize, chats: chats.length });
    res.json({ ok: true, page, pageSize, chats });
  } catch (err) {
    zapiError(res, err);
  }
});

router.get("/whatsapp/muse/messages", async (req, res) => {
  const phone = museReadPhone(req.query.phone);
  if (!phone) {
    res.status(400).json({ error: "INVALID_PHONE" });
    return;
  }
  try {
    const amount = museReadAmount(req.query.amount);
    const [messages, sessionStep] = await Promise.all([
      listMuseMessages(phone, amount),
      museSessionStep(phone),
    ]);
    safeLog(req, { amount, messages: messages.length, sessionStep: sessionStep ?? "" });
    // sessionStep "human" = atendente assumiu: o Muse NÃO responde esse telefone.
    res.json({ ok: true, phone, amount, sessionStep, messages });
  } catch (err) {
    zapiError(res, err);
  }
});

export default router;
