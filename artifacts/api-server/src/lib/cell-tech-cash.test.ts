import assert from "node:assert/strict";
import test from "node:test";
import { loadCashDayReports, type CellTechCredentials } from "./cell-tech-client";
import {
  buildCashCloseMessage,
  buildFinishedMessage,
  cashDayClose,
  cashDayTotals,
  cellTechOrderMoney,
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
    os: { data: { totais: { total: "280.00", custo: "65.00" }, itens: [{ ...OS_13851_VENDA, data_entrada: "2026-12-26", data_saida: "2026-12-26", nome_situacao: "CONCRETIZADO O.S" }] } },
    osSaida: { data: { itens: [OS_13844] } },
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
    osSaida: {
      data: {
        itens: [
          OS_13844,
          { id: "9", codigo: "13999", data_saida: "2026-12-26", nome_situacao: "Em andamento", valor_total: "90.00", valor_custo: "10.00" },
        ],
      },
    },
    osLista: [OS_13844],
  }));
  assert.equal(totals.osSales, 780);
  assert.equal(totals.daySales, 1129.8);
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
      if (url.searchParams.get("saida_inicio") === "2026-12-26") {
        assert.equal(url.searchParams.get("data_inicio"), "2025-12-31");
        return jsonResponse({ data: { itens: [OS_13844] } });
      }
      return jsonResponse({ data: { itens: [{ ...OS_13851_VENDA, nome_situacao: "CONCRETIZADO O.S", data_saida: "2026-12-26" }] } });
    }
    if (path === "ordens_servicos") {
      if (url.searchParams.get("codigo") === "13844") return jsonResponse({ data: [OS_13844] });
      return jsonResponse({ data: [OS_13844] });
    }
    if (path === "ordens_servicos/13851" || path === "ordens_servicos/422149011") {
      return jsonResponse({ data: path.endsWith("13851") ? { ...OS_13851_VENDA, produtos: [{ produto: { quantidade: "1", valor_custo: "65.00", valor_total: "280.00" } }] } : OS_13844 });
    }
    if (path === "recebimentos") {
      return jsonResponse({ data: RECEBIMENTOS_26, meta: { total_paginas: 1 } });
    }
    if (path === "pagamentos") {
      throw new Error("pagamentos fora");
    }
    return jsonResponse({ data: [] });
  };

  const reports = await loadCashDayReports(creds, "2026-12-26", fetchImpl);
  assert.equal(reportItemsCount(reports.vendas), 105);
  assert.equal(reports.pagamentosOk, false);
  assert.equal(reports.recebimentosOk, true);
  assert.ok(calls.some((call) => call.includes("relatorios/vendas") && call.includes("pagina=2") && call.includes("limite=100")));
  assert.ok(calls.some((call) => call.includes("saida_inicio=2026-12-26") && call.includes("saida_fim=2026-12-26")));
  assert.ok(calls.some((call) => call.includes("/recebimentos")));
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
