import assert from "node:assert/strict";
import test from "node:test";

import {
  formatSaoPauloDateTime,
  formatStatementDateTime,
  heldPixGroupView,
  holdDateRows,
  kaProofStatementLine,
  orderStatusLabel,
  proofSenderName,
} from "./held-pix-card";

const groupMessage =
  "Comprovante recebido no grupo interno (WhatsApp) pro pedido #3373. Aguardando conferência e aprovação do Wallace. Hash abc123def456… Remetente: Beatriz (5511917082244). Mensagem: 3EB0ABC.";

test("hold do 2º pedido (PR 82) não muda: devolve null", () => {
  assert.equal(heldPixGroupView({ orderId: "o1", source: "pix", otherOrderNumber: "3360" }), null);
  assert.equal(heldPixGroupView({ orderId: "o1" }), null);
  assert.equal(heldPixGroupView({ orderId: "o1", source: null }), null);
});

test("comprovante do grupo aguardando pagamento: aguardando conferência", () => {
  const view = heldPixGroupView({
    orderId: "o1",
    source: "whatsapp_group",
    orderStatus: "awaiting_payment",
    message: groupMessage,
  });
  assert.ok(view);
  assert.equal(view.kind, "group_pending");
  assert.equal(view.headline, "Comprovante recebido no grupo, aguardando conferência.");
  assert.equal(view.buttonLabel, "Confirmar pagamento");
  assert.equal(view.senderName, "Beatriz");
  assert.equal(view.duplicateOf, null);
  assert.doesNotMatch(view.headline, /—/);
});

test("status pending também conta como aguardando", () => {
  const view = heldPixGroupView({ orderId: "o1", source: "whatsapp_group", orderStatus: "pending" });
  assert.equal(view?.kind, "group_pending");
});

test("comprovante repetido mostra o outro pedido", () => {
  const view = heldPixGroupView({
    orderId: "o1",
    source: "whatsapp_group",
    orderStatus: "awaiting_payment",
    otherOrderNumber: "3360",
    otherOrderId: "uuid-3360",
  });
  assert.equal(view?.kind, "group_duplicate");
  assert.equal(view?.duplicateOf, "#3360");
  assert.equal(view?.headline, "Comprovante repetido: a mesma imagem já foi usada no pedido #3360.");
  assert.equal(view?.buttonLabel, "Confirmar pagamento mesmo assim");
});

