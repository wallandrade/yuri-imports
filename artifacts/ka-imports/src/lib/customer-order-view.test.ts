import assert from "node:assert/strict";
import test from "node:test";

import {
  customerForecastLines,
  customerOrderForecastText,
  customerPackageForecastText,
  customerPackageLabel,
  customerPackageSituation,
  customerPrimaryTracking,
  customerReshipmentLabel,
  getCustomerSituation,
  hasTrackableShipment,
  isCustomerPackageOnTheWay,
  isCustomerReshipmentOrder,
  isManualDeliveredByAge,
  isSplitCustomerOrder,
  listCustomerFacingPackages,
  mergeTrackingIntoOrder,
  findOrderVariantChoices,
  packageShipmentItems,
  shouldHideParentReshipmentTracking,
  shouldShowShipmentSection,
  type CustomerOrder,
} from "./customer-order-view";

function order(partial: Partial<CustomerOrder>): CustomerOrder {
  return {
    id: "child",
    total: 0,
    status: "paid",
    paymentMethod: "pix",
    createdAt: "2026-09-05T20:56:00.000Z",
    ...partial,
  };
}

test("reenvio: selo com número do pedido original", () => {
  assert.equal(isCustomerReshipmentOrder({ parentOrderId: "pai" }), true);
  assert.equal(isCustomerReshipmentOrder({ shippingType: "Reenvio" }), true);
  assert.equal(isCustomerReshipmentOrder({ shippingType: "Sedex" }), false);
  assert.equal(
    customerReshipmentLabel({ parentOrderId: "pai", parentOrderNumber: 870 }),
    "Reenvio do pedido #870",
  );
  assert.equal(customerReshipmentLabel({ shippingType: "Reenvio" }), "Reenvio");
  assert.equal(customerReshipmentLabel({ shippingType: "Sedex" }), null);
});

test("split parcial: Motoboy coletado + Minas sem etiqueta = Enviado parcialmente", () => {
  const row = order({
    envioecomPackages: [
      {
        id: "minas",
        packageIndex: 1,
        inventoryPoolLabel: "Minas",
        items: [{ productId: "a", productName: "Landerlan", quantity: 1 }],
      },
      {
        id: "moto",
        packageIndex: 2,
        inventoryPoolLabel: "Motoboy",
        enviado: false,
        envioecomBarcode: "FS-BRAS-SP-888030925010467",
        envioecomStatus: "Coletado",
        envioecomStatusHistory: [
          { status: "Envio criado", updated_at: "2026-09-06T10:00:00.000Z" },
          { status: "Coletado", updated_at: "2026-09-07T12:00:00.000Z" },
        ],
        items: [{ productId: "b", productName: "Tirzec", quantity: 1 }],
      },
    ],
  });

  assert.equal(getCustomerSituation(row).label, "Enviado parcialmente");
  assert.equal(getCustomerSituation(row).kind, "shipping");
  assert.equal(hasTrackableShipment(row), true);
  assert.equal(shouldShowShipmentSection(row), true);
  assert.equal(isCustomerPackageOnTheWay(row.envioecomPackages![0]), false);
  assert.equal(isCustomerPackageOnTheWay(row.envioecomPackages![1]), true);
  assert.equal(customerPackageSituation(row.envioecomPackages![0]).label, "Aguardando envio");
  assert.equal(customerPackageSituation(row.envioecomPackages![0]).pending, true);
  assert.equal(customerPackageLabel(row.envioecomPackages![0], 0), "Envio 1");
  assert.equal(customerPackageLabel(row.envioecomPackages![1], 1), "Envio 2");
});

test("split: pedido-level vazio ainda mostra seção e permite sync pelo pacote", () => {
  const row = order({
    envioecomStatus: null,
    envioecomBarcode: null,
    trackingCode: null,
    envioecomPackages: [
      { id: "p1", packageIndex: 1 },
      {
        id: "p2",
        packageIndex: 2,
        envioecomBarcode: "FS-1",
        envioecomStatus: "Coletado",
        envioecomStatusHistory: [{ status: "Coletado" }],
      },
    ],
  });
  assert.equal(shouldShowShipmentSection(row), true);
  assert.equal(hasTrackableShipment(row), true);
});

