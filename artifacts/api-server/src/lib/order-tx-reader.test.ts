import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function balanceTx() {
  return {
    async execute() {
      return [[{ balance: "12.50" }], []];
    },
  };
}

function accountTx() {
  return {
    select() {
      return {
        from: () => ({
          where: () => ({
            limit: async () => [{ id: "user-1", email: "a@b.com" }],
          }),
        }),
      };
    },
  };
}

test("dois créditos concorrentes ficam os dois no saldo", async () => {
  process.env.DATABASE_URL ||= "mysql://root:root@127.0.0.1:1/none";
  const credits = await import("./store-credits");
  let balance = 0;
  balance = credits.walletDeltaApplied(balance, 15)!.balance;
  const both = credits.walletDeltaApplied(balance, 20);
  assert.equal(both?.balance, 35);
  assert.equal(both?.applied, 20);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(path.join(here, "store-credits.ts"), "utf8");
  assert.match(source, /balance = balance \+/);
  assert.equal(source.includes("balance: next.toFixed"), false);
});

test("saldo e conta dentro da transação usam o tx", async () => {
  process.env.DATABASE_URL ||= "mysql://root:root@127.0.0.1:1/none";
  const credits = await import("./store-credits");
  const surplus = await import("./order-edit-surplus");
  const balance = await credits.getStoreCreditBalance("user-1", balanceTx() as never);
  assert.equal(balance, 12.5);
  const userId = await surplus.resolveCustomerUserIdForOrder({
    userId: null,
    clientEmail: "a@b.com",
  }, accountTx() as never);
  assert.equal(userId, "user-1");
});

test("abate e edição passam o tx para saldo e conta", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const debit = readFileSync(path.join(here, "order-store-credit.ts"), "utf8");
  const debitFn = debit.slice(debit.indexOf("export async function debitStoreCreditForOrder"));
  assert.match(debitFn, /getStoreCreditBalance\(input\.userId, input\.tx\)/);
  const surplus = readFileSync(path.join(here, "order-edit-surplus.ts"), "utf8");
  assert.match(surplus, /resolveCustomerUserIdForOrder\(order, order\.tx\)/);
  const route = readFileSync(path.join(here, "../routes/orders.ts"), "utf8");
  assert.match(route, /lockOrderForWallet\(tx, id\)/);
});
