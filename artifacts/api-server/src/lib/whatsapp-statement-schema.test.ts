import assert from "node:assert/strict";
import test from "node:test";

import {
  BACKFILL_STATEMENT_LINE_CLAIMS_SQL,
  CREATE_STATEMENT_LINE_CLAIMS_SQL,
  ensureStatementLineClaimsTable,
} from "./whatsapp-statement-schema";

function fakeDb(tables: string[], opts: { failOn?: RegExp; backfillRows?: number } = {}) {
  const existing = new Set(tables);
  const queries: string[] = [];
  const logs: string[] = [];
  return {
    queries,
    logs,
    deps: {
      query: async (sql: string) => {
        queries.push(sql);
        if (opts.failOn && opts.failOn.test(sql)) throw new Error("CREATE command denied");
        if (/CREATE TABLE IF NOT EXISTS whatsapp_statement_line_claims/.test(sql)) existing.add("whatsapp_statement_line_claims");
        if (/INSERT IGNORE/.test(sql)) return [{ affectedRows: opts.backfillRows ?? 0 }];
        return [{ affectedRows: 0 }];
      },
      tableExists: async (name: string) => existing.has(name),
      log: (message: string) => { logs.push(message); },
    },
  };
}

test("reserva de linha: SQL igual à migration, idempotente e sem tocar em orders", () => {
  for (const sql of [CREATE_STATEMENT_LINE_CLAIMS_SQL, BACKFILL_STATEMENT_LINE_CLAIMS_SQL]) {
    assert.equal(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i.test(sql), false);
    assert.equal(/\borders\b/i.test(sql), false);
  }
  assert.match(CREATE_STATEMENT_LINE_CLAIMS_SQL, /CREATE TABLE IF NOT EXISTS whatsapp_statement_line_claims/);
  assert.match(CREATE_STATEMENT_LINE_CLAIMS_SQL, /PRIMARY KEY \(statement_line_id\)/);
  assert.match(CREATE_STATEMENT_LINE_CLAIMS_SQL, /UNIQUE KEY uniq_line_claim_check \(check_id\)/);
  assert.match(BACKFILL_STATEMENT_LINE_CLAIMS_SQL, /^\s*INSERT IGNORE INTO whatsapp_statement_line_claims/);
});

test("reserva de linha: cria a tabela e preenche com os casamentos anteriores", async () => {
  const db = fakeDb(["whatsapp_proof_statement_checks"], { backfillRows: 3 });
  const result = await ensureStatementLineClaimsTable(db.deps);
  assert.deepEqual(result, { status: "ready", created: true, backfilled: 3 });
  assert.equal(db.queries.length, 2);
});

test("reserva de linha: segunda subida não recria a tabela e o preenchimento não duplica", async () => {
  const db = fakeDb(["whatsapp_proof_statement_checks", "whatsapp_statement_line_claims"]);
  const result = await ensureStatementLineClaimsTable(db.deps);
  assert.deepEqual(result, { status: "ready", created: false, backfilled: 0 });
  assert.equal(db.queries.some((sql) => /CREATE TABLE/.test(sql)), false);
});

test("reserva de linha: sem a tabela de conferência com extrato, não faz nada", async () => {
  const db = fakeDb([]);
  const result = await ensureStatementLineClaimsTable(db.deps);
  assert.deepEqual(result, { status: "skipped", reason: "checks_table_missing" });
  assert.equal(db.queries.length, 0);
});

test("reserva de linha: erro no banco não derruba a subida, só registra no log", async () => {
  const db = fakeDb(["whatsapp_proof_statement_checks"], { failOn: /CREATE TABLE/ });
  const result = await ensureStatementLineClaimsTable(db.deps);
  assert.equal(result.status, "failed");
  assert.ok(db.logs.some((line) => line.includes("segue desligado")));

  const broken = await ensureStatementLineClaimsTable({
    query: async () => [],
    tableExists: async () => { throw new Error("conexão caiu"); },
    log: () => undefined,
  });
  assert.equal(broken.status, "failed");
});

test("tabela dos pedidos da Ka: cria só se faltar e nunca lança", async () => {
  const { ensureExternalProofOrdersTable, CREATE_EXTERNAL_PROOF_ORDERS_SQL } = await import("./whatsapp-statement-schema");
  const ran: string[] = [];
  const created = await ensureExternalProofOrdersTable({
    query: async (sqlText) => { ran.push(sqlText); return [{ affectedRows: 0 }]; },
    tableExists: async () => false,
    log: () => undefined,
  });
  assert.deepEqual(created, { status: "ready", created: true });
  assert.deepEqual(ran, [CREATE_EXTERNAL_PROOF_ORDERS_SQL]);
  assert.match(CREATE_EXTERNAL_PROOF_ORDERS_SQL, /CREATE TABLE IF NOT EXISTS whatsapp_proof_external_orders/);
  assert.doesNotMatch(CREATE_EXTERNAL_PROOF_ORDERS_SQL, /\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b|\bDROP\b|\bALTER\b/i);

  const existing = await ensureExternalProofOrdersTable({
    query: async () => { throw new Error("não devia rodar"); },
    tableExists: async () => true,
    log: () => undefined,
  });
  assert.deepEqual(existing, { status: "ready", created: false });

  const failed = await ensureExternalProofOrdersTable({
    query: async () => { throw new Error("sem permissão"); },
    tableExists: async () => false,
    log: () => undefined,
  });
  assert.deepEqual(failed, { status: "failed", error: "sem permissão" });
});
