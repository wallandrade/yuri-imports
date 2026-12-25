import assert from "node:assert/strict";
import test from "node:test";

import {
  WHATSAPP_GROUP_MEMBER_COUNT_KEYS,
  WHATSAPP_GROUP_MEMBER_COUNTS_UPDATED_AT_KEY,
  WHATSAPP_GROUP_MEMBER_LIMIT,
  groupIdFromGroupMetadata,
  memberCountFromGroupMetadata,
  parseStoredMemberCount,
  whatsappGroupMemberCountKey,
} from "./whatsapp-group-member-count";

test("chaves da contagem: Grupo 1 a Grupo 8 e a da atualização", () => {
  assert.equal(WHATSAPP_GROUP_MEMBER_COUNT_KEYS.length, 8);
  assert.equal(WHATSAPP_GROUP_MEMBER_COUNT_KEYS[0], "whatsapp_group_member_count_1");
  assert.equal(WHATSAPP_GROUP_MEMBER_COUNT_KEYS[7], "whatsapp_group_member_count_8");
  assert.equal(whatsappGroupMemberCountKey(3), "whatsapp_group_member_count_3");
  assert.equal(WHATSAPP_GROUP_MEMBER_COUNTS_UPDATED_AT_KEY, "whatsapp_group_member_counts_updated_at");
});

test("contagem vem do tamanho da lista de participantes", () => {
  assert.equal(memberCountFromGroupMetadata({ participants: [{}, {}, {}] }), 3);
  assert.equal(memberCountFromGroupMetadata({ participants: [] }), null);
});

test("contagem aceita campo de tamanho quando não há lista", () => {
  assert.equal(memberCountFromGroupMetadata({ size: 237 }), 237);
  assert.equal(memberCountFromGroupMetadata({ participantsCount: "58" }), 58);
  assert.equal(memberCountFromGroupMetadata({ subject: "Yuri imports 1" }), null);
  assert.equal(memberCountFromGroupMetadata(null), null);
  assert.equal(memberCountFromGroupMetadata("grupo"), null);
});

test("id do grupo sai do metadata para a consulta completa", () => {
  assert.equal(groupIdFromGroupMetadata({ phone: "120363000000000000-group" }), "120363000000000000-group");
  assert.equal(groupIdFromGroupMetadata({ id: "12345-group" }), "12345-group");
  assert.equal(groupIdFromGroupMetadata({ subject: "Yuri imports 1" }), null);
});

test("valor gravado: inteiro positivo, com teto no limite do grupo", () => {
  assert.equal(parseStoredMemberCount("237"), 237);
  assert.equal(parseStoredMemberCount(" 42 "), 42);
  assert.equal(parseStoredMemberCount("0"), null);
  assert.equal(parseStoredMemberCount("abc"), null);
  assert.equal(parseStoredMemberCount(""), null);
  assert.equal(parseStoredMemberCount(String(WHATSAPP_GROUP_MEMBER_LIMIT + 500)), WHATSAPP_GROUP_MEMBER_LIMIT);
});
