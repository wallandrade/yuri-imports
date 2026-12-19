import assert from "node:assert/strict";
import test from "node:test";

import {
  isProofGroupCandidate,
  parseProofOrderNumber,
  proofGroupConfig,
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
  assert.equal(readProofInbound(proofBody({ isGroup: false })), null);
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
