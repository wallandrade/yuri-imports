import assert from "node:assert/strict";
import test from "node:test";

import { pixPaymentView } from "./pix-payment-view";

test("antes de copiar: QR e código aparecem, sem painel de espera", () => {
  assert.deepEqual(pixPaymentView({ waitingAfterCopy: false, showCodeAgain: false, depositFound: false }), { hideCode: false, showWaitingPanel: false });
});

test("depois de copiar: Aguardando pagamento, código escondido", () => {
  assert.deepEqual(pixPaymentView({ waitingAfterCopy: true, showCodeAgain: false, depositFound: false }), { hideCode: true, showWaitingPanel: true });
});

test("Ver código Pix novamente: volta o QR e o código", () => {
  assert.deepEqual(pixPaymentView({ waitingAfterCopy: true, showCodeAgain: true, depositFound: false }), { hideCode: false, showWaitingPanel: false });
});

test("Pix recebido toma o lugar do Aguardando pagamento", () => {
  assert.deepEqual(pixPaymentView({ waitingAfterCopy: true, showCodeAgain: false, depositFound: true }), { hideCode: true, showWaitingPanel: false });
  assert.deepEqual(pixPaymentView({ waitingAfterCopy: false, showCodeAgain: false, depositFound: true }), { hideCode: true, showWaitingPanel: false });
  assert.deepEqual(pixPaymentView({ waitingAfterCopy: false, showCodeAgain: true, depositFound: true }), { hideCode: false, showWaitingPanel: false });
});
