import assert from "node:assert/strict";
import test from "node:test";
import { loadCashDayReports, type CellTechCredentials } from "./cell-tech-client";
import {
  buildCashCloseMessage,
  buildFinishedMessage,
  cashDayClose,
  cashDayTotals,
  cellTechOrderMoney,
  cellTechOsCostKnown,
  parseCellTechOrder,
  type CellTechCashDayInput,
} from "./cell-tech-logic";

const creds: CellTechCredentials = {
  accessToken: "token-teste",
  secretAccessToken: "secret-teste",
  usuarioId: "",
  lojaId: "3",
};

const flags = { doneSituationIds: [], workingSituationIds: [] };
const clock = { dayKey: "2026-12-26", year: 2026, month: 12, day: 26, minutes: 10 * 60 };

function venda(partial: Record<string, unknown>): Record<string, unknown> {
  return { valor_custo: "0.00", ...partial };
}

const PV_26 = [
  venda({ id: "1", codigo: "14316", tipo: "PV", valor_total: "269.80", valor_custo: "50.00" }),
  venda({ id: "2", codigo: "14317", tipo: "PV", valor_total: "30.00", valor_custo: "10.00" }),
  venda({ id: "3", codigo: "14318", tipo: "PV", valor_total: "10.00", valor_custo: "8.78" }),
  venda({ id: "4", codigo: "14319", tipo: "PV", valor_total: "40.00", valor_custo: "10.00" }),
];

const OS_13851_VENDA = venda({
  id: "13851",
  codigo: "13851",
  tipo: "OS",
  valor_total: "280.00",
  valor_custo: "65.00",
});

const OS_13844 = {
  id: "422149011",
  codigo: "13844",
  data_entrada: "2026-12-22",
  data_saida: "2026-12-26",
  situacao_id: "7988203",
  nome_situacao: "CONCRETIZADO O.S",
  valor_total: "500.00",
  produtos: [{ produto: { quantidade: "1.00", valor_custo: "200.00", valor_venda: "500.00", valor_total: "500.00" } }],
};

const RECEBIMENTOS_26 = [
  { descricao: "Ordem de serviço de nº 13844", valor: "500.00", taxa_operadora: "15.45", taxa_banco: "0.00", valor_total: "484.55", liquidado: "1", data_liquidacao: "2026-12-26" },
  { descricao: "Venda 14316", valor: "269.80", taxa_operadora: "8.34", taxa_banco: "0.00", valor_total: "261.46", liquidado: "1", data_liquidacao: "2026-12-26" },
  { descricao: "Venda 14317", valor: "30.00", taxa_operadora: "0.93", taxa_banco: "0.00", valor_total: "29.07", liquidado: "1", data_liquidacao: "2026-12-26" },
  { descricao: "Venda 14318", valor: "10.00", taxa_operadora: "0.00", taxa_banco: "0.00", valor_total: "10.00", liquidado: "1", data_liquidacao: "2026-12-26" },
  { descricao: "Venda 14319", valor: "40.00", taxa_operadora: "1.63", taxa_banco: "0.00", valor_total: "38.37", liquidado: "1", data_liquidacao: "2026-12-26" },
  { descricao: "Ordem de serviço de nº 13851", valor: "280.00", taxa_operadora: "11.40", taxa_banco: "0.00", valor_total: "268.60", liquidado: "1", data_liquidacao: "2026-12-26" },
];

function day26(extra: Partial<CellTechCashDayInput> = {}): CellTechCashDayInput {
  return {
    dayKey: "2026-12-26",
    vendas: {
      data: {
        totais: { total: "629.80", custo: "143.78" },
        itens: [...PV_26, OS_13851_VENDA],
      },
    },
    produtos: { data: { totais: { custo_total: "78.78" }, itens: [] } },
    os: { data: { totais: { total: "280.00", custo: "65.00" }, itens: [{ ...OS_13851_VENDA, data_entrada: "2026-12-26", nome_situacao: "CONCRETIZADO O.S" }] } },
    osLista: [OS_13844],
    osDetalhes: [OS_13844],
    recebimentos: RECEBIMENTOS_26,
    pagamentos: [],
    recebimentosOk: true,
    pagamentosOk: true,
    ...extra,
  };
}

