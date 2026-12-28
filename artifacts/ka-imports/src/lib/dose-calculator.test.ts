import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateDose,
  formatFraction,
  frac,
  isAmbiguousDot,
  parseAmount,
  type DoseInput,
  type DoseResult,
} from "./dose-calculator";

function run(input: Partial<DoseInput>): DoseResult {
  const out = calculateDose({
    vial: "10",
    vialUnit: "mg",
    diluentMl: "2",
    dose: "1",
    doseUnit: "mg",
    syringeUnits: 100,
    ...input,
  });
  if (!out.ok) throw new Error(`erro inesperado: ${out.error}`);
  return out.result;
}

const f = (value: Parameters<typeof formatFraction>[0], decimals = 4) => formatFraction(value, decimals);

test("lê números com vírgula ou ponto, até 4 casas", () => {
  assert.equal(f(parseAmount("2,5")!), "2,5");
  assert.equal(f(parseAmount("2.5")!), "2,5");
  assert.equal(f(parseAmount("0,0001")!), "0,0001");
  assert.equal(f(parseAmount(",5")!), "0,5");
  assert.equal(f(parseAmount(" 15 ")!), "15");
  for (const bad of ["", "0", "0,0", "-1", "abc", "1,23456", "1e3", "1,2,3", "1.000,5"]) {
    assert.equal(parseAmount(bad), null, bad);
  }
});

test("sem erro de ponto flutuante: 0,1 mg em 0,1 mL de um frasco de 0,3 mg", () => {
  const r = run({ vial: "0,3", diluentMl: "0,1", dose: "0,1", syringeUnits: 30 });
  // 0,1 × 0,1 × 100 ÷ 0,3 = 3,3333...
  assert.equal(f(r.units, 2), "3,33");
  assert.equal(f(r.concentrationPerMl), "3");
  assert.equal(r.fullDoses, 3n);
  assert.equal(f(r.leftover), "0");
});

test("15 mg, 2 mL, dose 2,5 mg, seringa 50 un (igual à referência: 33 un, 6 doses)", () => {
  const r = run({ vial: "15", diluentMl: "2", dose: "2,5", syringeUnits: 50 });
  assert.equal(f(r.concentrationPerMl), "7,5");
  assert.equal(f(r.volumeMl), "0,3333");
  assert.equal(f(r.units, 2), "33,33");
  assert.equal(r.nearestMark, 33n);
  assert.equal(f(r.doseAtMark), "2,475");
  assert.equal(f(r.markDiffPercent, 2), "-1");
  assert.equal(r.fullDoses, 6n);
  assert.equal(f(r.leftover), "0");
  assert.equal(r.fitsSyringe, true);
});

test("10 mg, 3 mL, dose 1,7 mg: 51 un exatas, 5 doses inteiras e sobra 1,5 mg", () => {
  const r = run({ vial: "10", diluentMl: "3", dose: "1,7", syringeUnits: 50 });
  assert.equal(f(r.concentrationPerMl, 2), "3,33");
  assert.equal(f(r.volumeMl), "0,51");
  assert.equal(f(r.units, 2), "51");
  assert.equal(r.fitsSyringe, false);
  assert.equal(r.biggerSyringe, 100);
  assert.equal(r.fullDoses, 5n);
  assert.equal(f(r.dosesExact, 2), "5,88");
  assert.equal(f(r.leftover), "1,5");
});

test("10 mg, 3 mL, dose 0,625 mg: 18,75 un (a referência mostra 19)", () => {
  const r = run({ vial: "10", diluentMl: "3", dose: "0,625" });
  assert.equal(f(r.volumeMl), "0,1875");
  assert.equal(f(r.units, 2), "18,75");
  assert.equal(r.nearestMark, 19n);
  assert.equal(f(r.doseAtMark), "0,6333");
  assert.equal(f(r.markDiffPercent, 2), "1,33");
  assert.equal(r.fullDoses, 16n);
});

test("10 mg, 3 mL, dose 0,25 mg: 7,5 un; marca 8 dá 6,67% a mais", () => {
  const r = run({ vial: "10", diluentMl: "3", dose: "0,25", syringeUnits: 30 });
  assert.equal(f(r.units, 2), "7,5");
  assert.equal(r.nearestMark, 8n);
  assert.equal(f(r.doseAtMark), "0,2667");
  assert.equal(f(r.markDiffPercent, 2), "6,67");
  assert.equal(r.fullDoses, 40n);
});

