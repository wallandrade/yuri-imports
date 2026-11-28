import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decidePreconfirm } from "./payment-preconfirm-logic";
import {
  PAYMENT_PROOF_MAX_BYTES,
  inspectPaymentProof,
  openPaymentProof,
  openSealedPaymentProof,
  orderProofFromPreconfirm,
  paymentProofReadSecrets,
  paymentProofSecretFromEnv,
  warnPaymentProofSecretAtBoot,
  paymentProofSendAccess,
  paymentProofViewAccess,
  persistPaymentProof,
  preconfirmProofPath,
  proofResponseHeaders,
  sealPaymentProof,
  type ProofBlobStore,
} from "./payment-proof";
import { sellerStaffMayAccess } from "./seller-staff-access";

const here = path.dirname(fileURLToPath(import.meta.url));
const SECRET = "teste-comprovante-chave-32chars!!";
const R2_SECRET = "chave-antiga-do-r2-com-32-chars!!";

function dataUrl(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

function jpeg(extra = 4): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(extra, 1)]);
}

function png(): Buffer {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
}

function pdf(): Buffer {
  return Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n");
}

function memoryStore(): { store: ProofBlobStore; files: Map<string, Buffer> } {
  const files = new Map<string, Buffer>();
  return {
    files,
    store: {
      async put(key, body) {
        files.set(key, Buffer.from(body));
      },
      async get(key) {
        const found = files.get(key);
        return found ? Buffer.from(found) : null;
      },
    },
  };
}