test("OS aninhada lê custo unitário vezes a quantidade", () => {
  const nestedOne = cellTechOrderMoney({
    valor_total: "500.00",
    produtos: [{ produto: { quantidade: "1.00", valor_custo: "200.00", valor_venda: "500.00", valor_total: "500.00" } }],
  });
  assert.equal(nestedOne.partsCost, 200);
  assert.equal(nestedOne.profit, 300);

  const nestedQty = cellTechOrderMoney({
    valor_total: "160.00",
    produtos: [{ produto: { quantidade: "2.00", valor_custo: "10.00", valor_venda: "50.00", valor_total: "100.00" } }],
    servicos: [{ servico: { quantidade: "1.00", valor_venda: "60.00", valor_total: "60.00", nome_servico: "Mão de obra" } }],
  });
  assert.equal(nestedQty.partsCost, 20);
  assert.equal(nestedQty.profit, 140);

  const flatQty = cellTechOrderMoney({
    produtos: [{ quantidade: 2, valor_custo: "10.00", valor_total: "80.00", nome_produto: "Tela" }],
    servicos: [{ valor_total: "50.00", nome_servico: "Mão de obra" }],
  });
  assert.equal(flatQty.partsCost, 20);
  assert.equal(flatQty.profit, 110);

  const headerWins = cellTechOrderMoney({
    valor_total: "180.00",
    desconto_valor: "20.00",
    valor_frete: "10.00",
    produtos: [{ produto: { quantidade: "1.00", valor_custo: "40.00", valor_total: "190.00" } }],
  });
  assert.equal(headerWins.partsCost, 40);
  assert.equal(headerWins.profit, 140);

  const order = parseCellTechOrder({
    id: "422149011",
    codigo: "13844",
    nome_cliente: "Cliente",
    nome_situacao: "CONCRETIZADO O.S",
    data_conclusao: "2026-12-26",
    valor_total: "500.00",
    produtos: [{ produto: { quantidade: "1.00", valor_custo: "200.00", valor_total: "500.00" } }],
  }, flags, clock);
  assert.equal(order?.partsCost, 200);
  assert.equal(order?.profit, 300);
  assert.match(buildFinishedMessage(order!), /Custo das peças: R\$\s*200,00/);
  assert.match(buildFinishedMessage(order!), /Lucro da OS: R\$\s*300,00/);
  assert.doesNotMatch(buildFinishedMessage(order!), /não veio/);
});

test("fechamento de 26/12/2026 separa balcão e OS, inclui a OS 13844 e apura o líquido", () => {
  const totals = cashDayClose(day26());
  assert.equal(totals.sales, 349.8);
  assert.equal(totals.osSales, 780);
  assert.equal(totals.daySales, 1129.8);
  assert.equal(totals.costs, 343.78);
  assert.equal(totals.salesProfit, 271.02);
  assert.equal(totals.osProfit, 515);
  assert.equal(totals.grossProfit, 786.02);
  assert.equal(totals.fees, 37.75);
  assert.equal(totals.expenses, 0);
  assert.equal(totals.netProfit, 748.27);
  assert.equal(totals.feesKnown, true);
  assert.equal(totals.expensesKnown, true);

  const mixed = cashDayTotals(
    { data: { totais: { total: "629.80" }, itens: [...PV_26, OS_13851_VENDA] } },
    { data: { totais: { custo_total: "78.78" } } },
    { data: { totais: { total: "280.00" }, itens: [OS_13851_VENDA] } },
  );
  assert.equal(mixed.sales, 349.8);
  assert.equal(mixed.osSales, 280);
  assert.equal(mixed.daySales, 629.8);

  const message = buildCashCloseMessage("2026-12-26", "Caixa", totals);
  assert.match(message, /Vendas de balcão do dia: R\$\s*349,80/);
  assert.match(message, /Vendas de OS do dia: R\$\s*780,00/);
  assert.match(message, /Total bruto do dia: R\$\s*1\.129,80/);
  assert.match(message, /Lucro bruto do dia: R\$\s*786,02/);
  assert.match(message, /Taxas de cartão e banco: R\$\s*37,75/);
  assert.match(message, /Despesas pagas do dia: R\$\s*0,00/);
  assert.match(message, /Lucro líquido do dia: R\$\s*748,27/);
  assert.doesNotMatch(message, /Lucro líquido do dia: R\$\s*786,02/);
});

