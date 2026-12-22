import assert from "node:assert/strict";
import test from "node:test";

import {
  diagnoseProofInbound,
  isProofGroupCandidate,
  normalizeGroupId,
  parseProofOrderNumber,
  maskPhoneForLog,
  proofAlreadyPaidMessage,
  proofDiagnosisLogLine,
  proofGroupChatId,
  proofGroupConfig,
  proofNotAwaitingPaymentMessage,
  proofReceivedMessage,
  proofStatementMatchedMessage,
  proofStatementNotFoundMessage,
  proofStatementReviewMessage,
  readProofInbound,
} from "./whatsapp-proof-group";

const GROUP_ID = "120363012345678901@g.us";
const SENDER = "5535999887766";

function proofBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "ReceivedCallback",
    isGroup: true,
    phone: GROUP_ID,
    participantPhone: SENDER,
    senderName: "Beatriz",
    messageId: "3EB0123",
    connectedPhone: "5535999768759",
    image: {
      imageUrl: "https://zapi.example/media/comprovante.jpg",
      caption: "#3379",
      mimeType: "image/jpeg",
    },
    ...overrides,
  };
}

test("config: sem env o ramo fica inerte", () => {
  assert.equal(proofGroupConfig({} as NodeJS.ProcessEnv), null);
  assert.equal(proofGroupConfig({ INTERNAL_PROOF_GROUP_ID: GROUP_ID } as NodeJS.ProcessEnv), null);
  assert.equal(proofGroupConfig({ PROOF_ALLOWED_SENDERS: SENDER } as NodeJS.ProcessEnv), null);
});

test("config: com grupo e remetentes, monta a config e a resposta nasce desligada", () => {
  const config = proofGroupConfig({
    INTERNAL_PROOF_GROUP_ID: GROUP_ID,
    PROOF_ALLOWED_SENDERS: ` ${SENDER} , 5535999112233 `,
  } as NodeJS.ProcessEnv);
  assert.ok(config);
  assert.equal(config.groupId, "120363012345678901");
  assert.deepEqual(config.allowedSenders, [SENDER, "5535999112233"]);
  assert.equal(config.replyEnabled, false);
});

test("legenda: aceita #número e número puro, recusa texto solto", () => {
  assert.equal(parseProofOrderNumber("#3379"), 3379);
  assert.equal(parseProofOrderNumber("pedido #3379 pago"), 3379);
  assert.equal(parseProofOrderNumber("3379"), 3379);
  assert.equal(parseProofOrderNumber("  3379  "), 3379);
  assert.equal(parseProofOrderNumber("pago, obrigada"), null);
  assert.equal(parseProofOrderNumber(""), null);
  assert.equal(parseProofOrderNumber("#0"), null);
});

test("inbound: lê imagem de grupo com legenda e número do pedido", () => {
  const inbound = readProofInbound(proofBody());
  assert.ok(inbound);
  assert.equal(inbound.groupId, "120363012345678901");
  assert.equal(inbound.chatId, GROUP_ID);
  assert.equal(inbound.senderPhone, SENDER);
  assert.equal(inbound.mediaKind, "image");
  assert.equal(inbound.orderNumber, 3379);
});

test("inbound: documento PDF também entra, com número puro na legenda", () => {
  const inbound = readProofInbound(proofBody({
    image: undefined,
    document: {
      documentUrl: "https://zapi.example/media/comprovante.pdf",
      caption: "4021",
      mimeType: "application/pdf",
    },
  }));
  assert.ok(inbound);
  assert.equal(inbound.mediaKind, "document");
  assert.equal(inbound.orderNumber, 4021);
});

test("inbound: ignora conversa individual, texto sem mídia e callback de envio", () => {
  // Conversa 1:1 realista: phone é o número da pessoa, sem @g.us e sem isGroup.
  assert.equal(readProofInbound(proofBody({ isGroup: false, phone: SENDER, participantPhone: undefined })), null);
  assert.equal(readProofInbound(proofBody({ image: undefined, text: "#3379" })), null);
  assert.equal(readProofInbound(proofBody({ type: "MessageStatusCallback" })), null);
});

