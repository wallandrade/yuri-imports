import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyLimitedEditLines,
  planOrderEditSurplusDisposition,
  resolveOrderEditContactWrite,
  resolveOrderEditDiscount,
} from "./order-edit-surplus-policy";

/**
 * O PATCH real chama estas funções e devolve o status delas.
 * O teste bate na mesma decisão, com o corpo que o vendedor limitado mandaria.
 */
function limitedEditApp(storedOrder: {
  products: unknown;
  clientEmail: string;
  clientDocument: string;
  discountAmount: number;
  paidAmount: number;
  total: number;
}) {
  const api = express();
  api.use(express.json());
  api.patch("/admin/orders/:id/edit", (req, res) => {
    const isPrimary = req.header("x-test-role") === "primary";
    const body = req.body as {
      products?: Array<{ id?: unknown; name?: unknown; price?: unknown; image?: unknown; selectedVariants?: unknown; lineDiscount?: unknown }>;
      clientEmail?: string;
      clientDocument?: string;
      discountAmount?: number;
      catalogIds?: string[];
    };
    const incoming = Array.isArray(body.products) ? body.products : [];
    if (!isPrimary) {
      const lines = classifyLimitedEditLines({
        storedProducts: storedOrder.products,
        incoming,
        catalogIds: new Set(body.catalogIds || []),
      });
      if (!lines.ok) {
        res.status(lines.status).json({ error: lines.error, message: lines.message });
        return;
      }
      const discount = resolveOrderEditDiscount({
        isPrimary: false,
        bodyDiscountPresent: body.discountAmount !== undefined,
        bodyDiscount: body.discountAmount,
        storedDiscount: storedOrder.discountAmount,
      });
      const contact = resolveOrderEditContactWrite({
        isPrimary: false,
        bodyEmailPresent: body.clientEmail !== undefined,
        bodyDocumentPresent: body.clientDocument !== undefined,
        bodyEmail: body.clientEmail,
        bodyDocument: body.clientDocument,
        storedEmail: storedOrder.clientEmail,
        storedDocument: storedOrder.clientDocument,
      });
      const priced = lines.lines.map((line, index) => {
        if (line.source === "stored") return { ...line, quantity: 1 };
        return { source: "catalog" as const, id: String(incoming[index]?.id || ""), quantity: 1 };
      });
      const subtotal = priced.reduce((sum, line) => sum + (line.source === "stored" ? line.price : 100), 0);
      const total = Math.max(0, subtotal - discount);
      const surplus = planOrderEditSurplusDisposition({
        newTotal: total,
        paidAmount: storedOrder.paidAmount,
        storeCreditFromEdit: 0,
        storeCreditWithheldFromEdit: 0,
        storeCreditUsed: 0,
        status: "paid",
        total: storedOrder.total,
        legacyCoveredTotal: storedOrder.total,
        skipWallet: false,
      });
      res.json({
        ok: true,
        products: priced,
        discountAmount: discount,
        clientEmail: contact.writeEmail === undefined ? storedOrder.clientEmail : contact.writeEmail,
        clientDocument: contact.writeDocument === undefined ? storedOrder.clientDocument : contact.writeDocument,
        walletCredited: surplus.walletCredit,
      });
      return;
    }
    res.json({ ok: true, primary: true });
  });
  return api;
}

function listen(app: ReturnType<typeof express>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

const stored = {
  products: [
    {
      id: "fora",
      name: "Produto antigo",
      price: 180,
      image: "https://loja.example/antigo.jpg",
      selectedVariants: [{ groupName: "Dose", option: "5mg" }],
    },
    { id: "catalogo", name: "No catálogo", price: 90, image: "https://loja.example/cat.jpg" },
  ],
  clientEmail: "cliente@loja.com",
  clientDocument: "12345678901",
  discountAmount: 0,
  paidAmount: 270,
  total: 270,
};

test("vendedor limitado: id inventado com preço baixo responde 400", async () => {
  const app = limitedEditApp(stored);
  const server = await listen(app);
  try {
    const res = await fetch(`${server.url}/admin/orders/ped-1/edit`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-role": "limited" },
      body: JSON.stringify({
        products: [{ id: "inventado", name: "Quase de graça", price: 0.01, quantity: 1, image: "https://evil.example/x.jpg" }],
        clientEmail: "vendedor@loja.com",
        clientDocument: "98765432100",
        discountAmount: 200,
        catalogIds: ["catalogo"],
      }),
    });
    const body = await res.json() as { error?: string };
    assert.equal(res.status, 400);
    assert.equal(body.error, "UNKNOWN_PRODUCT");
  } finally {
    await server.close();
  }
});

test("vendedor limitado: linha fora do catálogo fica com o preço gravado", async () => {
  const app = limitedEditApp(stored);
  const server = await listen(app);
  try {
    const res = await fetch(`${server.url}/admin/orders/ped-1/edit`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-role": "limited" },
      body: JSON.stringify({
        products: [{
          id: "fora",
          name: "Nome do corpo",
          price: 0.01,
          quantity: 1,
          image: "https://evil.example/x.jpg",
          selectedVariants: [{ groupName: "Dose", option: "5mg" }],
          lineDiscount: 170,
        }],
        clientEmail: "vendedor@loja.com",
        clientDocument: "98765432100",
        discountAmount: 100,
        catalogIds: [],
      }),
    });
    const body = await res.json() as {
      products: Array<{ source: string; price?: number; name?: string; image?: string | null }>;
      discountAmount: number;
      clientEmail: string;
      clientDocument: string;
      walletCredited: number;
    };
    assert.equal(res.status, 200);
    assert.equal(body.products[0]?.price, 180);
    assert.equal(body.products[0]?.name, "Produto antigo");
    assert.equal(body.products[0]?.image, "https://loja.example/antigo.jpg");
    assert.equal(body.discountAmount, 0);
    assert.equal(body.clientEmail, "cliente@loja.com");
    assert.equal(body.clientDocument, "12345678901");
    assert.equal(body.walletCredited, 0);
  } finally {
    await server.close();
  }
});

