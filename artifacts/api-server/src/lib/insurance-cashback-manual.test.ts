import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

test("cashback do seguro nao cai sozinho na entrega nem no login", () => {
  const envioecom = readFileSync(path.join(srcRoot, "routes/envioecom.ts"), "utf8");
  assert.equal(envioecom.includes("grantInsuranceCashbackIfEligible"), false);
  const claim = readFileSync(path.join(here, "claim-guest-orders.ts"), "utf8");
  assert.equal(claim.includes("grantInsuranceCashbackIfEligible"), false);
  assert.equal(claim.includes("applyStoreCredit"), false);
});

test("so a rota do admin libera o cashback do seguro", () => {
  const callers = sourceFiles(srcRoot)
    .filter((file) => !file.endsWith(path.join("lib", "insurance-claims.ts")))
    .filter((file) => /grantInsuranceCashbackIfEligible\s*\(/.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(srcRoot, file).split(path.sep).join("/"));
  assert.deepEqual(callers, ["routes/insurance.ts"]);

  const route = readFileSync(path.join(srcRoot, "routes/insurance.ts"), "utf8");
  const adminStart = route.indexOf('router.post("/admin/orders/:id/insurance-claim", requireAdminAuth');
  assert.ok(adminStart > 0);
  const call = route.indexOf("grantInsuranceCashbackIfEligible(order)");
  assert.ok(call > adminStart, "a chamada fica dentro da rota do admin");
  assert.equal(route.indexOf("grantInsuranceCashbackIfEligible(order)", call + 1), -1);
  const customerRoute = route.slice(
    route.indexOf('router.post("/me/orders/:id/insurance-claim"'),
    route.indexOf('router.get("/admin/store-credits"'),
  );
  assert.equal(customerRoute.includes("grant_cashback"), false);
});