test("pedido já Enviado com split de estoque continua Envio 1/2 na conta", () => {
  const row = order({
    id: "853",
    enviado: true,
    status: "paid",
    envioecomStatus: null,
    envioecomBarcode: null,
    envioecomPackages: [
      {
        id: "minas",
        packageIndex: 1,
        items: [
          { productId: "g", productName: "Gluconex 15mg 4 Frasco", quantity: 1 },
          { productId: "l", productName: "Landerlan Oxandrolona 5 mg 100 Comprimidos", quantity: 1 },
        ],
      },
      {
        id: "moto",
        packageIndex: 2,
        envioecomBarcode: "888030925010467",
        envioecomStatus: "Expedido - RJ SJM",
        envioecomDeliveryMode: "J&T Express envioEcom",
        envioecomStatusHistory: [
          { status: "Coletado", updated_at: "2026-09-10T17:25:39.000Z" },
          { status: "Expedido - RJ SJM", updated_at: "2026-09-11T21:07:23.000Z" },
        ],
        items: [
          { productId: "t", productName: "Tirzec 15mg Tirzepatida 4 Ampolas", quantity: 1 },
          { productId: "p", productName: "Lipoless 15mg 4 frasco total 60mg", quantity: 1 },
          { productId: "o", productName: "Lipoland 15mg 4 ampollas", quantity: 1 },
        ],
      },
    ],
  });

  assert.equal(isSplitCustomerOrder(row), true);
  assert.equal(getCustomerSituation(row).label, "Enviado parcialmente");
  assert.equal(getCustomerSituation(row).kind, "shipping");
  const facing = listCustomerFacingPackages(row);
  assert.equal(facing.length, 2);
  assert.equal(packageShipmentItems(facing[0]).length, 2);
  assert.equal(packageShipmentItems(facing[1]).length, 3);
  assert.equal(customerPackageSituation(facing[0]).label, "Aguardando envio");
  assert.equal(customerPrimaryTracking(row).barcode, "888030925010467");
  assert.equal(customerPrimaryTracking(row).history.length, 2);
});

test("pacote de variante mostra a opção e não repete as outras escolhas", () => {
  const row = order({
    products: [{
      id: "kit",
      name: "Kit Degustação",
      quantity: 1,
      price: 790,
      image: "https://cdn.example/kit.jpg",
      selectedVariants: [
        { groupName: "Escolha seu kit", option: "Lipoland" },
        { groupName: "Escolha seu kit", option: "Slimex" },
      ],
    }],
  });
  const items = packageShipmentItems({
    id: "pkg",
    items: [{
      productId: "kit",
      productName: "Lipoland",
      variantOption: "Lipoland",
      quantity: 1,
      image: "https://cdn.example/lipoland.jpg",
    }],
  });
  assert.equal(items[0]?.name, "Lipoland");
  assert.equal(items[0]?.variantOption, "Lipoland");
  assert.equal(findOrderVariantChoices(row, items[0]!), undefined);
});

test("pai enviado com filho de reenvio esconde o rastreio EnvioEcom do reenvio", () => {
  const row = order({
    id: "853",
    enviado: true,
    // Data relativa: com mais de 25 dias o envio manual vira "Entregue" (isManualDeliveredByAge).
    enviadoAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    status: "paid",
    hasReshipmentChild: true,
    envioecomBarcode: "888030925010467",
    envioecomStatus: "Expedido - RJ SJM",
    envioecomPackages: [
      {
        id: "minas",
        packageIndex: 1,
        items: [{ productId: "g", productName: "Gluconex 15mg 4 Frasco", quantity: 1 }],
      },
      {
        id: "moto",
        packageIndex: 2,
        envioecomBarcode: "888030925010467",
        envioecomStatus: "Expedido - RJ SJM",
        envioecomStatusHistory: [{ status: "Expedido - RJ SJM", updated_at: "2026-09-11T21:07:23.000Z" }],
        items: [{ productId: "t", productName: "Tirzec 15mg Tirzepatida 4 Ampolas", quantity: 1 }],
      },
    ],
  });

  assert.equal(shouldHideParentReshipmentTracking(row), true);
  assert.equal(isSplitCustomerOrder(row), false);
  assert.equal(getCustomerSituation(row).label, "Enviado");
  assert.equal(getCustomerSituation(row).kind, "shipping");
  assert.equal(hasTrackableShipment(row), false);
  assert.equal(shouldShowShipmentSection(row), false);
  assert.equal(listCustomerFacingPackages(row).length, 0);
  assert.equal(customerPrimaryTracking(row).barcode, null);
  assert.equal(customerPrimaryTracking(row).history.length, 0);
});