test("despesa paga no dia entra no líquido e falha parcial não chama bruto de líquido", () => {
  const withExpense = cashDayClose(day26({
    pagamentos: [{ descricao: "Aluguel", valor: "100.00", valor_total: "100.00", liquidado: "1", data_liquidacao: "2026-12-26" }],
  }));
  assert.equal(withExpense.expenses, 100);
  assert.equal(withExpense.netProfit, 648.27);

  const noFees = cashDayClose(day26({
    recebimentos: [],
    recebimentosOk: false,
  }));
  assert.equal(noFees.grossProfit, 786.02);
  assert.equal(noFees.netProfit, null);
  assert.equal(noFees.feesKnown, false);
  const message = buildCashCloseMessage("2026-12-26", "Caixa", noFees);
  assert.match(message, /Lucro bruto do dia: R\$\s*786,02/);
  assert.match(message, /Taxas de cartão e banco: não vieram/);
  assert.match(message, /Lucro líquido do dia: não apurado/);
  assert.doesNotMatch(message, /Lucro líquido do dia: R\$/);
});

test("OS aberta com saída prevista hoje não entra no caixa", () => {
  const totals = cashDayClose(day26({
    osLista: [
      OS_13844,
      { id: "9", codigo: "13999", data_saida: "2026-12-26", nome_situacao: "Em andamento", valor_total: "90.00", valor_custo: "10.00" },
    ],
  }));
  assert.equal(totals.osSales, 780);
  assert.equal(totals.daySales, 1129.8);
});

test("osDetalhes não adiciona OS de outro dia e osLista sem saída de hoje fica de fora", () => {
  const oldClosed = {
    id: "1",
    codigo: "13000",
    data_entrada: "2026-11-01",
    nome_situacao: "CONCRETIZADO O.S",
    valor_total: "999.00",
    valor_custo: "10.00",
  };
  const otherDay = {
    id: "2",
    codigo: "13001",
    data_saida: "2026-12-20",
    nome_situacao: "CONCRETIZADO O.S",
    valor_total: "150.00",
    valor_custo: "20.00",
  };
  const totals = cashDayClose(day26({
    osLista: [OS_13844, oldClosed, otherDay],
    osDetalhes: [OS_13844, oldClosed, otherDay],
    osSaida: { data: { itens: [oldClosed, otherDay] } },
  }));
  assert.equal(totals.osSales, 780);
  assert.equal(totals.daySales, 1129.8);
  assert.equal(totals.costs, 343.78);
});

