import assert from "node:assert/strict";
import test from "node:test";
import { adminProofDataError, ADMIN_PROOF_MAX_BYTES } from "./admin-proof-data";
import { acceptedPublicSellerCode } from "./public-seller-code";

test("comprovante aceita png jpeg webp e pdf e recusa o resto", () => {
  const png = `data:image/png;base64,${Buffer.from("png").toString("base64")}`;
  const jpeg = `data:image/jpeg;base64,${Buffer.from("jpg").toString("base64")}`;
  const webp = `data:image/webp;base64,${Buffer.from("webp").toString("base64")}`;
  const pdf = `data:application/pdf;base64,${Buffer.from("%PDF").toString("base64")}`;
  assert.equal(adminProofDataError(png), null);
  assert.equal(adminProofDataError(jpeg), null);
  assert.equal(adminProofDataError(webp), null);
  assert.equal(adminProofDataError(pdf), null);
  assert.match(adminProofDataError("data:image/gif;base64,R0lG") || "", /JPG/);
  assert.match(adminProofDataError("data:image/heic;base64,AAAA") || "", /JPG/);
  assert.match(adminProofDataError("data:image/jpeg;base64,YQ=") || "", /inválido/);
  const huge = Buffer.alloc(ADMIN_PROOF_MAX_BYTES + 1, 1).toString("base64");
  assert.match(adminProofDataError(`data:image/jpeg;base64,${huge}`) || "", /5MB/);
});

test("cobrança pública ignora sellerCode que não é vendedor", () => {
  assert.equal(acceptedPublicSellerCode("Ana", ["ana", "bia"]), "ana");
  assert.equal(acceptedPublicSellerCode("fantasma", ["ana"]), null);
  assert.equal(acceptedPublicSellerCode("", ["ana"]), null);
});
