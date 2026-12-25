import test from "node:test";
import assert from "node:assert/strict";
import { normalizeWhatsappGroupInviteUrl } from "./whatsapp-group-invite";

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