test("lançamento não liquidado não entra nas taxas nem nas despesas", () => {
  const totals = cashDayClose(day26({
    recebimentos: [
      ...RECEBIMENTOS_26,
      { descricao: "Venda pendente", valor: "80.00", taxa_operadora: "9.99", taxa_banco: "0.00", valor_total: "70.01", liquidado: "0", data_liquidacao: "2026-12-26" },
    ],
    pagamentos: [
      { descricao: "Aluguel", valor: "40.00", valor_total: "40.00", liquidado: "1", data_liquidacao: "2026-12-26" },
      { descricao: "Conta aberta", valor: "70.00", valor_total: "70.00", liquidado: "0", data_liquidacao: "2026-12-26" },
    ],
  }));
  assert.equal(totals.fees, 37.75);
  assert.equal(totals.expenses, 40);
  assert.equal(totals.netProfit, 708.27);
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("loadCashDayReports pagina vendas, busca OS pela saída e não quebra com falha parcial", async () => {
  const calls: string[] = [];
  const pageOne = Array.from({ length: 100 }, (_, index) => venda({
    id: String(index + 1),
    codigo: String(20000 + index),
    tipo: "PV",
    valor_total: "1.00",
    valor_custo: "0.40",
  }));
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}?${url.searchParams.toString()}`);
    const path = url.pathname.replace("/api/", "");
    const page = url.searchParams.get("pagina") || "1";
    if (path === "relatorios/vendas") {
      assert.equal(url.searchParams.get("limite"), "100");
      if (page === "1") {
        return jsonResponse({
          meta: { total_paginas: 2, pagina: 1, limite: 100 },
          data: { totais: { total: "629.80" }, itens: pageOne },
        });
      }
      return jsonResponse({
        meta: { total_paginas: 2, pagina: 2, limite: 100 },
        data: { totais: { total: "629.80" }, itens: [...PV_26, OS_13851_VENDA] },
      });
    }
    if (path === "relatorios/produtos_vendidos") {
      return jsonResponse({ data: { totais: { custo_total: "78.78" }, itens: [] } });
    }
    if (path === "relatorios/ordens_servicos" || path === "relatorios/ordens_de_servico") {
      assert.equal(url.searchParams.has("saida_inicio"), false);
      assert.equal(url.searchParams.get("data_inicio"), "2026-12-26");
      return jsonResponse({ data: { itens: [{ ...OS_13851_VENDA, nome_situacao: "CONCRETIZADO O.S" }] } });
    }
    if (path === "ordens_servicos") {
      if (url.searchParams.get("codigo") === "13844") {
        assert.equal(url.searchParams.get("limite"), "20");
        assert.equal(url.searchParams.get("pagina"), "1");
        return jsonResponse({ data: [OS_13844] });
      }
      return jsonResponse({ data: [OS_13844] });
    }
    if (path === "ordens_servicos/13851" || path === "ordens_servicos/422149011") {
      return jsonResponse({ data: path.endsWith("13851") ? { ...OS_13851_VENDA, produtos: [{ produto: { quantidade: "1", valor_custo: "65.00", valor_total: "280.00" } }] } : OS_13844 });
    }
    if (path === "recebimentos") {
      assert.equal(url.searchParams.has("liquidado"), false);
      return jsonResponse({ data: RECEBIMENTOS_26, meta: { total_paginas: 1 } });
    }
    if (path === "pagamentos") {
      assert.equal(url.searchParams.has("liquidado"), false);
      throw new Error("pagamentos fora");
    }
    return jsonResponse({ data: [] });
  };

  const reports = await loadCashDayReports(creds, "2026-12-26", fetchImpl);
  assert.equal(reportItemsCount(reports.vendas), 105);
  assert.equal(reports.pagamentosOk, false);
  assert.equal(reports.recebimentosOk, true);
  assert.ok(calls.some((call) => call.includes("relatorios/vendas") && call.includes("pagina=2") && call.includes("limite=100")));
  assert.equal(calls.some((call) => call.includes("saida_inicio=")), false);
  assert.ok(calls.some((call) => call.includes("/recebimentos")));
  assert.ok(calls.some((call) => call.includes("/pagamentos")));
  assert.equal(calls.some((call) => call.includes("liquidado=")), false);
  assert.equal(calls.some((call) => call.includes("limite=1&") || call.endsWith("limite=1")), false);

  const totals = cashDayClose(reports);
  assert.equal(totals.sales, 449.8);
  assert.equal(totals.osSales, 780);
  assert.equal(totals.fees, 37.75);
  assert.equal(totals.expensesKnown, false);
  assert.equal(totals.netProfit, null);
  const message = buildCashCloseMessage("2026-12-26", "Caixa", totals);
  assert.match(message, /Despesas pagas do dia: não vieram/);
  assert.match(message, /Lucro líquido do dia: não apurado/);
});

function reportItemsCount(body: unknown): number {
  const root = body && typeof body === "object" ? body as { data?: { itens?: unknown[] } } : null;
  return root?.data?.itens?.length ?? 0;
}

test("loadOsByCodes fica só com o código pedido e a lista de saída segue depois de página com outro dia", async () => {
  const calls: string[] = [];
  const leaked = Array.from({ length: 100 }, (_, index) => ({
    id: String(9000 + index),
    codigo: String(11000 + index),
    data_saida: "2026-12-01",
    nome_situacao: "CONCRETIZADO O.S",
    valor_total: "10.00",
    valor_custo: "1.00",
  }));
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}?${url.searchParams.toString()}`);
    const path = url.pathname.replace("/api/", "");
    if (path === "relatorios/vendas") {
      return jsonResponse({ data: { itens: [...PV_26, OS_13851_VENDA] } });
    }
    if (path === "relatorios/produtos_vendidos") {
      return jsonResponse({ data: { totais: { custo_total: "78.78" }, itens: [] } });
    }
    if (path === "relatorios/ordens_servicos" || path === "relatorios/ordens_de_servico") {
      return jsonResponse({ data: { itens: [{ ...OS_13851_VENDA, nome_situacao: "CONCRETIZADO O.S" }] } });
    }
    if (path === "ordens_servicos") {
      if (url.searchParams.get("codigo")) {
        assert.equal(url.searchParams.get("limite"), "20");
        return jsonResponse({
          data: [
            { id: "8", codigo: "10001", data_saida: "2026-12-26", nome_situacao: "CONCRETIZADO O.S", valor_total: "999.00", valor_custo: "1.00" },
            OS_13844,
          ],
        });
      }
      const page = url.searchParams.get("pagina") || "1";
      if (page === "1") {
        return jsonResponse({
          meta: { total_paginas: 2, pagina: 1 },
          data: leaked,
        });
      }
      return jsonResponse({
        meta: { total_paginas: 2, pagina: 2 },
        data: [OS_13844],
      });
    }
    if (path.startsWith("ordens_servicos/")) {
      return jsonResponse({ data: OS_13844 });
    }
    if (path === "recebimentos") {
      assert.equal(url.searchParams.has("liquidado"), false);
      return jsonResponse({
        data: [
          ...RECEBIMENTOS_26,
          { descricao: "Venda aberta", valor: "15.00", taxa_operadora: "1.00", valor_total: "14.00", liquidado: "0", data_liquidacao: "2026-12-26" },
        ],
      });
    }
    if (path === "pagamentos") {
      assert.equal(url.searchParams.has("liquidado"), false);
      return jsonResponse({
        data: [
          { descricao: "Pago", valor: "12.00", valor_total: "12.00", liquidado: "1", data_liquidacao: "2026-12-26" },
          { descricao: "Aberto", valor: "90.00", valor_total: "90.00", liquidado: "0", data_liquidacao: "2026-12-26" },
        ],
      });
    }
    return jsonResponse({ data: [] });
  };

  const reports = await loadCashDayReports(creds, "2026-12-26", fetchImpl);
  assert.equal(reports.osLista.some((row) => String(row.codigo) === "10001"), false);
  assert.equal(reports.osLista.some((row) => String(row.codigo) === "13844"), true);
  assert.equal(reports.osLista.some((row) => String(row.codigo) === "11000"), false);
  assert.equal(calls.filter((call) => call.includes("/ordens_servicos?") && call.includes("data_inicio_e=")).length, 2);
  const totals = cashDayClose(reports);
  assert.equal(totals.osSales, 780);
  assert.equal(totals.fees, 37.75);
  assert.equal(totals.expenses, 12);
  assert.equal(totals.netProfit, 736.27);
});

