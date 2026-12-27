import assert from "node:assert/strict";
import test from "node:test";

import {
  SELLER_CODE_SAVED_AT_KEY,
  SELLER_CODE_STORAGE_KEY,
  SELLER_LINK_TTL_MS,
  checkoutPathForSlug,
  chooseCheckoutSeller,
  normalizeSellerSlug,
  persistableSellerSlug,
  readActiveSellerSlug,
  readSellerSlugFromStore,
  sellerHomePath,
  assignedSellerMatchesLink,
  sellerStatusFromHttp,
  writeSellerSlug,
  type SellerSlugStore,
} from "./seller-link";

function memoryStore(seed: Record<string, string> = {}): SellerSlugStore & { data: Record<string, string> } {
  const data = { ...seed };
  return {
    data,
    getItem(key) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem(key, value) {
      data[key] = value;
    },
    removeItem(key) {
      delete data[key];
    },
  };
}

test("normaliza o slug para minúsculas e sem barra", () => {
  assert.equal(normalizeSellerSlug("Yuri"), "yuri");
  assert.equal(normalizeSellerSlug(" /Yuri/ "), "yuri");
  assert.equal(normalizeSellerSlug("Yuri/checkout"), "yuri");
  assert.equal(normalizeSellerSlug("123"), "123");
  assert.equal(normalizeSellerSlug(""), "");
  assert.equal(normalizeSellerSlug("/"), "");
});

test("rota do app não vira vendedor salvo", () => {
  assert.equal(persistableSellerSlug("catalogo"), "");
  assert.equal(persistableSellerSlug("calculadora"), "");
  assert.equal(persistableSellerSlug("grupos"), "");
  assert.equal(persistableSellerSlug("checkout"), "");
  assert.equal(persistableSellerSlug("/admin"), "");
  assert.equal(persistableSellerSlug("yuri"), "yuri");
});

test("home e checkout usam o slug salvo", () => {
  assert.equal(sellerHomePath("Yuri"), "/yuri");
  assert.equal(sellerHomePath(""), "/");
  assert.equal(checkoutPathForSlug("yuri"), "/yuri/checkout");
  assert.equal(checkoutPathForSlug(""), "/checkout");
  assert.equal(checkoutPathForSlug("checkout"), "/checkout");
});

test("vendedor salvo dentro de 30 dias permanece", () => {
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const store = memoryStore({
    [SELLER_CODE_STORAGE_KEY]: "Yuri",
    [SELLER_CODE_SAVED_AT_KEY]: String(now - SELLER_LINK_TTL_MS),
  });
  assert.equal(readSellerSlugFromStore(store, now), "yuri");
  assert.equal(store.data[SELLER_CODE_STORAGE_KEY], "Yuri");
});

test("vendedor salvo depois de 30 dias é apagado", () => {
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const store = memoryStore({
    [SELLER_CODE_STORAGE_KEY]: "yuri",
    [SELLER_CODE_SAVED_AT_KEY]: String(now - SELLER_LINK_TTL_MS - 1),
  });
  assert.equal(readSellerSlugFromStore(store, now), "");
  assert.equal(store.data[SELLER_CODE_STORAGE_KEY], undefined);
  assert.equal(store.data[SELLER_CODE_SAVED_AT_KEY], undefined);
});

test("slug antigo sem data começa os 30 dias na primeira leitura", () => {
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const store = memoryStore({ [SELLER_CODE_STORAGE_KEY]: "/Yuri/" });
  assert.equal(readSellerSlugFromStore(store, now), "yuri");
  assert.equal(store.data[SELLER_CODE_SAVED_AT_KEY], String(now));
});

test("sessionStorage vencido cai no localStorage ainda válido", () => {
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const session = memoryStore({
    [SELLER_CODE_STORAGE_KEY]: "poly",
    [SELLER_CODE_SAVED_AT_KEY]: String(now - SELLER_LINK_TTL_MS - 1),
  });
  const local = memoryStore({
    [SELLER_CODE_STORAGE_KEY]: "yuri",
    [SELLER_CODE_SAVED_AT_KEY]: String(now - 1000),
  });
  assert.equal(readActiveSellerSlug([session, local], now), "yuri");
  assert.equal(session.data[SELLER_CODE_STORAGE_KEY], undefined);
});

