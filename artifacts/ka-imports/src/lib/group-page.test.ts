import test from "node:test";
import assert from "node:assert/strict";
import { isGroupPageHost, safeGroupInviteHref } from "./group-page";

test("só o subdomínio grupo abre a página do grupo", () => {
  assert.equal(isGroupPageHost("grupo.compras-yu.com"), true);
  assert.equal(isGroupPageHost("GRUPO.compras-yu.com."), true);
  assert.equal(isGroupPageHost("grupo.localhost"), true);
  assert.equal(isGroupPageHost("compras-yu.com"), false);
  assert.equal(isGroupPageHost("www.compras-yu.com"), false);
  assert.equal(isGroupPageHost("grupo2.compras-yu.com"), false);
  assert.equal(isGroupPageHost("meugrupo.compras-yu.com"), false);
  assert.equal(isGroupPageHost("grupo"), false);
  assert.equal(isGroupPageHost(""), false);
});

test("o botão só leva para convite do WhatsApp", () => {
  assert.equal(safeGroupInviteHref("https://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk?mode=x"), "https://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk");
  assert.equal(safeGroupInviteHref(""), null);
  assert.equal(safeGroupInviteHref(undefined), null);
  assert.equal(safeGroupInviteHref("javascript:alert(1)"), null);
  assert.equal(safeGroupInviteHref("https://evil.com/EiJB9AGZGmt44gsJSqEVMk"), null);
  assert.equal(safeGroupInviteHref("http://chat.whatsapp.com/EiJB9AGZGmt44gsJSqEVMk"), null);
});