test("custo ausente não vira zero, parcela de outro dia não reconta a OS e situação marcada fecha", () => {
  assert.equal(cellTechOsCostKnown({ valor_total: "500.00" }), false);
  assert.equal(cellTechOsCostKnown({ valor_total: "90.00", produtos: [] }), true);

  const missingCost = cashDayClose(day26({
    osLista: [
      OS_13844,
      { id: "77", codigo: "13877", data_saida: "2026-12-26", nome_situacao: "CONCRETIZADO O.S", valor_total: "80.00" },
    ],
  }));
  assert.equal(missingCost.osSales, 860);
  assert.equal(missingCost.costs, null);
  assert.equal(missingCost.grossProfit, null);
  assert.equal(missingCost.netProfit, null);

  const laterInstallment = cashDayClose(day26({
    osLista: [
      OS_13844,
      { id: "55", codigo: "13700", data_saida: "2026-12-20", nome_situacao: "CONCRETIZADO O.S", valor_total: "400.00", valor_custo: "50.00" },
    ],
    recebimentos: [
      ...RECEBIMENTOS_26,
      { descricao: "Ordem de serviço de nº 13700", valor: "100.00", taxa_operadora: "3.00", taxa_banco: "0.00", valor_total: "97.00", liquidado: "1", data_liquidacao: "2026-12-26" },
    ],
  }));
  assert.equal(laterInstallment.osSales, 780);
  assert.equal(laterInstallment.fees, 40.75);

  const marked = cashDayClose(day26({
    doneSituationIds: ["55"],
    osLista: [
      OS_13844,
      { id: "88", codigo: "13888", situacao_id: "55", data_saida: "2026-12-26", nome_situacao: "Pronto na bancada", valor_total: "50.00", valor_custo: "10.00" },
    ],
  }));
  assert.equal(marked.osSales, 830);

  const nested = cashDayClose(day26({
    doneSituationIds: ["55"],
    osLista: [
      OS_13844,
      { id: "89", codigo: "13889", situacao: { id: "55", nome: "Pronto na bancada" }, data_saida: "2026-12-26", valor_total: "40.00", valor_custo: "5.00" },
    ],
  }));
  assert.equal(nested.osSales, 820);
});

