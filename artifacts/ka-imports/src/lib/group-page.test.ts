import test from "node:test";
import assert from "node:assert/strict";
import { GROUP_SLOTS, groupJoinOpenSettingKey, matchGroupPagePath, safeGroupInviteHref } from "./group-page";

test("só /grupos (e /geupos) abre a página do grupo", () => {
  assert.equal(matchGroupPagePath("/grupos"), "page");
  assert.equal(matchGroupPagePath("/grupos/"), "page");
  assert.equal(matchGroupPagePath("/GRUPOS?utm=1"), "page");
  assert.equal(matchGroupPagePath("/geupos"), "typo");
  assert.equal(matchGroupPagePath("/grupo2"), null);
  assert.equal(matchGroupPagePath("/grupo"), null);
  assert.equal(matchGroupPagePath("/"), null);
  assert.equal(matchGroupPagePath("/grupos/outra"), null);
  assert.equal(matchGroupPagePath("/vendedor/grupos"), null);
});

test("o botão só leva para convite do WhatsApp", () => {
  assert.equal(safeGroupInviteHref("https://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk?mode=x"), "https://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk");
  assert.equal(safeGroupInviteHref(""), null);
  assert.equal(safeGroupInviteHref(undefined), null);
  assert.equal(safeGroupInviteHref("javascript:alert(1)"), null);
  assert.equal(safeGroupInviteHref("https://evil.com/EiJB9AGZGmt44gsJSqEVMk"), null);
  assert.equal(safeGroupInviteHref("http://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk"), null);
});

test("8 grupos, do Grupo 1 ao Grupo 8, com as mesmas chaves da API", () => {
  assert.equal(GROUP_SLOTS.length, 8);
  assert.deepEqual(GROUP_SLOTS[0], { number: 1, name: "Grupo 1", settingKey: "whatsapp_group_invite_url_1" });
  assert.deepEqual(GROUP_SLOTS[7], { number: 8, name: "Grupo 8", settingKey: "whatsapp_group_invite_url_8" });
});

test("chave do cadeado de cada grupo", () => {
  assert.equal(groupJoinOpenSettingKey(1), "whatsapp_group_join_open_1");
  assert.equal(groupJoinOpenSettingKey(8), "whatsapp_group_join_open_8");
});