test("filho de reenvio cancelado não esconde o rastreio do original", () => {
  const row = order({
    id: "853",
    enviado: true,
    status: "paid",
    hasReshipmentChild: false,
    envioecomPackages: [
      {
        id: "minas",
        packageIndex: 1,
        items: [{ productId: "l", productName: "Landerlan Oxandrolona 5 mg 100 Comprimidos", quantity: 1 }],
      },
      {
        id: "moto",
        packageIndex: 2,
        envioecomBarcode: "888030925010467",
        envioecomStatus: "Entregue",
        envioecomStatusHistory: [{ status: "Entregue", updated_at: "2026-09-14T20:38:41.000Z" }],
        items: [{ productId: "t", productName: "Tirzec 15mg Tirzepatida 4 Ampolas", quantity: 1 }],
      },
    ],
  });
  assert.equal(shouldHideParentReshipmentTracking(row), false);
  assert.equal(isSplitCustomerOrder(row), true);
  assert.equal(getCustomerSituation(row).label, "Enviado parcialmente");
  assert.equal(shouldShowShipmentSection(row), true);
  assert.equal(listCustomerFacingPackages(row).length, 2);
});

test("reenvio aberto continua split parcial mesmo com o pai já enviado", () => {
  const row = order({
    id: "1091",
    parentOrderId: "853",
    parentOrderNumber: 853,
    shippingType: "Reenvio",
    enviado: false,
    hasReshipmentChild: false,
    envioecomPackages: [
      {
        id: "minas",
        packageIndex: 1,
        items: [{ productId: "a", productName: "Landerlan", quantity: 1 }],
      },
      {
        id: "moto",
        packageIndex: 2,
        envioecomBarcode: "888030925010467",
        envioecomStatus: "Coletado",
        envioecomStatusHistory: [{ status: "Coletado" }],
        items: [{ productId: "b", productName: "Tirzec", quantity: 1 }],
      },
    ],
  });
  assert.equal(shouldHideParentReshipmentTracking(row), false);
  assert.equal(customerReshipmentLabel(row), "Reenvio do pedido #853");
  assert.equal(getCustomerSituation(row).label, "Enviado parcialmente");
  assert.equal(hasTrackableShipment(row), true);
});

test("EM ROTA da Jadlog sai de embalando e vai para Saiu para entrega", () => {
  const row = order({
    envioecomBarcode: "12982700003710",
    envioecomStatus: "EM ROTA - CO SAMAMBAIA 01",
    envioecomStatusHistory: [
      { status: "Envio criado", updated_at: "16/09/2026 09:48:34" },
      { status: "NAO ENTROU NA UNIDADE - CO SAMAMBAIA 01", updated_at: "21/09/2026 13:54:13" },
      { status: "EM ROTA - CO SAMAMBAIA 01", updated_at: "22/09/2026 08:08:08" },
    ],
  });
  const situation = getCustomerSituation(row);
  assert.equal(situation.label, "Saiu para entrega");
  assert.equal(situation.kind, "shipping");
  assert.equal(situation.hint ?? null, null);
  assert.equal(customerPrimaryTracking(row).history[0]?.status, "Envio criado");
  assert.equal(customerPrimaryTracking(row).history.at(-1)?.status, "EM ROTA - CO SAMAMBAIA 01");
});

test("NAO ENTROU NA UNIDADE conta como a caminho, com o texto da transportadora", () => {
  const row = order({
    envioecomBarcode: "12982700003710",
    envioecomStatus: "NAO ENTROU NA UNIDADE - CO SAMAMBAIA 01",
  });
  const situation = getCustomerSituation(row);
  assert.equal(situation.kind, "shipping");
  assert.equal(situation.label, "NAO ENTROU NA UNIDADE - CO SAMAMBAIA 01");
});

test("envio manual: Entregue só após 25 dias (sem EnvioEcom)", () => {
  const daysAgo = (days: number) =>
    new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  const at24 = order({ enviado: true, enviadoAt: daysAgo(24), status: "paid" });
  assert.equal(isManualDeliveredByAge(at24), false);
  assert.equal(getCustomerSituation(at24).label, "Enviado");
  assert.equal(getCustomerSituation(at24).kind, "shipping");

  const at25 = order({ enviado: true, enviadoAt: daysAgo(25), status: "paid" });
  assert.equal(isManualDeliveredByAge(at25), true);
  assert.equal(getCustomerSituation(at25).label, "Entregue");
  assert.equal(getCustomerSituation(at25).kind, "delivered");
});