test("dose em mcg: 5 mg, 2 mL, 250 mcg na seringa de 30 un", () => {
  const r = run({ vial: "5", diluentMl: "2", dose: "250", doseUnit: "mcg", syringeUnits: 30 });
  assert.equal(f(r.concentrationPerMl), "2,5");
  assert.equal(f(r.concentrationMcgPerMl!), "2.500");
  assert.equal(f(r.volumeMl), "0,1");
  assert.equal(f(r.units, 2), "10");
  assert.equal(r.fullDoses, 20n);
  assert.equal(f(r.perSyringeUnit), "0,025");
});

test("frasco em mcg e dose em mg dão a mesma conta", () => {
  const a = run({ vial: "5000", vialUnit: "mcg", diluentMl: "2", dose: "0,25" });
  const b = run({ vial: "5", diluentMl: "2", dose: "250", doseUnit: "mcg" });
  assert.equal(f(a.units, 4), f(b.units, 4));
});

test("2 mg, 1 mL, 50 mcg: 2,5 un; a marca 3 dá 20% a mais", () => {
  const r = run({ vial: "2", diluentMl: "1", dose: "50", doseUnit: "mcg", syringeUnits: 30 });
  assert.equal(f(r.units, 2), "2,5");
  assert.equal(r.nearestMark, 3n);
  assert.equal(f(r.markDiffPercent, 2), "20");
});

test("UI: 10 UI em 1 mL, dose 2 UI = 20 un, 5 doses", () => {
  const r = run({ vial: "10", vialUnit: "UI", diluentMl: "1", dose: "2", doseUnit: "UI" });
  assert.equal(r.baseUnit, "UI");
  assert.equal(f(r.units, 2), "20");
  assert.equal(r.fullDoses, 5n);
  assert.equal(r.concentrationMcgPerMl, null);
});

test("dose abaixo de 1 unidade é avisada", () => {
  const r = run({ vial: "60", diluentMl: "0,5", dose: "0,25", syringeUnits: 30 });
  assert.equal(f(r.units, 2), "0,21");
  assert.equal(r.belowOneUnit, true);
  assert.equal(r.nearestMark, 0n);
});

test("passa de todas as seringas: 30 mg, 3 mL, 12,5 mg = 125 un", () => {
  const r = run({ vial: "30", diluentMl: "3", dose: "12,5", syringeUnits: 100 });
  assert.equal(f(r.units, 2), "125");
  assert.equal(r.fitsSyringe, false);
  assert.equal(r.biggerSyringe, null);
});

test("erros de entrada", () => {
  const base: DoseInput = { vial: "10", vialUnit: "mg", diluentMl: "2", dose: "1", doseUnit: "mg", syringeUnits: 100 };
  const err = (input: Partial<DoseInput>) => {
    const out = calculateDose({ ...base, ...input });
    return out.ok ? null : out.error;
  };
  assert.equal(err({ vial: "" }), "vial_invalid");
  assert.equal(err({ diluentMl: "abc" }), "diluent_invalid");
  assert.equal(err({ dose: "0" }), "dose_invalid");
  assert.equal(err({ vialUnit: "UI" }), "unit_mismatch");
  assert.equal(err({ doseUnit: "UI" }), "unit_mismatch");
  assert.equal(err({ dose: "11" }), "dose_above_vial");
  assert.equal(err({ dose: "10001", doseUnit: "mcg" }), "dose_above_vial");
  assert.equal(err({ vial: "1001" }), "vial_too_big");
  assert.equal(err({ diluentMl: "0,05" }), "diluent_out_of_range");
  assert.equal(err({ diluentMl: "21" }), "diluent_out_of_range");
  assert.equal(err({ diluentMl: "0,1" }), null);
  assert.equal(err({ diluentMl: "20" }), null);
  assert.equal(err({ dose: "10" }), null);
});

test("formato brasileiro com milhar", () => {
  assert.equal(formatFraction(parseAmount("12345,6789")!, 2), "12.345,68");
  assert.equal(formatFraction(parseAmount("0,005")!, 2), "0,01");
  assert.equal(formatFraction(parseAmount("2")!, 2, true), "2,00");
});