test("candidato: exige grupo certo, remetente autorizado e número na legenda", () => {
  const config = proofGroupConfig({
    INTERNAL_PROOF_GROUP_ID: GROUP_ID,
    PROOF_ALLOWED_SENDERS: SENDER,
  } as NodeJS.ProcessEnv);
  assert.equal(isProofGroupCandidate(proofBody(), config), true);
  assert.equal(isProofGroupCandidate(proofBody({ phone: "120363999999999999@g.us" }), config), false);
  assert.equal(isProofGroupCandidate(proofBody({ participantPhone: "5535111223344" }), config), false);
  assert.equal(isProofGroupCandidate(proofBody({
    image: { imageUrl: "https://zapi.example/x.jpg", caption: "obrigada!", mimeType: "image/jpeg" },
  }), config), false);
  assert.equal(isProofGroupCandidate(proofBody(), null), false);
});

const JID_SENDER = "5511917082244";

function diagConfig() {
  return proofGroupConfig({
    INTERNAL_PROOF_GROUP_ID: GROUP_ID,
    PROOF_ALLOWED_SENDERS: `${SENDER},${JID_SENDER}`,
  } as NodeJS.ProcessEnv);
}

test("inbound tolerante: remetente como JID (@s.whatsapp.net) casa com o telefone autorizado", () => {
  const body = proofBody({ participantPhone: undefined, participant: `${JID_SENDER}@s.whatsapp.net` });
  const inbound = readProofInbound(body);
  assert.ok(inbound);
  assert.equal(inbound.senderPhone, JID_SENDER);
  assert.equal(isProofGroupCandidate(body, diagConfig()), true);
});

test("inbound tolerante: grupo vem do chatId com @g.us quando o phone não é o grupo", () => {
  const body = proofBody({ isGroup: undefined, phone: "5535999768759", chatId: GROUP_ID });
  const inbound = readProofInbound(body);
  assert.ok(inbound);
  assert.equal(inbound.groupId, "120363012345678901");
  assert.equal(inbound.chatId, GROUP_ID);
  assert.equal(isProofGroupCandidate(body, diagConfig()), true);
});

test("inbound tolerante: isGroup como string 'true' e como número 1", () => {
  assert.equal(isProofGroupCandidate(proofBody({ isGroup: "true" }), diagConfig()), true);
  assert.equal(isProofGroupCandidate(proofBody({ isGroup: 1 }), diagConfig()), true);
});

test("inbound tolerante: grupo com sufixo -group (formato real da Z-API) casa com config @g.us", () => {
  const body = proofBody({ phone: "120363012345678901-group" });
  const inbound = readProofInbound(body);
  assert.ok(inbound);
  assert.equal(inbound.groupId, "120363012345678901");
  assert.equal(isProofGroupCandidate(body, diagConfig()), true);
});

test("inbound tolerante: config na forma -group também casa com payload @g.us", () => {
  const config = proofGroupConfig({
    INTERNAL_PROOF_GROUP_ID: "120363012345678901-group",
    PROOF_ALLOWED_SENDERS: SENDER,
  } as NodeJS.ProcessEnv);
  assert.equal(isProofGroupCandidate(proofBody(), config), true);
});

test("normalizeGroupId: tira @g.us e -group, preserva ID antigo numero-timestamp", () => {
  assert.equal(normalizeGroupId("120363433004314377@g.us"), "120363433004314377");
  assert.equal(normalizeGroupId("120363433004314377-group"), "120363433004314377");
  assert.equal(normalizeGroupId("120363433004314377"), "120363433004314377");
  assert.equal(normalizeGroupId("553592420559-1589479756"), "553592420559-1589479756");
});

