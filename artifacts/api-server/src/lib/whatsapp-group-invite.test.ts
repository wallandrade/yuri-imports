import test from "node:test";
import assert from "node:assert/strict";
import {
  isWhatsappGroupInviteKey,
  isWhatsappGroupJoinOpen,
  isWhatsappGroupJoinOpenKey,
  normalizeWhatsappGroupInviteUrl,
  WHATSAPP_GROUP_INVITE_URL_KEYS,
  WHATSAPP_GROUP_JOIN_OPEN_KEYS,
} from "./whatsapp-group-invite";

test("aceita o convite do WhatsApp e tira a query", () => {
  assert.equal(normalizeWhatsappGroupInviteUrl("https://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk"), "https://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk");
  assert.equal(normalizeWhatsappGroupInviteUrl("  https://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk?mode=ems_copy_t  "), "https://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk");
  assert.equal(normalizeWhatsappGroupInviteUrl("https://CHAT.WHATSAPP.COM/invite/EiJB9AGZGmt44gsJSqEVMk"), "https://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk");
});

test("recusa o que não é convite do WhatsApp", () => {
  for (const raw of [
    "",
    "http://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk",
    "https://chat.whatsapp.com.evil.com/EiJB9AGZGmt44gsJSqEVMk",
    "https://evil.com/chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk",
    "https://user:pw@chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk",
    "https://chat.whatsapp.com:8443/EiJB9AGZGmt44gsJSqEVMk",
    "https://chat.whatsapp.com/",
    "https://chat.whatsapp.com/abc",
    "https://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk/extra",
    "https://wa.me/5511999999999",
    "javascript:alert(1)",
    "chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk",
  ]) {
    assert.equal(normalizeWhatsappGroupInviteUrl(raw), null, raw);
  }
});

test("8 chaves, uma por grupo", () => {
  assert.equal(WHATSAPP_GROUP_INVITE_URL_KEYS.length, 8);
  assert.equal(isWhatsappGroupInviteKey("whatsapp_group_invite_url_1"), true);
  assert.equal(isWhatsappGroupInviteKey("whatsapp_group_invite_url_8"), true);
  assert.equal(isWhatsappGroupInviteKey("whatsapp_group_invite_url_9"), false);
  assert.equal(isWhatsappGroupInviteKey("whatsapp_group_invite_url"), false);
});

test("cadeado: 8 chaves, uma por grupo", () => {
  assert.equal(WHATSAPP_GROUP_JOIN_OPEN_KEYS.length, 8);
  assert.equal(WHATSAPP_GROUP_JOIN_OPEN_KEYS[0], "whatsapp_group_join_open_1");
  assert.equal(WHATSAPP_GROUP_JOIN_OPEN_KEYS[7], "whatsapp_group_join_open_8");
  assert.equal(isWhatsappGroupJoinOpenKey("whatsapp_group_join_open_3"), true);
  assert.equal(isWhatsappGroupJoinOpenKey("whatsapp_group_join_open_9"), false);
  assert.equal(isWhatsappGroupJoinOpenKey("whatsapp_group_invite_url_3"), false);
});

test("cadeado: botão só libera com 1; sem valor fica trancado", () => {
  assert.equal(isWhatsappGroupJoinOpen("1"), true);
  assert.equal(isWhatsappGroupJoinOpen(" 1 "), true);
  assert.equal(isWhatsappGroupJoinOpen("0"), false);
  assert.equal(isWhatsappGroupJoinOpen(""), false);
  assert.equal(isWhatsappGroupJoinOpen(undefined), false);
  assert.equal(isWhatsappGroupJoinOpen(null), false);
});