function proofApp(store: ProofBlobStore) {
  const api = express();
  api.use(express.json({ limit: "15mb" }));
  const proofs = new Map<string, string>();
  const orderStatus = new Map<string, string>();

  api.use((req, res, next) => {
    const role = String(req.header("x-test-role") || "");
    const authenticated = role === "primary" || role === "vendedora" || role === "admin";
    if (req.method === "GET" && req.path.endsWith("/proof")) {
      if (role === "vendedora" && !sellerStaffMayAccess(req.method, req.path)) {
        res.status(403).json({ error: "FORBIDDEN", message: "Sem permissão para esta ação." });
        return;
      }
      const access = paymentProofViewAccess({
        authenticated,
      });
      if (!access.ok) {
        res.status(access.status).json({ error: access.error, message: access.message });
        return;
      }
    }
    if (req.method === "POST" && /\/payment-preconfirm$/.test(req.path)) {
      const access = paymentProofSendAccess({ authenticated, role });
      if (!access.ok) {
        res.status(access.status).json({ error: access.error, message: access.message });
        return;
      }
    }
    (req as express.Request & { testRole?: string }).testRole = role;
    next();
  });

  api.post("/admin/orders/:id/payment-preconfirm", async (req, res) => {
    const orderId = String(req.params.id);
    const status = orderStatus.get(orderId) || "pending";
    const decision = decidePreconfirm({ orderStatus: status, pendingExists: proofs.has(orderId) });
    if (!decision.ok) {
      res.status(409).json({ error: decision.error, message: decision.message, orderStatus: status });
      return;
    }
    const raw = String((req.body as { proofUrl?: string } | undefined)?.proofUrl || "");
    let reference = "";
    if (raw) {
      const saved = await persistPaymentProof({ orderId, raw, secret: SECRET, store });
      if (!saved.ok) {
        res.status(saved.status).json({ error: saved.error, message: saved.message, orderStatus: status });
        return;
      }
      assert.equal(saved.orderStatusUnchanged, true);
      assert.equal(/^https?:\/\//i.test(saved.reference), false);
      reference = saved.reference;
    }
    proofs.set(orderId, reference);
    res.status(201).json({
      ok: true,
      orderId,
      orderStatus: decision.orderStatusAfter,
      hasProof: Boolean(reference),
      proofPath: reference ? preconfirmProofPath(orderId) : null,
    });
  });

  api.get("/admin/orders/:id/payment-preconfirm/proof", async (req, res) => {
    const reference = proofs.get(String(req.params.id)) || "";
    const opened = await openPaymentProof({ reference, secret: SECRET, store });
    if (!opened.ok) {
      res.status(opened.status).json({ error: opened.error, message: opened.message });
      return;
    }
    const headers = proofResponseHeaders(opened.mime, opened.filename);
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    res.status(200).end(opened.body);
  });

  return { api, proofs, orderStatus };
}

async function withServer(store: ProofBlobStore, run: (base: string, proofs: Map<string, string>) => Promise<void>) {
  const built = proofApp(store);
  const server = http.createServer(built.api);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}`, built.proofs);
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
}

test("aceita JPG, PNG e PDF e recusa tipo inválido, vazio e link", () => {
  const image = inspectPaymentProof(dataUrl("image/jpeg", jpeg()));
  assert.equal(image.ok, true);
  if (!image.ok) return;
  assert.equal(image.mime, "image/jpeg");

  const photo = inspectPaymentProof(dataUrl("image/jpg", jpeg()));
  assert.equal(photo.ok, true);

  const sheet = inspectPaymentProof(dataUrl("application/pdf", pdf()));
  assert.equal(sheet.ok, true);
  if (!sheet.ok) return;
  assert.equal(sheet.mime, "application/pdf");

  const picture = inspectPaymentProof(dataUrl("image/png", png()));
  assert.equal(picture.ok, true);

  const text = inspectPaymentProof(dataUrl("text/plain", Buffer.from("nao e comprovante")));
  assert.equal(text.ok, false);
  if (text.ok) return;
  assert.equal(text.error, "INVALID_TYPE");
  assert.equal(text.status, 400);

  const disguised = inspectPaymentProof(dataUrl("image/jpeg", Buffer.from("<?php echo 1;")));
  assert.equal(disguised.ok, false);
  if (disguised.ok) return;
  assert.equal(disguised.error, "INVALID_TYPE");

  const mismatch = inspectPaymentProof(dataUrl("image/png", jpeg()));
  assert.equal(mismatch.ok, false);

  const empty = inspectPaymentProof("");
  assert.equal(empty.ok, false);
  if (empty.ok) return;
  assert.equal(empty.error, "EMPTY");

  const link = inspectPaymentProof("https://cdn.example/comprovante.jpg");
  assert.equal(link.ok, false);
  if (link.ok) return;
  assert.equal(link.error, "INVALID_INPUT");
});

test("recusa arquivo maior que 8 MB", () => {
  const huge = `data:image/jpeg;base64,${"A".repeat(12_000_000)}`;
  const byLength = inspectPaymentProof(huge);
  assert.equal(byLength.ok, false);
  if (byLength.ok) return;
  assert.equal(byLength.error, "TOO_LARGE");

  const bytes = jpeg(PAYMENT_PROOF_MAX_BYTES);
  const byBytes = inspectPaymentProof(dataUrl("image/jpeg", bytes));
  assert.equal(byBytes.ok, false);
  if (byBytes.ok) return;
  assert.equal(byBytes.error, "TOO_LARGE");
});

test("grava o comprovante cifrado, ligado ao pedido, sem URL pública", async () => {
  const kept = memoryStore();
  const file = jpeg(32);
  const saved = await persistPaymentProof({
    orderId: "pedido/1",
    raw: dataUrl("image/jpeg", file),
    secret: SECRET,
    store: kept.store,
    randomId: "ab".repeat(16),
  });
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  assert.equal(saved.orderStatusUnchanged, true);
  assert.equal(saved.reference.startsWith("r2:uploads/payment-proofs/pedido1/"), true);
  assert.equal(saved.reference.includes("http"), false);
  assert.equal(kept.files.size, 1);
  const stored = [...kept.files.values()][0];
  assert.equal(stored.includes(file), false);

  const opened = await openPaymentProof({ reference: saved.reference, secret: SECRET, store: kept.store });
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  assert.equal(opened.mime, "image/jpeg");
  assert.deepEqual(opened.body, file);
  assert.equal(proofResponseHeaders(opened.mime, opened.filename)["Cache-Control"], "private, no-store");

  const flipped = Buffer.from(stored);
  flipped[flipped.length - 1] ^= 0xff;
  const key = [...kept.files.keys()][0];
  await kept.store.put(key, flipped);
  const broken = await openPaymentProof({ reference: saved.reference, secret: SECRET, store: kept.store });
  assert.equal(broken.ok, false);
});

test("comprovante antigo em data URL ainda abre e não vai para a coluna pública do pedido", async () => {
  const legacy = dataUrl("application/pdf", pdf());
  const opened = await openPaymentProof({ reference: legacy, secret: "", store: null });
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  assert.equal(opened.mime, "application/pdf");
  assert.equal(orderProofFromPreconfirm(legacy), null);
  assert.equal(orderProofFromPreconfirm("r2:uploads/payment-proofs/pedido/aa.bin|image/jpeg"), null);
  assert.equal(orderProofFromPreconfirm("https://cdn.example/payment-proofs/a.jpg"), null);
  assert.equal(orderProofFromPreconfirm("https://cdn.example/nota.jpg"), "https://cdn.example/nota.jpg");
});

test("upload e visualização: vendedora envia, admin vê, e os acessos errados caem", async () => {
  const kept = memoryStore();
  const file = jpeg(8);
  await withServer(kept.store, async (base) => {
    const stranger = await fetch(`${base}/admin/orders/ped-9/payment-preconfirm/proof`);
    assert.equal(stranger.status, 401);

    const anonymousSend = await fetch(`${base}/admin/orders/ped-9/payment-preconfirm`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ proofUrl: dataUrl("image/jpeg", file) }),
    });
    assert.equal(anonymousSend.status, 401);

    const customer = await fetch(`${base}/admin/orders/ped-9/payment-preconfirm/proof`, {
      headers: { "x-test-role": "cliente" },
    });
    assert.equal(customer.status, 401);

    const otherAdmin = await fetch(`${base}/admin/orders/ped-9/payment-preconfirm`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-role": "admin" },
      body: JSON.stringify({ proofUrl: dataUrl("image/jpeg", file) }),
    });
    assert.equal(otherAdmin.status, 403);

    const invalid = await fetch(`${base}/admin/orders/ped-9/payment-preconfirm`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-role": "vendedora" },
      body: JSON.stringify({ proofUrl: dataUrl("text/html", Buffer.from("<html></html>")) }),
    });
    assert.equal(invalid.status, 400);
    const invalidBody = await invalid.json() as { error?: string };
    assert.equal(invalidBody.error, "INVALID_TYPE");

    const created = await fetch(`${base}/admin/orders/ped-9/payment-preconfirm`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-role": "vendedora" },
      body: JSON.stringify({ proofUrl: dataUrl("image/jpeg", file) }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json() as { orderStatus?: string; proofPath?: string; hasProof?: boolean };
    assert.equal(createdBody.orderStatus, "pending");
    assert.equal(createdBody.hasProof, true);
    assert.equal(createdBody.proofPath, "/api/admin/orders/ped-9/payment-preconfirm/proof");
    assert.equal(JSON.stringify(createdBody).includes("base64"), false);
    assert.equal(JSON.stringify(createdBody).includes("http"), false);

    const pre = decidePreconfirm({ orderStatus: "pending", pendingExists: false });
    assert.equal(pre.ok, true);
    if (!pre.ok) return;
    assert.equal(pre.orderStatusAfter, "pending");
    assert.deepEqual([...pre.sideEffects], []);

    const seen = await fetch(`${base}/admin/orders/ped-9/payment-preconfirm/proof`, {
      headers: { "x-test-role": "primary" },
    });
    assert.equal(seen.status, 200);
    assert.equal(seen.headers.get("content-type"), "image/jpeg");
    assert.equal(seen.headers.get("cache-control"), "private, no-store");
    assert.equal(seen.headers.get("x-content-type-options"), "nosniff");
    const body = Buffer.from(await seen.arrayBuffer());
    assert.deepEqual(body, file);

    const sellerSees = await fetch(`${base}/admin/orders/ped-9/payment-preconfirm/proof`, {
      headers: { "x-test-role": "vendedora" },
    });
    assert.equal(sellerSees.status, 200);
    await sellerSees.arrayBuffer();
    const staffSees = await fetch(`${base}/admin/orders/ped-9/payment-preconfirm/proof`, {
      headers: { "x-test-role": "admin" },
    });
    assert.equal(staffSees.status, 200);
    await staffSees.arrayBuffer();
  });
});

test("secret ausente ou curto recusa o upload e o novo não usa a chave do R2", async () => {
  assert.equal(paymentProofSecretFromEnv({}), "");
  assert.equal(paymentProofSecretFromEnv({ PAYMENT_PROOF_SECRET: "curta", CLOUDFLARE_R2_SECRET_ACCESS_KEY: R2_SECRET }), "");
  assert.equal(paymentProofSecretFromEnv({ CLOUDFLARE_R2_SECRET_ACCESS_KEY: R2_SECRET }), "");
  assert.equal(paymentProofSecretFromEnv({ PAYMENT_PROOF_SECRET: SECRET, CLOUDFLARE_R2_SECRET_ACCESS_KEY: R2_SECRET }), SECRET);
  assert.deepEqual(paymentProofReadSecrets({ PAYMENT_PROOF_SECRET: SECRET, CLOUDFLARE_R2_SECRET_ACCESS_KEY: R2_SECRET }), [SECRET, R2_SECRET]);

  const kept = memoryStore();
  const file = jpeg();
  const missing = await persistPaymentProof({ orderId: "p", raw: dataUrl("image/jpeg", file), secret: "", store: kept.store });
  assert.equal(missing.ok, false);
  if (missing.ok) return;
  assert.equal(missing.status, 503);
  assert.equal(missing.message.includes("CLOUDFLARE"), false);
  assert.equal(missing.message.includes(R2_SECRET), false);
  const short = await persistPaymentProof({
    orderId: "p",
    raw: dataUrl("image/jpeg", file),
    secret: "1234567890123456789012345678901",
    store: kept.store,
  });
  assert.equal(short.ok, false);
  assert.equal(kept.files.size, 0);

  const saved = await persistPaymentProof({
    orderId: "p",
    raw: dataUrl("image/jpeg", file),
    secret: paymentProofSecretFromEnv({ PAYMENT_PROOF_SECRET: SECRET, CLOUDFLARE_R2_SECRET_ACCESS_KEY: R2_SECRET }),
    store: kept.store,
  });
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  const onlyR2 = await openPaymentProof({ reference: saved.reference, secret: R2_SECRET, store: kept.store });
  assert.equal(onlyR2.ok, false);
  const withOwn = await openPaymentProof({ reference: saved.reference, secret: SECRET, store: kept.store });
  assert.equal(withOwn.ok, true);
});

test("chave igual à do R2 é recusada para cifrar", async () => {
  const same = "a".repeat(32);
  const env = { PAYMENT_PROOF_SECRET: same, CLOUDFLARE_R2_SECRET_ACCESS_KEY: same };
  assert.equal(paymentProofSecretFromEnv(env), "");
  assert.deepEqual(paymentProofReadSecrets(env), [same]);
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((item) => String(item)).join(" "));
  };
  try {
    warnPaymentProofSecretAtBoot(env);
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.some((line) => line.includes(same)), false);
  assert.equal(warnings.length > 0, true);

  const kept = memoryStore();
  const refused = await persistPaymentProof({
    orderId: "p",
    raw: dataUrl("image/jpeg", jpeg()),
    secret: same,
    legacySecret: same,
    store: kept.store,
  });
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.status, 503);
  assert.equal(refused.message, "Não foi possível guardar o comprovante.");
  assert.equal(refused.message.includes(same), false);
  assert.equal(kept.files.size, 0);
});

test("chave igual à do R2 com espaços em volta é recusada", async () => {
  const same = "b".repeat(32);
  const env = {
    PAYMENT_PROOF_SECRET: `  ${same}  `,
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: `\n${same}\n`,
  };
  assert.equal(paymentProofSecretFromEnv(env), "");
  const kept = memoryStore();
  const refused = await persistPaymentProof({
    orderId: "p",
    raw: dataUrl("image/jpeg", jpeg()),
    secret: `  ${same}  `,
    legacySecret: ` ${same} `,
    store: kept.store,
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.message, "Não foi possível guardar o comprovante.");
  assert.equal(kept.files.size, 0);
});

test("chave de 32 caracteres que fica curta depois do trim é recusada", async () => {
  const padded = `  ${"c".repeat(28)}  `;
  assert.equal(padded.length, 32);
  assert.equal(padded.trim().length < 32, true);
  assert.equal(paymentProofSecretFromEnv({ PAYMENT_PROOF_SECRET: padded }), "");
  const kept = memoryStore();
  const refused = await persistPaymentProof({
    orderId: "p",
    raw: dataUrl("image/jpeg", jpeg()),
    secret: padded,
    store: kept.store,
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.message, "Não foi possível guardar o comprovante.");
  assert.equal(kept.files.size, 0);
});

test("comprovante antigo cifrado com a chave do R2 ainda abre", async () => {
  const file = jpeg(8);
  const sealed = sealPaymentProof(file, "image/jpeg", R2_SECRET);
  const reference = `enc:${sealed.toString("base64")}|image/jpeg`;
  const opened = await openPaymentProof({
    reference,
    secret: paymentProofReadSecrets({ PAYMENT_PROOF_SECRET: SECRET, CLOUDFLARE_R2_SECRET_ACCESS_KEY: R2_SECRET }),
    store: null,
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  assert.deepEqual(opened.body, file);
  assert.equal(openSealedPaymentProof(sealPaymentProof(file, "image/jpeg", SECRET), R2_SECRET), null);
});

test("a rota real não publica o comprovante e não marca pago na pré-confirmação", () => {
  const route = readFileSync(path.join(here, "../routes/payment-preconfirm.ts"), "utf8");
  const proofLib = readFileSync(path.join(here, "payment-proof.ts"), "utf8");
  assert.equal(route.includes("persistPaymentProof"), true);
  assert.equal(route.includes("openPaymentProof"), true);
  assert.equal(route.includes("proofResponseHeaders"), true);
  assert.equal(proofLib.includes("private, no-store"), true);
  assert.equal(route.includes("R2_PUBLIC_BASE_URL"), false);
  assert.equal(proofLib.includes("R2_PUBLIC_BASE_URL"), false);
  assert.equal(route.includes("paymentProofViewAccess"), true);
  assert.equal(route.includes("paymentProofSendAccess"), true);
  const create = route.slice(
    route.indexOf('router.post("/admin/orders/:id/payment-preconfirm"'),
    route.indexOf("async function review"),
  );
  assert.equal(create.includes("status: \"paid\""), false);
  assert.equal(create.includes("runPaidSideEffects"), false);
});
