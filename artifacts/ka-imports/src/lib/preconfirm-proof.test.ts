import assert from "node:assert/strict";
import test from "node:test";
import { PRECONFIRM_PROOF_MAX_BYTES, PRECONFIRM_UPLOAD_MAX_CHARS, preconfirmProofClientError, preconfirmProofOpenPath, preconfirmProofPath, preconfirmProofPixelSize } from "./preconfirm-proof.ts";

test("o celular avisa tipo inválido e arquivo grande antes de enviar", () => {
  assert.equal(preconfirmProofClientError({ size: 1200, type: "image/jpeg" }), null);
  assert.equal(preconfirmProofClientError({ size: 1200, type: "application/pdf" }), null);
  assert.equal(preconfirmProofClientError({ size: 1200, type: "" }), null);
  assert.equal(preconfirmProofClientError({ size: 20, type: "text/html" }), "Use uma imagem JPG, PNG, WEBP ou GIF, ou um PDF.");
  assert.equal(preconfirmProofClientError({ size: 20, type: "image/heic" }), "Use uma imagem JPG, PNG, WEBP ou GIF, ou um PDF.");
  assert.equal(
    preconfirmProofClientError({ size: PRECONFIRM_PROOF_MAX_BYTES + 1, type: "image/jpeg" }),
    "Comprovante grande demais. O máximo é 8 MB.",
  );
  assert.equal(preconfirmProofClientError({ size: 0, type: "image/png" }), "Arquivo vazio.");
  assert.equal(preconfirmProofClientError(null), "Arquivo vazio.");
});

test("a foto do comprovante cabe no envio da Vercel", () => {
  assert.equal(preconfirmProofPixelSize(4000, 3000, 1600).width, 1600);
  assert.equal(preconfirmProofPixelSize(4000, 3000, 1600).height, 1200);
  assert.deepEqual(preconfirmProofPixelSize(800, 600, 1600), { width: 800, height: 600 });
  assert.ok(PRECONFIRM_UPLOAD_MAX_CHARS < 4_000_000);
});

test("o comprovante abre na rota autenticada do pedido", () => {
  assert.equal(preconfirmProofPath("pedido 1"), "/api/admin/orders/pedido%201/payment-preconfirm/proof");
  assert.equal(
    preconfirmProofOpenPath({ orderId: "abc", hasProof: true }),
    "/api/admin/orders/abc/payment-preconfirm/proof",
  );
  assert.equal(
    preconfirmProofOpenPath({ orderId: "abc", proofPath: "https://cdn.example/secreto.jpg", hasProof: true }),
    "/api/admin/orders/abc/payment-preconfirm/proof",
  );
  assert.equal(preconfirmProofOpenPath({ orderId: "abc", hasProof: false, proofPath: null }), null);
});