test("tirar uma linha repetida não herda o preço da outra", () => {
  const samePrice = classifyLimitedEditLines({
    storedProducts: [
      { id: "fora", name: "Antigo", price: 180, image: "https://loja.example/a.jpg" },
      { id: "fora", name: "Antigo", price: 180, image: "https://loja.example/a.jpg" },
    ],
    incoming: [{ id: "fora", name: "Hack", price: 0.01 }],
    catalogIds: new Set<string>(),
  });
  assert.equal(samePrice.ok, true);
  if (!samePrice.ok) return;
  assert.equal(samePrice.lines[0]?.source, "stored");
  if (samePrice.lines[0]?.source !== "stored") return;
  assert.equal(samePrice.lines[0].price, 180);
  const samePriceOtherSnapshot = classifyLimitedEditLines({
    storedProducts: [
      { id: "fora", name: "Nome A", price: 180, image: "https://loja.example/a.jpg" },
      { id: "fora", name: "Nome B", price: 180, image: "https://loja.example/b.jpg" },
    ],
    incoming: [{ id: "fora", name: "Hack", price: 0.01, image: "https://evil.example/x.jpg" }],
    catalogIds: new Set<string>(),
  });
  assert.equal(samePriceOtherSnapshot.ok, true);
  if (!samePriceOtherSnapshot.ok) return;
  assert.equal(samePriceOtherSnapshot.lines[0]?.source === "stored" ? samePriceOtherSnapshot.lines[0].price : 0, 180);
  const different = classifyLimitedEditLines({
    storedProducts: [
      { id: "fora", name: "Primeira", price: 50 },
      { id: "fora", name: "Segunda", price: 200 },
    ],
    incoming: [{ id: "fora", name: "Segunda", price: 200 }],
    catalogIds: new Set<string>(),
  });
  assert.equal(different.ok, false);
  if (different.ok) return;
  assert.equal(different.status, 400);
  assert.equal(different.error, "AMBIGUOUS_LINE");
  const keptOrder = classifyLimitedEditLines({
    storedProducts: [
      { id: "fora", name: "Primeira", price: 50 },
      { id: "fora", name: "Segunda", price: 200 },
    ],
    incoming: [
      { id: "fora", price: 0.01 },
      { id: "fora", price: 0.01 },
    ],
    catalogIds: new Set<string>(),
  });
  assert.equal(keptOrder.ok, true);
  if (!keptOrder.ok) return;
  assert.equal(keptOrder.lines[0]?.source === "stored" ? keptOrder.lines[0].price : 0, 50);
  assert.equal(keptOrder.lines[1]?.source === "stored" ? keptOrder.lines[1].price : 0, 200);
});

test("produto esgotado continua no catálogo e não vira linha de preço do corpo", () => {
  const lines = classifyLimitedEditLines({
    storedProducts: [{ id: "esgotado", name: "Esgotado", price: 90 }],
    incoming: [{ id: "esgotado", name: "Hack", price: 0.01, selectedVariants: [] }],
    catalogIds: new Set(["esgotado"]),
  });
  assert.equal(lines.ok, true);
  if (!lines.ok) return;
  assert.equal(lines.lines[0]?.source, "catalog");
});

test("a rota de edição devolve 400 e não usa o preço do corpo para o limitado", () => {
  const source = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../routes/orders.ts"), "utf8");
  const start = source.indexOf('router.patch("/admin/orders/:id/edit"');
  const end = source.indexOf('router.post("/admin/orders/:id/surplus-return"');
  const route = source.slice(start, end);
  assert.ok(route.indexOf("classifyLimitedEditLines") < route.indexOf("resolveUnitPriceForQuantity"));
  assert.match(route, /res\.status\(limitedLines\.status\)/);
  assert.match(route, /storedOffCatalog\.price/);
  assert.match(route, /isPrimaryEditor\s*\?\s*Number\(item\?\.price\)/);
});

test("edição que baixa o total não credita a sobra", async () => {
  process.env.DATABASE_URL ||= "mysql://root:root@127.0.0.1:1/none";
  const surplus = planOrderEditSurplusDisposition({
    newTotal: 180,
    paidAmount: 270,
    storeCreditFromEdit: 0,
    status: "paid",
    total: 270,
    legacyCoveredTotal: 270,
    skipWallet: false,
  });
  assert.equal(surplus.walletCredit, 0);
  assert.ok(surplus.pendingIncrease > 0);
  const { creditOrderEditSurplus } = await import("./order-edit-surplus");
  const credit = await creditOrderEditSurplus({
    id: "ped-1",
    userId: null,
    clientEmail: "vendedor@loja.com",
    clientDocument: "98765432100",
    total: 180,
    paidAmount: 270,
    status: "paid",
    plan: surplus,
  });
  assert.equal(credit.credited, 0);
});