test("página seguinte de recebimentos que falha não fecha o líquido", async () => {
  const pageOne = Array.from({ length: 100 }, (_, index) => ({
    descricao: index === 0 ? "Ordem de serviço de nº 13844" : `Venda ${index}`,
    valor: index === 0 ? "500.00" : "1.00",
    taxa_operadora: "0.00",
    taxa_banco: "0.00",
    valor_total: index === 0 ? "500.00" : "1.00",
    liquidado: "1",
    data_liquidacao: "2026-12-26",
  }));
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/", "");
    const page = url.searchParams.get("pagina") || "1";
    if (path === "relatorios/vendas") return jsonResponse({ data: { itens: [...PV_26, OS_13851_VENDA] } });
    if (path === "relatorios/produtos_vendidos") return jsonResponse({ data: { itens: [] } });
    if (path === "relatorios/ordens_servicos" || path === "relatorios/ordens_de_servico") {
      return jsonResponse({ data: { itens: [{ ...OS_13851_VENDA, nome_situacao: "CONCRETIZADO O.S" }] } });
    }
    if (path === "ordens_servicos") {
      if (url.searchParams.get("codigo") === "13844") return jsonResponse({ data: [OS_13844] });
      return jsonResponse({ data: [] });
    }
    if (path.startsWith("ordens_servicos/")) return jsonResponse({ data: OS_13844 });
    if (path === "recebimentos") {
      if (page === "1") return jsonResponse({ meta: { total_paginas: 2 }, data: pageOne });
      throw new Error("recebimentos pagina 2 fora");
    }
    if (path === "pagamentos") return jsonResponse({ data: [] });
    return jsonResponse({ data: [] });
  };
  const reports = await loadCashDayReports(creds, "2026-12-26", fetchImpl);
  assert.equal(reports.recebimentosOk, false);
  assert.equal(reports.recebimentos.length, 100);
  const totals = cashDayClose(reports);
  assert.equal(totals.feesKnown, false);
  assert.equal(totals.netProfit, null);
  assert.equal(totals.osSales, 780);
});

test("página seguinte de vendas que falha mantém a primeira e detalhe de outra OS não entra", async () => {
  const pageOne = Array.from({ length: 100 }, (_, index) => venda({
    id: String(index + 1),
    codigo: String(20000 + index),
    tipo: "PV",
    valor_total: "1.00",
    valor_custo: "0.40",
  }));
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/", "");
    const page = url.searchParams.get("pagina") || "1";
    if (path === "relatorios/vendas") {
      if (page === "1") {
        return jsonResponse({ meta: { total_paginas: 2 }, data: { itens: pageOne } });
      }
      throw new Error("pagina 2 fora");
    }
    if (path === "relatorios/produtos_vendidos") return jsonResponse({ data: { itens: [] } });
    if (path === "relatorios/ordens_servicos" || path === "relatorios/ordens_de_servico") {
      return jsonResponse({ data: { itens: [] } });
    }
    if (path === "ordens_servicos") return jsonResponse({ data: [] });
    if (path === "recebimentos" || path === "pagamentos") return jsonResponse({ data: [] });
    return jsonResponse({ data: [] });
  };
  const reports = await loadCashDayReports(creds, "2026-12-26", fetchImpl);
  assert.equal(reportItemsCount(reports.vendas), 100);
  const totals = cashDayClose(reports);
  assert.equal(reports.vendasOk, false);
  assert.equal(totals.sales, null);
  assert.equal(totals.daySales, null);
  assert.equal(totals.grossProfit, null);
  assert.equal(totals.netProfit, null);
  assert.equal(totals.incomplete, true);
  assert.equal(totals.osSales, 0);

  const unmatched = cashDayClose(day26({
    osDetalhes: [{ id: "999", codigo: "13000", valor_total: "999.00", valor_custo: "1.00", produtos: [] }],
  }));
  assert.equal(unmatched.osSales, 780);
  assert.equal(unmatched.daySales, 1129.8);
});

test("página seguinte da lista de OS que falha mantém as OS já lidas", async () => {
  const pageOne = Array.from({ length: 99 }, (_, index) => ({
    id: String(7000 + index),
    codigo: String(12000 + index),
    data_saida: "2026-12-01",
    nome_situacao: "CONCRETIZADO O.S",
    valor_total: "10.00",
    valor_custo: "1.00",
  }));
  pageOne.push({
    id: "422149099",
    codigo: "13890",
    data_saida: "2026-12-26",
    nome_situacao: "CONCRETIZADO O.S",
    valor_total: "70.00",
    valor_custo: "20.00",
  });
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/", "");
    const page = url.searchParams.get("pagina") || "1";
    if (path === "relatorios/vendas") return jsonResponse({ data: { itens: PV_26 } });
    if (path === "relatorios/produtos_vendidos") return jsonResponse({ data: { itens: [] } });
    if (path === "relatorios/ordens_servicos" || path === "relatorios/ordens_de_servico") {
      return jsonResponse({ data: { itens: [] } });
    }
    if (path === "ordens_servicos") {
      if (page === "1") return jsonResponse({ meta: { total_paginas: 2 }, data: pageOne });
      throw new Error("os pagina 2 fora");
    }
    if (path === "recebimentos" || path === "pagamentos") return jsonResponse({ data: [] });
    return jsonResponse({ data: [] });
  };
  const reports = await loadCashDayReports(creds, "2026-12-26", fetchImpl);
  assert.equal(reports.osLista.some((row) => String(row.codigo) === "13890"), true);
  assert.equal(reports.osLista.some((row) => String(row.codigo) === "12000"), false);
  const totals = cashDayClose(reports);
  assert.equal(reports.osListaOk, false);
  assert.equal(totals.osSales, 70);
  assert.equal(totals.sales, 349.8);
  assert.equal(totals.daySales, null);
  assert.equal(totals.grossProfit, null);
  assert.equal(totals.netProfit, null);
  assert.equal(totals.incomplete, true);
  assert.match(buildCashCloseMessage("2026-12-26", "Caixa", totals), /relatório do dia veio incompleto/);
});