test("respostas no grupo: endereço de envio (formato do webhook) e textos das etapas 1 e 2", () => {
  const config = proofGroupConfig({
    INTERNAL_PROOF_GROUP_ID: GROUP_ID,
    PROOF_ALLOWED_SENDERS: SENDER,
  } as NodeJS.ProcessEnv);
  assert.ok(config);
  // ID novo (só dígitos) ganha o sufixo -group; ID antigo passa intacto.
  assert.equal(proofGroupChatId(config), "120363012345678901-group");
  const legacy = proofGroupConfig({
    INTERNAL_PROOF_GROUP_ID: "553592420559-1589479756",
    PROOF_ALLOWED_SENDERS: SENDER,
  } as NodeJS.ProcessEnv);
  assert.ok(legacy);
  assert.equal(proofGroupChatId(legacy), "553592420559-1589479756");
  assert.equal(
    proofReceivedMessage(3614),
    "Pedido #3614 confirmado somente na Yuri ✅\nComprovante registrado, aguardando extrato.",
  );
  assert.equal(
    proofStatementMatchedMessage(3614),
    "Comprovante do pedido #3614 confirmado no extrato ✅",
  );
  assert.equal(
    proofStatementMatchedMessage(null),
    "Comprovante do pedido #? confirmado no extrato ✅",
  );
  assert.equal(
    proofAlreadyPaidMessage(3367),
    "Pedido #3367 já estava pago ✅\nComprovante registrado pra conferência.",
  );
});

test("diagnose: payload válido é ok e candidato", () => {
  const diag = diagnoseProofInbound(proofBody(), diagConfig());
  assert.equal(diag.reason, "ok");
  assert.equal(diag.candidate, true);
  assert.equal(diag.isGroupLike, true);
  assert.equal(diag.groupIdRaw, GROUP_ID);
  assert.equal(diag.groupIdNormalizado, "120363012345678901");
  assert.equal(diag.senderRaw, SENDER);
  assert.equal(diag.senderField, "participantPhone");
  assert.equal(diag.hasMedia, "image");
  assert.equal(diag.orderNumber, 3379);
});

test("diagnose: cada motivo principal de recusa", () => {
  const config = diagConfig();
  assert.equal(diagnoseProofInbound(proofBody({ phone: "120363999999999999@g.us" }), config).reason, "group_mismatch");
  assert.equal(diagnoseProofInbound(proofBody({ participantPhone: "5535111223344" }), config).reason, "sender_not_allowed");
  assert.equal(diagnoseProofInbound(proofBody({
    image: { imageUrl: "https://zapi.example/x.jpg", caption: "obrigada!", mimeType: "image/jpeg" },
  }), config).reason, "no_order_number");
  assert.equal(diagnoseProofInbound(proofBody({ image: undefined, text: "#3379" }), config).reason, "no_media");
  assert.equal(diagnoseProofInbound(proofBody(), null).reason, "config_missing");
  assert.equal(diagnoseProofInbound({ type: "ReceivedCallback", phone: SENDER, text: "oi" }, config).reason, "not_group");
});

test("diagnose: JID mostra o campo usado; LID puro não casa e aparece no senderRaw", () => {
  const config = diagConfig();
  const jid = diagnoseProofInbound(
    proofBody({ participantPhone: undefined, participant: `${JID_SENDER}@s.whatsapp.net` }),
    config,
  );
  assert.equal(jid.senderField, "participant");
  assert.equal(jid.senderRaw, `${JID_SENDER}@s.whatsapp.net`);
  assert.equal(jid.reason, "ok");

  const lid = diagnoseProofInbound(
    proofBody({ participantPhone: undefined, participantLid: "123456789012345@lid" }),
    config,
  );
  assert.equal(lid.senderField, "participantLid");
  assert.equal(lid.senderRaw, "123456789012345@lid");
  assert.equal(lid.reason, "sender_not_allowed");
  assert.equal(lid.candidate, false);
});

test("diagnose: conversa 1:1 de suporte não parece grupo (sem log) e payload malformado não quebra", () => {
  const config = diagConfig();
  const direct = diagnoseProofInbound(
    { type: "ReceivedCallback", isGroup: false, phone: SENDER, text: "oi, cadê meu pedido?" },
    config,
  );
  assert.equal(direct.isGroupLike, false);
  assert.equal(direct.reason, "not_group");
  assert.equal(diagnoseProofInbound(null, config).isGroupLike, false);
  assert.equal(diagnoseProofInbound("lixo", config).reason, "not_group");
  assert.equal(diagnoseProofInbound(undefined, null).reason, "config_missing");
});

