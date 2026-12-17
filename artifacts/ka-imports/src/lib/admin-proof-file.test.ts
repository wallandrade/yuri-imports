import assert from "node:assert/strict";
import test from "node:test";
import { adminProofDataError } from "./admin-proof-file";

test("o painel só considera comprovante png jpeg webp ou pdf", () => {
  assert.equal(adminProofDataError("data:image/jpeg;base64,YQ=="), null);
  assert.equal(adminProofDataError("data:application/pdf;base64,YQ=="), null);
  assert.match(adminProofDataError("data:image/gif;base64,YQ==") || "", /JPG/);
  assert.match(adminProofDataError("data:image/heic;base64,YQ==") || "", /JPG/);
});