test("repetido com pedido da Ka diz Ka", () => {
  const view = heldPixGroupView({
    orderId: "o1",
    source: "whatsapp_group",
    otherOrderNumber: "812",
    otherOrderId: "ka:abc",
  });
  assert.equal(view?.duplicateOf, "Ka #812");
  assert.match(view?.headline ?? "", /no pedido Ka #812\./);
});

test("repetido sem número não mostra traço", () => {
  const view = heldPixGroupView({ orderId: "o1", source: "whatsapp_group", otherOrderId: "uuid-x" });
  assert.equal(view?.kind, "group_duplicate");
  assert.equal(view?.headline, "Comprovante repetido: a mesma imagem já foi usada em outro pedido.");
});

test("pedido cancelado: diz o status", () => {
  const view = heldPixGroupView({ orderId: "o1", source: "whatsapp_group", orderStatus: "cancelled" });
  assert.equal(view?.kind, "group_not_awaiting");
  assert.equal(view?.headline, "Comprovante recebido no grupo, mas este pedido está cancelado.");
  assert.equal(view?.buttonLabel, "Marcar como pago mesmo assim");
});

test("pedido já pago: diz já pago", () => {
  const view = heldPixGroupView({ orderId: "o1", source: "whatsapp_group", orderStatus: "paid" });
  assert.equal(view?.headline, "Comprovante recebido no grupo, mas este pedido já está pago.");
});

test("remetente some quando não tem nome", () => {
  assert.equal(proofSenderName("... Remetente: ? (5511). Mensagem: x."), null);
  assert.equal(proofSenderName(null), null);
  assert.equal(proofSenderName("Remetente: Ana Paula (5511999). Mensagem: 1."), "Ana Paula");
});

test("rótulo de status", () => {
  assert.equal(orderStatusLabel("awaiting_payment"), "aguardando pagamento");
  assert.equal(orderStatusLabel(""), "com status desconhecido");
  assert.equal(orderStatusLabel("weird"), "weird");
});

test("depois do extrato: casou diz que o extrato confirmou", () => {
  const view = heldPixGroupView({ orderId: "o1", source: "whatsapp_group", orderStatus: "awaiting_payment", statementStatus: "matched" });
  assert.equal(view?.kind, "group_pending");
  assert.equal(view?.headline, "O extrato confirmou o Pix deste pedido.");
  assert.equal(view?.buttonLabel, "Confirmar pagamento");
});

test("depois do extrato: conferência manual diz que não confirmou", () => {
  const view = heldPixGroupView({ orderId: "o1", source: "whatsapp_group", orderStatus: "pending", statementStatus: "needs_review" });
  assert.equal(view?.headline, "O extrato foi lido, mas não confirmou este Pix.");
});

test("repetido continua repetido mesmo com extrato", () => {
  const view = heldPixGroupView({ orderId: "o1", source: "whatsapp_group", otherOrderNumber: "3360", statementStatus: "matched" });
  assert.equal(view?.kind, "group_duplicate");
});

test("linha do aviso da Ka conforme o extrato", () => {
  assert.match(kaProofStatementLine("matched") ?? "", /painel da Ka/);
  assert.match(kaProofStatementLine("needs_review") ?? "", /não confirmou/);
  assert.equal(kaProofStatementLine(null), null);
  assert.equal(kaProofStatementLine("awaiting_statement"), null);
});

test("data do pedido no horário de São Paulo", () => {
  assert.equal(formatSaoPauloDateTime("2026-12-23T17:05:00.000Z"), "23/12/2026 às 14:05");
  // Meia-noite e pouco em UTC ainda é o dia anterior em São Paulo.
  assert.equal(formatSaoPauloDateTime("2026-12-24T01:30:00.000Z"), "23/12/2026 às 22:30");
  assert.equal(formatSaoPauloDateTime(null), null);
  assert.equal(formatSaoPauloDateTime(""), null);
  assert.equal(formatSaoPauloDateTime("não é data"), null);
});

test("data do Pix no extrato: como o banco mandou, sem fuso", () => {
  assert.equal(formatStatementDateTime("2026-12-23", "23:40"), "23/12/2026 às 23:40");
  assert.equal(formatStatementDateTime("2026-12-23", null), "23/12/2026");
  assert.equal(formatStatementDateTime("2026-12-23", "lixo"), "23/12/2026");
  assert.equal(formatStatementDateTime(null, "10:00"), null);
  assert.equal(formatStatementDateTime("23/12/2026", null), null);
});

test("comprovante do grupo confirmado pelo extrato: data do pedido e data do Pix", () => {
  assert.deepEqual(
    holdDateRows({
      source: "whatsapp_group",
      statementStatus: "matched",
      orderCreatedAt: "2026-12-22T13:00:00.000Z",
      statementPostedDate: "2026-12-22",
      statementPostedTime: null,
      createdAt: "2026-12-22T14:00:00.000Z",
    }),
    [
      { label: "Data do pedido", value: "22/12/2026 às 10:00" },
      { label: "Data do Pix (extrato)", value: "22/12/2026" },
    ],
  );
});

test("comprovante do grupo sem confirmação do extrato: só a data do pedido", () => {
  for (const statementStatus of ["needs_review", null]) {
    assert.deepEqual(
      holdDateRows({
        source: "whatsapp_group",
        statementStatus,
        orderCreatedAt: "2026-12-22T13:00:00.000Z",
        statementPostedDate: "2026-12-22",
      }),
      [{ label: "Data do pedido", value: "22/12/2026 às 10:00" }],
    );
  }
});

test("2º pedido do cliente: data do pedido e quando o PIX chegou", () => {
  assert.deepEqual(
    holdDateRows({
      source: "pix",
      orderCreatedAt: "2026-12-22T13:00:00.000Z",
      createdAt: "2026-12-22T13:20:00.000Z",
    }),
    [
      { label: "Data do pedido", value: "22/12/2026 às 10:00" },
      { label: "PIX recebido em", value: "22/12/2026 às 10:20" },
    ],
  );
});

test("sem datas: nenhuma linha", () => {
  assert.deepEqual(holdDateRows({ source: "whatsapp_group", statementStatus: "matched" }), []);
});