test("pedido fora de aguardando: 'já estava pago ✅' só pra pago de fato; cancelado e outros têm aviso próprio", () => {
  const paid = "Pedido #3367 já estava pago ✅\nComprovante registrado pra conferência.";
  assert.equal(proofNotAwaitingPaymentMessage(3367, "paid"), paid);
  assert.equal(proofNotAwaitingPaymentMessage(3367, "completed"), paid);
  assert.equal(proofNotAwaitingPaymentMessage(3367, " PAID "), paid);
  for (const status of ["cancelled", "canceled", "cancelado"]) {
    const message = proofNotAwaitingPaymentMessage(3367, status);
    assert.equal(message, "Pedido #3367 está cancelado ⚠️\nComprovante registrado pra conferência do Wallace.");
    assert.ok(!message.includes("pago"));
  }
  for (const status of ["reserved", "reenvio_enviado", "refund_product", "", "qualquer"]) {
    const message = proofNotAwaitingPaymentMessage(3367, status);
    assert.equal(message, "Pedido #3367 não está aguardando pagamento.\nComprovante registrado pra conferência do Wallace.");
    assert.ok(!message.includes("✅"));
  }
});

test("extrato com dúvida: aviso de conferência manual, sem ✅", () => {
  const message = proofStatementReviewMessage(3614);
  assert.equal(message, "Comprovante do pedido #3614: Pix de mesmo valor no extrato, mas precisa de conferência manual ⚠️");
  assert.ok(!message.includes("✅"));
  assert.ok(proofStatementReviewMessage(null).includes("#?"));
});

test("log diag: só o grupo de comprovantes configurado é logado, com remetente mascarado", () => {
  const config = diagConfig();
  const line = proofDiagnosisLogLine(diagnoseProofInbound(proofBody(), config), config);
  assert.ok(line);
  assert.ok(!line.includes(SENDER));
  assert.equal(JSON.parse(line).senderRaw, "***7766");

  // Remetente não autorizado no grupo certo: loga (pra diagnosticar), mascarado.
  const stranger = proofDiagnosisLogLine(diagnoseProofInbound(proofBody({ participantPhone: "5535111223344" }), config), config);
  assert.ok(stranger);
  assert.ok(!stranger.includes("5535111223344"));

  // Qualquer outro grupo que passa pelo webhook: nada no log.
  const otherGroup = proofBody({ phone: "120363999999999999@g.us", participantPhone: "5511988887777" });
  assert.equal(proofDiagnosisLogLine(diagnoseProofInbound(otherGroup, config), config), null);
  assert.equal(proofDiagnosisLogLine(diagnoseProofInbound(proofBody({ phone: "120363999999999999-group", image: undefined, text: "oi" }), config), config), null);

  // Conversa 1:1, payload malformado e ramo desligado: nada no log.
  assert.equal(proofDiagnosisLogLine(diagnoseProofInbound({ type: "ReceivedCallback", phone: SENDER, text: "oi" }, config), config), null);
  assert.equal(proofDiagnosisLogLine(diagnoseProofInbound(null, config), config), null);
  assert.equal(proofDiagnosisLogLine(diagnoseProofInbound(proofBody(), null), null), null);
});

test("maskPhoneForLog: só os 4 últimos dígitos", () => {
  assert.equal(maskPhoneForLog("5535999887766@s.whatsapp.net"), "***7766");
  assert.equal(maskPhoneForLog(""), "");
});

test("aviso no grupo quando o Pix não apareceu no extrato, sem ✅", () => {
  const yuri = proofStatementNotFoundMessage(3696);
  assert.equal(yuri, "Comprovante do pedido #3696: o Pix não apareceu no extrato, precisa de conferência manual ⚠️");
  assert.doesNotMatch(yuri, /✅/);
  assert.match(proofStatementNotFoundMessage(3394, "ka"), /Ka #3394/);
});
