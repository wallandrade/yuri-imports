import assert from "node:assert/strict";
import test from "node:test";

import { isoFromDb, statementPostedDay, statementPostedTime } from "./payment-hold-dates";

test("dia do extrato: só AAAA-MM-DD passa", () => {
  assert.equal(statementPostedDay("2026-12-23"), "2026-12-23");
  assert.equal(statementPostedDay(" 2026-12-23 "), "2026-12-23");
  assert.equal(statementPostedDay(null), null);
  assert.equal(statementPostedDay(""), null);
  assert.equal(statementPostedDay("23/12/2026"), null);
  assert.equal(statementPostedDay("2026-12-23 10:00"), null);
});

test("hora do extrato: só HH:MM válida passa", () => {
  assert.equal(statementPostedTime("14:05"), "14:05");
  assert.equal(statementPostedTime("00:00"), "00:00");
  assert.equal(statementPostedTime(null), null);
  assert.equal(statementPostedTime("24:00"), null);
  assert.equal(statementPostedTime("9:05"), null);
  assert.equal(statementPostedTime("<b>"), null);
});

test("data do pedido em ISO", () => {
  assert.equal(isoFromDb(new Date("2026-12-23T15:04:00.000Z")), "2026-12-23T15:04:00.000Z");
  assert.equal(isoFromDb("2026-12-23T15:04:00.000Z"), "2026-12-23T15:04:00.000Z");
  assert.equal(isoFromDb(null), null);
  assert.equal(isoFromDb(""), null);
  assert.equal(isoFromDb("não é data"), null);
  assert.equal(isoFromDb(new Date("x")), null);
});