test("gravar o link renova o prazo e normaliza", () => {
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const store = memoryStore();
  assert.equal(writeSellerSlug([store], " /Poly/ ", now), "poly");
  assert.equal(store.data[SELLER_CODE_STORAGE_KEY], "poly");
  assert.equal(store.data[SELLER_CODE_SAVED_AT_KEY], String(now));
  assert.equal(writeSellerSlug([store], "checkout", now), "");
});

test("abrir / com vendedor salvo não cai no rodízio", () => {
  const choice = chooseCheckoutSeller({
    urlSlug: "",
    storedSlug: "yuri",
    urlStatus: null,
    storedStatus: "active",
  });
  assert.deepEqual(choice, { sellerCode: "yuri", adoptUrl: false, clearStored: false });
});

test("outro link válido troca o vendedor salvo", () => {
  const choice = chooseCheckoutSeller({
    urlSlug: "/Poly/",
    storedSlug: "yuri",
    urlStatus: "active",
    storedStatus: "active",
  });
  assert.deepEqual(choice, { sellerCode: "poly", adoptUrl: true, clearStored: false });
});

test("link inexistente não apaga o vendedor salvo válido", () => {
  const choice = chooseCheckoutSeller({
    urlSlug: "fantasma",
    storedSlug: "yuri",
    urlStatus: "missing",
    storedStatus: "active",
  });
  assert.deepEqual(choice, { sellerCode: "yuri", adoptUrl: false, clearStored: false });
});

test("vendedor salvo inexistente ou inativo cai no rodízio", () => {
  assert.deepEqual(
    chooseCheckoutSeller({
      urlSlug: "",
      storedSlug: "yuri",
      urlStatus: null,
      storedStatus: "missing",
    }),
    { sellerCode: "", adoptUrl: false, clearStored: true },
  );
  assert.deepEqual(
    chooseCheckoutSeller({
      urlSlug: "",
      storedSlug: "yuri",
      urlStatus: null,
      storedStatus: "inactive",
    }),
    { sellerCode: "", adoptUrl: false, clearStored: true },
  );
});

test("sem vendedor na URL e sem salvo fica no rodízio", () => {
  assert.deepEqual(
    chooseCheckoutSeller({
      urlSlug: "",
      storedSlug: "",
      urlStatus: null,
      storedStatus: null,
    }),
    { sellerCode: "", adoptUrl: false, clearStored: false },
  );
});

test("falha de rede não gira nem troca um salvo diferente", () => {
  assert.deepEqual(
    chooseCheckoutSeller({
      urlSlug: "",
      storedSlug: "yuri",
      urlStatus: null,
      storedStatus: "unknown",
    }),
    { sellerCode: "yuri", adoptUrl: false, clearStored: false },
  );
  assert.deepEqual(
    chooseCheckoutSeller({
      urlSlug: "poly",
      storedSlug: "yuri",
      urlStatus: "unknown",
      storedStatus: "active",
    }),
    { sellerCode: "yuri", adoptUrl: false, clearStored: false },
  );
});

test("link da URL sem outro salvo continua nele mesmo se a rede falhar", () => {
  assert.deepEqual(
    chooseCheckoutSeller({
      urlSlug: "yuri",
      storedSlug: "",
      urlStatus: "unknown",
      storedStatus: null,
    }),
    { sellerCode: "yuri", adoptUrl: true, clearStored: false },
  );
});

test("vendedor do rodízio não vira link salvo", () => {
  assert.equal(assignedSellerMatchesLink("", "poly"), false);
  assert.equal(assignedSellerMatchesLink("yuri", "poly"), false);
  assert.equal(assignedSellerMatchesLink("yuri", ""), false);
  assert.equal(assignedSellerMatchesLink("Yuri", "yuri"), true);
});

test("resposta do cadastro distingue ativo, inativo e inexistente", () => {
  assert.equal(sellerStatusFromHttp(200, { slug: "yuri", whatsapp: "5535" }), "active");
  assert.equal(sellerStatusFromHttp(200, { slug: "yuri", isActive: false }), "inactive");
  assert.equal(sellerStatusFromHttp(200, { slug: "yuri", active: false }), "inactive");
  assert.equal(sellerStatusFromHttp(404, { error: "NOT_FOUND" }), "missing");
  assert.equal(sellerStatusFromHttp(500, null), "unknown");
  assert.equal(sellerStatusFromHttp(200, { slug: "checkout" }), "missing");
});