test("falha de vendas não fecha balcão, total nem líquido", () => {
  const totals = cashDayClose(day26({
    vendas: null,
    vendasOk: false,
    produtos: { data: { totais: { lucro: "486.02", custo_total: "100.00" }, itens: [] } },
  }));
  assert.equal(totals.sales, null);
  assert.equal(totals.salesProfit, null);
  assert.equal(totals.osSales, 780);
  assert.equal(totals.daySales, null);
  assert.equal(totals.costs, null);
  assert.equal(totals.grossProfit, null);
  assert.equal(totals.netProfit, null);
  const message = buildCashCloseMessage("2026-12-26", "Caixa", totals);
  assert.match(message, /Vendas de balcão do dia: não veio/);
  assert.match(message, /Lucro bruto de balcão do dia: não veio/);
  assert.match(message, /Vendas de OS do dia: R\$\s*780,00/);
  assert.match(message, /Total bruto do dia: não veio/);
  assert.match(message, /Lucro bruto do dia: não veio/);
  assert.match(message, /Lucro líquido do dia: não apurado \(relatório incompleto\)/);
  assert.doesNotMatch(message, /Lucro bruto de balcão do dia: R\$/);
  assert.doesNotMatch(message, /Lucro líquido do dia: R\$/);
});

test("OS aberta com sinal não entra no fechamento e SEM REPARO também não", () => {
  const openDeposit = cashDayClose(day26({
    osLista: [
      OS_13844,
      { id: "40", codigo: "13940", nome_situacao: "Em andamento", valor_total: "400.00", valor_custo: "80.00" },
    ],
    recebimentos: [
      ...RECEBIMENTOS_26,
      { descricao: "Ordem de serviço de nº 13940", valor: "100.00", taxa_operadora: "0.00", taxa_banco: "0.00", valor_total: "100.00", liquidado: "1", data_liquidacao: "2026-12-26" },
    ],
  }));
  assert.equal(openDeposit.osSales, 780);

  const noRepair = cashDayClose(day26({
    osLista: [
      OS_13844,
      { id: "41", codigo: "13941", data_saida: "2026-12-26", nome_situacao: "SEM REPARO", valor_total: "90.00", valor_custo: "10.00" },
    ],
  }));
  assert.equal(noRepair.osSales, 780);

  const salesOpen = cashDayClose(day26({
    vendas: {
      data: {
        itens: [
          ...PV_26,
          OS_13851_VENDA,
          { id: "42", codigo: "13942", tipo: "OS", nome_situacao: "Em andamento", valor_total: "150.00", valor_custo: "20.00" },
        ],
      },
    },
  }));
  assert.equal(salesOpen.sales, 349.8);
  assert.equal(salesOpen.osSales, 780);

  const salesNoRepair = cashDayClose(day26({
    vendas: {
      data: {
        itens: [
          ...PV_26,
          OS_13851_VENDA,
          { id: "43", codigo: "13943", tipo: "OS", valor_total: "90.00", valor_custo: "10.00" },
        ],
      },
    },
    osLista: [
      OS_13844,
      { id: "43", codigo: "13943", data_saida: "2026-12-26", situacao: { nome: "SEM REPARO" }, valor_total: "90.00", valor_custo: "10.00" },
    ],
  }));
  assert.equal(salesNoRepair.sales, 349.8);
  assert.equal(salesNoRepair.osSales, 780);
});

test("tipo O.S. e linha sem tipo com código de OS não entram no balcão", () => {
  const dotted = cashDayClose(day26({
    vendas: {
      data: {
        itens: [
          ...PV_26,
          { ...OS_13851_VENDA, tipo: "O.S." },
        ],
      },
    },
  }));
  assert.equal(dotted.sales, 349.8);
  assert.equal(dotted.osSales, 780);

  const untyped = cashDayClose(day26({
    vendas: {
      data: {
        itens: [
          ...PV_26,
          { id: "13851", codigo: "13851", valor_total: "280.00", valor_custo: "65.00" },
        ],
      },
    },
  }));
  assert.equal(untyped.sales, 349.8);
  assert.equal(untyped.osSales, 780);
  assert.equal(untyped.daySales, 1129.8);
});