test("ponto de milhar não vira decimal: 1.000 mcg é recusado", () => {
  assert.equal(isAmbiguousDot("1.000"), true);
  assert.equal(isAmbiguousDot("2.500"), true);
  assert.equal(isAmbiguousDot("250.000"), true);
  assert.equal(isAmbiguousDot("1.000.000"), true);
  assert.equal(isAmbiguousDot("0.250"), false);
  assert.equal(isAmbiguousDot("2.5"), false);
  assert.equal(isAmbiguousDot("2.50"), false);
  assert.equal(isAmbiguousDot("1000"), false);
  assert.equal(isAmbiguousDot("1,000"), false);
  const base: DoseInput = { vial: "10", vialUnit: "mg", diluentMl: "2", dose: "1.000", doseUnit: "mcg", syringeUnits: 100 };
  const out = calculateDose(base);
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.error, "ambiguous_dot");
  const vialOut = calculateDose({ ...base, vial: "5.000", vialUnit: "mcg", dose: "250" });
  assert.equal(vialOut.ok, false);
  // 1000 mcg sem ponto funciona: 1 mg em 10 mg/2 mL = 20 un
  assert.equal(f(run({ dose: "1000", doseUnit: "mcg" }).units, 2), "20");
});

test("porcentagem negativa arredonda certo (não só corta)", () => {
  assert.equal(formatFraction(frac(-1005n, 1000n), 2), "-1,01");
  assert.equal(formatFraction(frac(-1004n, 1000n), 2), "-1");
  assert.equal(formatFraction(frac(1005n, 1000n), 2), "1,01");
  // 15 mg, 2 mL, 2,5 mg: marca 33 contra 33,333... = -1% exato
  assert.equal(f(run({ vial: "15", diluentMl: "2", dose: "2,5" }).markDiffPercent, 2), "-1");
});

test("unidades que aparecem como 50 cabem na seringa de 50", () => {
  // 50,004 un: 5,0004 mg em 10 mg/mL (10 mg / 1 mL), aparece 50 e cabe
  const r = run({ vial: "10", diluentMl: "1", dose: "5,0004", syringeUnits: 50 });
  assert.equal(f(r.units, 2), "50");
  assert.equal(r.fitsSyringe, true);
  // 50,01 un já passa
  const over = run({ vial: "10", diluentMl: "1", dose: "5,001", syringeUnits: 50 });
  assert.equal(f(over.units, 2), "50,01");
  assert.equal(over.fitsSyringe, false);
  assert.equal(over.biggerSyringe, 100);
});

test("dose que passa da seringa não mostra marca inteira além do limite", () => {
  // 10 mg, 3 mL, 1,7 mg = 51 un na seringa de 50: só o aviso, sem "marca 51"
  const over = run({ vial: "10", diluentMl: "3", dose: "1,7", syringeUnits: 50 });
  assert.equal(over.fitsSyringe, false);
  assert.equal(over.showNearestMark, false);
  // 10 mg, 2 mL, 2,51 mg = 50,2 un na seringa de 50: a marca 50 não aparece porque não cabe
  const near = run({ vial: "10", diluentMl: "2", dose: "2,51", syringeUnits: 50 });
  assert.equal(f(near.units, 2), "50,2");
  assert.equal(near.fitsSyringe, false);
  assert.equal(near.showNearestMark, false);
  // A mesma dose na seringa de 100 cabe e mostra a marca 50
  const fits = run({ vial: "10", diluentMl: "2", dose: "2,51", syringeUnits: 100 });
  assert.equal(fits.showNearestMark, true);
  assert.equal(fits.nearestMark, 50n);
});

test("marca inteira só aparece quando a conta não cai numa marca", () => {
  assert.equal(run({ vial: "10", diluentMl: "3", dose: "0,625" }).showNearestMark, true);
  assert.equal(run({ vial: "5", diluentMl: "2", dose: "250", doseUnit: "mcg" }).showNearestMark, false);
});

test("aviso de menos de 1 unidade segue o número mostrado", () => {
  // 0,995 un aparece como 1: sem aviso. 10 mg, 1 mL, 0,0995 mg = 0,995 un
  const shown1 = run({ vial: "10", diluentMl: "1", dose: "0,0995", syringeUnits: 30 });
  assert.equal(f(shown1.units, 2), "1");
  assert.equal(shown1.belowOneUnit, false);
  // 0,994 un aparece como 0,99: com aviso, e sem marca inteira
  const shown099 = run({ vial: "10", diluentMl: "1", dose: "0,0994", syringeUnits: 30 });
  assert.equal(f(shown099.units, 2), "0,99");
  assert.equal(shown099.belowOneUnit, true);
  assert.equal(shown099.showNearestMark, false);
});
