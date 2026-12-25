import assert from "node:assert/strict";
import test from "node:test";

import {
  WHATSAPP_GROUP_MEMBER_COUNT_KEYS,
  WHATSAPP_GROUP_MEMBER_COUNTS_UPDATED_AT_KEY,
  groupIdFromZapiJson,
  groupSlotFromSubject,
  inviteLinkFromZapiJson,
  memberCountFromGroupMetadata,
  whatsappGroupIdKey,
  whatsappGroupMemberCountKey,
} from "./whatsapp-group-member-count";

test("chaves da contagem, do ID e da atualização", () => {
  assert.equal(WHATSAPP_GROUP_MEMBER_COUNT_KEYS.length, 8);
  assert.equal(WHATSAPP_GROUP_MEMBER_COUNT_KEYS[0], "whatsapp_group_member_count_1");
  assert.equal(WHATSAPP_GROUP_MEMBER_COUNT_KEYS[7], "whatsapp_group_member_count_8");
  assert.equal(whatsappGroupMemberCountKey(3), "whatsapp_group_member_count_3");
  assert.equal(whatsappGroupIdKey(3), "whatsapp_group_id_3");
  assert.equal(WHATSAPP_GROUP_MEMBER_COUNTS_UPDATED_AT_KEY, "whatsapp_group_member_counts_updated_at");
});

test("slot sai do nome do grupo", () => {
  assert.equal(groupSlotFromSubject("Yuri imports 1"), 1);
  assert.equal(groupSlotFromSubject("YURI IMPORTS 8"), 8);
  assert.equal(groupSlotFromSubject("Yuri imports 3 - ofertas"), 3);
  assert.equal(groupSlotFromSubject("Yuri imports 1 - 2026"), 1);
  assert.equal(groupSlotFromSubject("Comprovantes pagamento ka/yuri"), null);
  assert.equal(groupSlotFromSubject("Grupo da família 2"), null);
  assert.equal(groupSlotFromSubject("Yuri imports 12"), null);
  assert.equal(groupSlotFromSubject(""), null);
  assert.equal(groupSlotFromSubject(null), null);
});

test("id do grupo sai da lista ou do metadata", () => {
  assert.equal(groupIdFromZapiJson({ phone: "120363000000000000-group" }), "120363000000000000-group");
  assert.equal(groupIdFromZapiJson({ id: "12345-group" }), "12345-group");
  assert.equal(groupIdFromZapiJson({ subject: "Yuri imports 1" }), null);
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
});

test("link de convite atual sai do metadata ou da resposta do link", () => {
  assert.equal(
    inviteLinkFromZapiJson({ invitationLink: "https://chat.whatsapp.com/AbCdEf123456" }),
    "https://chat.whatsapp.com/AbCdEf123456",
  );
  assert.equal(
    inviteLinkFromZapiJson({ link: "https://chat.whatsapp.com/XyZ987654321?x=1" }),
    "https://chat.whatsapp.com/XyZ987654321",
  );
  assert.equal(inviteLinkFromZapiJson({ invitationLink: "https://exemplo.com/grupo" }), null);
  assert.equal(inviteLinkFromZapiJson({}), null);
  assert.equal(inviteLinkFromZapiJson(null), null);
});
