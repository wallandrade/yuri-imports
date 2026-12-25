import { Router, type IRouter } from "express";
import { requirePrimaryAdmin } from "./admin-auth";
import { loadPixReconciliation } from "../lib/pix-reconciliation-store";
import { spDayOf } from "../lib/pix-reconciliation";

const router: IRouter = Router();

const MAX_RANGE_DAYS = 31;
const DEFAULT_RANGE_DAYS = 7;

function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function validYmd(value: unknown): string | null {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const t = Date.parse(`${text}T12:00:00.000Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === text ? text : null;
}

// --------------------------------------------------------------------------
// GET /api/admin/pix-reconciliation?from=YYYY-MM-DD&to=YYYY-MM-DD
// Aba Conciliação PIX: só leitura. Só o administrador principal (a tela
// mostra Pix de toda a conta Inter, não só pedidos de um vendedor).
// Padrão: últimos 7 dias (Brasília). Máximo 31 dias.
// --------------------------------------------------------------------------
router.get("/admin/pix-reconciliation", requirePrimaryAdmin, async (req, res) => {
  try {
    const today = spDayOf(new Date().toISOString()) ?? new Date().toISOString().slice(0, 10);
    const toYmd = validYmd(req.query.to) ?? today;
    const fromYmd = validYmd(req.query.from) ?? addDaysYmd(toYmd, -(DEFAULT_RANGE_DAYS - 1));
    if (fromYmd > toYmd) {
      res.status(400).json({ error: "INVALID_RANGE", message: "A data inicial é depois da final." });
      return;
    }
    if (addDaysYmd(fromYmd, MAX_RANGE_DAYS - 1) < toYmd) {
      res.status(400).json({ error: "RANGE_TOO_LONG", message: `Escolha no máximo ${MAX_RANGE_DAYS} dias.` });
      return;
    }
    const data = await loadPixReconciliation(fromYmd, toYmd);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("[pix-reconciliation] error:", err instanceof Error ? err.message.slice(0, 200) : err);
    res.status(500).json({ error: "INTERNAL_ERROR", message: "Erro ao montar a conciliação PIX." });
  }
});

export default router;