test("custo parcial das peças fica sem valor", () => {
  const partial = cellTechOrderMoney({
    valor_total: "300.00",
    valor_custo: "90.00",
    produtos: [
      { produto: { quantidade: "1", valor_custo: "50.00", valor_total: "100.00" } },
      { produto: { quantidade: "1", valor_total: "200.00" } },
    ],
  });
  assert.equal(partial.partsCost, null);
  assert.equal(partial.profit, null);
  const zeroOk = cellTechOrderMoney({
    valor_total: "80.00",
    produtos: [
      { quantidade: "1", valor_custo: "0.00", valor_total: "30.00" },
      { quantidade: "1", valor_custo: "10.00", valor_total: "50.00" },
    ],
  });
  assert.equal(zeroOk.partsCost, 10);
  assert.equal(zeroOk.profit, 70);
});

test("linhas sem custo usam o valor_custo do cabeçalho", () => {
  const headerOnly = cellTechOrderMoney({
    valor_total: "280.00",
    valor_custo: "65.00",
    produtos: [
      { produto: { quantidade: "1", valor_total: "180.00", nome_produto: "Tela" } },
      { produto: { quantidade: "1", valor_total: "100.00", nome_produto: "Bateria" } },
    ],
  });
  assert.equal(headerOnly.partsCost, 65);
  assert.equal(headerOnly.profit, 215);

  const order = parseCellTechOrder({
    id: "13851",
    codigo: "13851",
    nome_cliente: "Cliente",
    nome_situacao: "CONCRETIZADO O.S",
    data_conclusao: "2026-12-26",
    valor_total: "280.00",
    valor_custo: "65.00",
    produtos: [{ produto: { quantidade: "1", valor_total: "280.00" } }],
  }, flags, clock);
  assert.equal(order?.partsCost, 65);
  assert.equal(order?.profit, 215);
  assert.match(buildFinishedMessage(order!), /Custo das peças: R\$\s*65,00/);
});

test("página seguinte do relatório de OS que falha não fecha o total do dia", async () => {
  const pageOne = Array.from({ length: 100 }, (_, index) => ({
    id: String(8000 + index),
    codigo: String(13000 + index),
    data_saida: "2026-12-26",
    nome_situacao: "CONCRETIZADO O.S",
    valor_total: "10.00",
    valor_custo: "1.00",
  }));
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/", "");
    const page = url.searchParams.get("pagina") || "1";
    if (path === "relatorios/vendas") return jsonResponse({ data: { itens: PV_26 } });
    if (path === "relatorios/produtos_vendidos") return jsonResponse({ data: { itens: [] } });
    if (path === "relatorios/ordens_servicos" || path === "relatorios/ordens_de_servico") {
      if (page === "1") {
        return jsonResponse({ meta: { total_paginas: 2 }, data: { itens: pageOne } });
      }
      throw new Error("os relatorio pagina 2 fora");
    }
    if (path === "ordens_servicos") return jsonResponse({ data: [] });
    if (path === "recebimentos" || path === "pagamentos") return jsonResponse({ data: [] });
    return jsonResponse({ data: [] });
  };
  const reports = await loadCashDayReports(creds, "2026-12-26", fetchImpl);
  assert.equal(reports.osOk, false);
  assert.equal(reportItemsCount(reports.os), 100);
  const totals = cashDayClose(reports);
  assert.equal(totals.osSales, 1000);
  assert.equal(totals.sales, 349.8);
  assert.equal(totals.daySales, null);
  assert.equal(totals.grossProfit, null);
  assert.equal(totals.netProfit, null);
  assert.equal(totals.incomplete, true);
  assert.match(buildCashCloseMessage("2026-12-26", "Caixa", totals), /relatório do dia veio incompleto/);
});

test("semana continua somando OS uma vez e o mês segue no DRE", () => {
  const weekSales = cashDayTotals(
    { totais: { valor_total: "1000.00", custo_total: "400.00" } },
    null,
    { totais: { valor_total: "200.00", custo: "50.00" } },
  );
  assert.equal(weekSales.sales, 1000);
  assert.equal(weekSales.osSales, 200);
  assert.equal(weekSales.salesProfit, 600);
});