test("split: todos entregues = Entregue", () => {
  const row = order({
    envioecomPackages: [
      { id: "p1", envioecomStatus: "Entregue" },
      { id: "p2", envioecomStatus: "Objeto entregue" },
    ],
  });
  assert.equal(getCustomerSituation(row).kind, "delivered");
});

test("sync de rastreio no split preserva itens do pacote se a API não mandar", () => {
  const row = order({
    envioecomPackages: [
      { id: "p1", items: [{ productId: "a", productName: "Landerlan", quantity: 1 }] },
      {
        id: "p2",
        envioecomBarcode: "FS-1",
        items: [{ productId: "b", productName: "Tirzec", quantity: 1 }],
      },
    ],
  });
  const merged = mergeTrackingIntoOrder(row, {
    orderId: row.id,
    packages: [
      { id: "p1", envioecomStatus: "Envio criado" },
      { id: "p2", envioecomBarcode: "FS-1", envioecomStatus: "Coletado" },
    ],
  });
  assert.equal(merged.envioecomPackages?.[0].items?.[0].productName, "Landerlan");
  assert.equal(merged.envioecomPackages?.[1].envioecomStatus, "Coletado");
});

test("rastreio SuperFrete aparece sem apagar o status da EnvioEcom de outro pacote", () => {
  const row = order({
    superfreteOrderId: "sf-1",
    superfreteStatus: "released",
    superfreteTracking: "AA923452383BR",
    superfreteServiceId: 1,
  });
  const tracking = customerPrimaryTracking(row);
  assert.equal(tracking.barcode, "AA923452383BR");
  assert.equal(tracking.status, "Aguardando postagem");
  assert.equal(tracking.deliveryMode, "PAC");
  assert.equal(getCustomerSituation(row).label, "Estamos embalando seu pedido");
  assert.equal(hasTrackableShipment(row), true);
  assert.equal(shouldShowShipmentSection(row), true);
  const posted = order({ superfreteStatus: "posted", superfreteTracking: "AA1", superfreteOrderId: "sf-2" });
  assert.equal(getCustomerSituation(posted).kind, "shipping");
});

test("previsão de envio aparece na conta até o pacote sair", () => {
  const waiting = order({ status: "paid", shippingForecastDate: "2026-10-06" });
  assert.equal(customerOrderForecastText(waiting), "Previsão de envio: 06/10/2026");
  assert.deepEqual(customerForecastLines(waiting), ["Previsão de envio: 06/10/2026"]);

  const packing = order({
    status: "paid",
    shippingForecastDate: "2026-10-06",
    envioecomStatus: "Processando envio",
  });
  assert.equal(customerOrderForecastText(packing), "Previsão de envio: 06/10/2026");

  const sent = order({ status: "paid", enviado: true, shippingForecastDate: "2026-10-06" });
  assert.equal(customerOrderForecastText(sent), null);

  const collected = order({
    status: "paid",
    shippingForecastDate: "2026-10-06",
    envioecomStatus: "Coletado",
  });
  assert.equal(customerOrderForecastText(collected), null);

  const cancelled = order({ status: "cancelled", shippingForecastDate: "2026-10-06" });
  assert.equal(customerOrderForecastText(cancelled), null);
  assert.deepEqual(customerForecastLines(cancelled), []);
});

test("previsão de envio no split é por pacote e some só no que já saiu", () => {
  const row = order({
    shippingForecastDate: "2026-10-01",
    envioecomPackages: [
      { id: "minas", packageIndex: 1, shippingForecastDate: "2026-10-06" },
      {
        id: "moto",
        packageIndex: 2,
        shippingForecastDate: "2026-10-08",
        envioecomStatus: "Coletado",
        envioecomBarcode: "FS-1",
      },
    ],
  });
  assert.equal(customerOrderForecastText(row), null);
  assert.equal(customerPackageForecastText(row.envioecomPackages![0]), "Previsão de envio: 06/10/2026");
  assert.equal(customerPackageForecastText(row.envioecomPackages![1]), null);
  assert.deepEqual(customerForecastLines(row), ["Envio 1 — Previsão de envio: 06/10/2026"]);
});
