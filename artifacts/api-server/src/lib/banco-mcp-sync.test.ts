import assert from "node:assert/strict";
import test from "node:test";

// O módulo importa o pool do banco (preguiçoso: não conecta sem consulta).
process.env.DATABASE_URL ||= "mysql://test:test@127.0.0.1:1/test";

const { maybeForceSync, resetBancoMcpTargetCache } = await import("./banco-mcp-sync");
const { BancoMcpError } = await import("./banco-mcp-client");
const { bancoMcpConfig } = await import("./banco-mcp-pix");

const config = bancoMcpConfig({ BANCO_MCP_API_KEY: "sk_live_teste" } as NodeJS.ProcessEnv)!;
const ITEM = "8bdfe68f-6c14-47e2-8347-a3fdbff56af9";
const at = (iso: string) => new Date(iso);
const stale = { status: "UPDATED", lastUpdatedAt: "2026-12-25T03:07:45.495Z", updatedAt: "2026-12-25T03:07:45.501Z" };

type Call = { path: string; body: Record<string, unknown>; timeoutMs?: number };

function fakePost(answers: Array<unknown | Error>) {
  const calls: Call[] = [];
  const post = async (path: string, body: Record<string, unknown>, options: { timeoutMs?: number } = {}) => {
    calls.push({ path, body, timeoutMs: options.timeoutMs });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next ?? { ok: true, result: {} };
  };
  return { post, calls };
}

function captureLogs(): { logs: Array<Record<string, unknown>>; restore: () => void } {
  const logs: Array<Record<string, unknown>> = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    if (args[0] === "[Banco MCP][Pix]" && typeof args[1] === "string") logs.push(JSON.parse(args[1]));
  };
  return { logs, restore: () => { console.log = original; } };
}

test("busca nova: espera até 90 s e loga o resumo da resposta", async () => {
  resetBancoMcpTargetCache();
  const { logs, restore } = captureLogs();
  const { post, calls } = fakePost([{ ok: true, result: { results: [{ status: "UPDATED", executionStatus: "SUCCESS", lastUpdatedAt: "2026-12-25T13:00:40Z", synced: true, reconnect_url: "https://x" }], errors: [] } }]);
  try {
    await maybeForceSync(post, config, ITEM, stale, at("2026-12-25T13:00:10Z"));
  } finally { restore(); }
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, "/connections/sync");
  assert.deepEqual(calls[0]!.body, { items: [ITEM] });
  assert.equal(calls[0]!.timeoutMs, 90_000, "o pedido de busca espera mais que as leituras (20 s)");
  assert.equal(logs[0]!.result, "force_sync_requested");
  assert.equal((logs[0]!.response as { outcome: string }).outcome, "synced");
  assert.ok(!JSON.stringify(logs).includes("https://"), "nada de link no log");
});

test("busca nova sem resposta a tempo: não pausa 2 h, confere em 5 min e pede só mais uma vez", async () => {
  resetBancoMcpTargetCache();
  const { logs, restore } = captureLogs();
  const timeout = new BancoMcpError("Banco MCP demorou demais", 0, "timeout", null);
  const { post, calls } = fakePost([timeout, timeout]);
  try {
    await maybeForceSync(post, config, ITEM, stale, at("2026-12-25T13:00:10Z"));
    await maybeForceSync(post, config, ITEM, stale, at("2026-12-25T13:02:10Z")); // cedo: espera
    await maybeForceSync(post, config, ITEM, stale, at("2026-12-25T13:05:30Z")); // nada registrado: 2ª vez
    await maybeForceSync(post, config, ITEM, stale, at("2026-12-25T13:11:00Z")); // nada de novo: desiste
    await maybeForceSync(post, config, ITEM, stale, at("2026-12-25T13:30:00Z")); // mesma hora: não pede
  } finally { restore(); }
  assert.equal(calls.length, 2, "no máximo 2 pedidos na mesma hora");
  assert.deepEqual(logs.map((l) => l.result), ["force_sync_timeout", "force_sync_retry", "force_sync_timeout", "force_sync_not_started"]);
  // Às 13h (16:00 UTC) pede normal: o timeout não pausou.
  const second = fakePost([{ ok: true, result: { results: [{ status: "UPDATED", synced: true }] } }]);
  await maybeForceSync(second.post, config, ITEM, stale, at("2026-12-25T16:00:30Z"));
  assert.equal(second.calls.length, 1);
});

test("busca nova sem resposta, mas o Banco MCP registrou a busca: não pede de novo", async () => {
  resetBancoMcpTargetCache();
  const { logs, restore } = captureLogs();
  const { post, calls } = fakePost([new BancoMcpError("Banco MCP demorou demais", 0, "timeout", null)]);
  try {
    await maybeForceSync(post, config, ITEM, stale, at("2026-12-25T13:00:10Z"));
    await maybeForceSync(post, config, ITEM, { ...stale, updatedAt: "2026-12-25T13:01:20Z" }, at("2026-12-25T13:02:00Z"));
    await maybeForceSync(post, config, ITEM, { ...stale, updatedAt: "2026-12-25T13:01:20Z" }, at("2026-12-25T13:20:00Z"));
  } finally { restore(); }
  assert.equal(calls.length, 1);
  assert.deepEqual(logs.map((l) => l.result), ["force_sync_timeout", "force_sync_started"]);
});

test("recusa do Banco MCP: loga o motivo (sem chave) e pausa 2 h", async () => {
  resetBancoMcpTargetCache();
  const { logs, restore } = captureLogs();
  const refused = new BancoMcpError("Banco MCP respondeu 429", 429, "rate_limited", 30, "limite: tente depois (Bearer [oculto])");
  const { post, calls } = fakePost([refused]);
  try {
    await maybeForceSync(post, config, ITEM, stale, at("2026-12-25T13:00:10Z"));
    await maybeForceSync(post, config, ITEM, stale, at("2026-12-25T16:00:10Z")); // 13h, já fora da pausa
  } finally { restore(); }
  assert.equal(logs[0]!.result, "force_sync_failed");
  assert.equal(logs[0]!.status, 429);
  assert.equal(logs[0]!.detail, "limite: tente depois (Bearer [oculto])");
  assert.equal(calls.length, 2, "a pausa de 2 h acabou antes das 13h");
});

test("resposta diz que a conexão pede ação sua: pausa e não tenta de novo", async () => {
  resetBancoMcpTargetCache();
  const { logs, restore } = captureLogs();
  const { post, calls } = fakePost([{ ok: true, result: { results: [{ status: "LOGIN_ERROR", needs_action: "MFA_REINTERACTION", reconnect_url: "https://app.mcp.ai/x" }] } }]);
  try {
    await maybeForceSync(post, config, ITEM, stale, at("2026-12-25T13:00:10Z"));
    await maybeForceSync(post, config, ITEM, stale, at("2026-12-25T13:10:10Z"));
  } finally { restore(); }
  assert.equal(calls.length, 1);
  assert.equal(logs[0]!.result, "force_sync_needs_user");
});
