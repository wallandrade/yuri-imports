/**
 * Calculadora de reconstituição (seringa de insulina U-100).
 *
 * Só faz a conta com os números que a pessoa digita. Não sugere dose.
 *
 * As contas usam números inteiros (BigInt) em frações exatas: cada valor digitado
 * vira um inteiro em décimos de milésimo (4 casas), e só o resultado final é
 * arredondado, uma vez, na hora de mostrar. Assim 0,1 + 0,2 não vira 0,30000000000000004.
 *
 * Fórmulas (U-100: 100 unidades = 1 mL):
 *   concentração (por mL) = quantidade no frasco ÷ mL de diluente
 *   volume da dose (mL)   = dose ÷ concentração = dose × mL de diluente ÷ frasco
 *   unidades na seringa   = volume × 100
 *   doses no frasco       = frasco ÷ dose
 */

export type AmountUnit = "mg" | "mcg" | "UI";

export const DECIMALS = 4;
const SCALE = 10n ** BigInt(DECIMALS);

export const LIMITS = {
  /** Frasco: até 1000 mg (ou 1.000.000 mcg) e até 1000 UI. */
  vialMaxMg: 1000,
  vialMaxUi: 1000,
  diluentMinMl: 0.1,
  diluentMaxMl: 20,
} as const;

export const SYRINGES = [
  { units: 30, ml: "0,3" },
  { units: 50, ml: "0,5" },
  { units: 100, ml: "1,0" },
] as const;

export type SyringeUnits = (typeof SYRINGES)[number]["units"];

/** Fração exata num/den, com den > 0. */
export type Fraction = { num: bigint; den: bigint };

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

export function frac(num: bigint, den: bigint): Fraction {
  if (den === 0n) throw new Error("division by zero");
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const g = gcd(num, den) || 1n;
  return { num: num / g, den: den / g };
}

export function mul(a: Fraction, b: Fraction): Fraction {
  return frac(a.num * b.num, a.den * b.den);
}

export function div(a: Fraction, b: Fraction): Fraction {
  return frac(a.num * b.den, a.den * b.num);
}

export function sub(a: Fraction, b: Fraction): Fraction {
  return frac(a.num * b.den - b.num * a.den, a.den * b.den);
}

export function compare(a: Fraction, b: Fraction): number {
  const left = a.num * b.den;
  const right = b.num * a.den;
  return left === right ? 0 : left < right ? -1 : 1;
}

export function int(value: number | bigint): Fraction {
  return { num: BigInt(value), den: 1n };
}

/** Arredonda para `decimals` casas, metade para longe do zero. Devolve o inteiro escalado. */
export function roundScaled(value: Fraction, decimals: number): bigint {
  if (value.num < 0n) return -roundScaled({ num: -value.num, den: value.den }, decimals);
  const factor = 10n ** BigInt(decimals);
  const scaled = value.num * factor;
  const q = scaled / value.den;
  const r = scaled % value.den;
  return r * 2n >= value.den ? q + 1n : q;
}

export function floorInt(value: Fraction): bigint {
  return value.num / value.den;
}

/**
 * "1.000", "2.500", "250.000": ponto seguido de 3 dígitos pode ser ponto de milhar (1000) ou
 * decimal (1,0). Como a diferença é de 1000 vezes, a calculadora não aceita e pede para reescrever.
 * "0.250" não é ambíguo (ninguém escreve milhar começando com 0).
 */
export function isAmbiguousDot(raw: string): boolean {
  const text = raw.trim().replace(/\s+/g, "");
  return /^[1-9]\d{0,2}(\.\d{3})+$/.test(text);
}

/**
 * Lê um número digitado ("2,5", "2.5", "0,25"). Aceita até 4 casas decimais.
 * Devolve a fração exata ou null se o texto não for um número positivo válido.
 */
export function parseAmount(raw: string): Fraction | null {
  const text = raw.trim().replace(/\s+/g, "");
  if (!text) return null;
  if (!/^\d+([.,]\d+)?$/.test(text) && !/^[.,]\d+$/.test(text)) return null;
  const normalized = text.replace(",", ".");
  const [whole = "", fraction = ""] = normalized.split(".");
  if (fraction.length > DECIMALS) return null;
  if (whole.length > 9) return null;
  const digits = `${whole || "0"}${fraction.padEnd(DECIMALS, "0")}`;
  const value = BigInt(digits);
  if (value <= 0n) return null;
  return frac(value, SCALE);
}

/** Formata com vírgula e até `decimals` casas, tirando zeros à direita. */
export function formatFraction(value: Fraction, decimals: number, keepZeros = false): string {
  const scaled = roundScaled(value, decimals);
  const factor = 10n ** BigInt(decimals);
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const whole = abs / factor;
  let rest = decimals > 0 ? (abs % factor).toString().padStart(decimals, "0") : "";
  if (!keepZeros) rest = rest.replace(/0+$/, "");
  const wholeText = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${negative ? "-" : ""}${wholeText}${rest ? `,${rest}` : ""}`;
}

export type DoseInput = {
  vial: string;
  vialUnit: AmountUnit;
  diluentMl: string;
  dose: string;
  doseUnit: AmountUnit;
  syringeUnits: SyringeUnits;
};

export type DoseError =
  | "ambiguous_dot"
  | "vial_invalid"
  | "vial_too_big"
  | "diluent_invalid"
  | "diluent_out_of_range"
  | "dose_invalid"
  | "unit_mismatch"
  | "dose_above_vial";

export const DOSE_ERROR_TEXT: Record<DoseError, string> = {
  ambiguous_dot: "Use vírgula para as casas decimais (ex.: 2,5) e não use ponto de milhar (escreva 1000, não 1.000).",
  vial_invalid: "Digite quanto tem no frasco (número maior que zero, até 4 casas decimais).",
  vial_too_big: "O frasco passou do limite da calculadora (1000 mg ou 1000 UI).",
  diluent_invalid: "Digite os mL de diluente (número maior que zero, até 4 casas decimais).",
  diluent_out_of_range: "O diluente precisa ficar entre 0,1 mL e 20 mL.",
  dose_invalid: "Digite a dose (número maior que zero, até 4 casas decimais).",
  unit_mismatch: "UI só pode ser usado no frasco e na dose ao mesmo tempo. mg e mcg podem se misturar.",
  dose_above_vial: "A dose é maior do que tudo o que tem no frasco.",
};

export type DoseResult = {
  /** Unidade em que a concentração e a sobra são mostradas ("mg" para mg/mcg, "UI" para UI). */
  baseUnit: "mg" | "UI";
  /** Concentração por mL, em baseUnit. */
  concentrationPerMl: Fraction;
  /** Concentração por mL em mcg (só para mg/mcg). */
  concentrationMcgPerMl: Fraction | null;
  /** Quanto cada unidade da seringa tem, em baseUnit (concentração ÷ 100). */
  perSyringeUnit: Fraction;
  /** Volume exato da dose em mL. */
  volumeMl: Fraction;
  /** Unidades exatas na seringa U-100. */
  units: Fraction;
  /** Marca inteira mais próxima (arredondada, metade para cima). */
  nearestMark: bigint;
  /** Dose que sai puxando até a marca inteira, em baseUnit. */
  doseAtMark: Fraction;
  /** Diferença entre a marca inteira e a conta exata, em % (positivo = um pouco mais). */
  markDiffPercent: Fraction;
  /** Doses inteiras no frasco. */
  fullDoses: bigint;
  /** Doses no frasco, valor exato. */
  dosesExact: Fraction;
  /** O que sobra no frasco depois das doses inteiras, em baseUnit. */
  leftover: Fraction;
  syringeUnits: SyringeUnits;
  fitsSyringe: boolean;
  /** Menor seringa da lista em que a dose cabe, se a escolhida for pequena. */
  biggerSyringe: SyringeUnits | null;
  /** Dose abaixo de 1 unidade (pelo número mostrado, 2 casas): difícil de medir na seringa. */
  belowOneUnit: boolean;
  /**
   * Mostrar a "marca inteira mais próxima": só quando a dose cabe na seringa escolhida,
   * não fica abaixo de 1 unidade e a conta não cai exatamente numa marca.
   */
  showNearestMark: boolean;
};

/** Converte para a unidade base: mcg vira mg (÷1000). */
function toBase(value: Fraction, unit: AmountUnit): Fraction {
  return unit === "mcg" ? div(value, int(1000)) : value;
}

export function calculateDose(input: DoseInput): { ok: true; result: DoseResult } | { ok: false; error: DoseError } {
  if ([input.vial, input.diluentMl, input.dose].some(isAmbiguousDot)) return { ok: false, error: "ambiguous_dot" };
  const vialRaw = parseAmount(input.vial);
  if (!vialRaw) return { ok: false, error: "vial_invalid" };
  const diluent = parseAmount(input.diluentMl);
  if (!diluent) return { ok: false, error: "diluent_invalid" };
  const doseRaw = parseAmount(input.dose);
  if (!doseRaw) return { ok: false, error: "dose_invalid" };

  const vialIsUi = input.vialUnit === "UI";
  const doseIsUi = input.doseUnit === "UI";
  if (vialIsUi !== doseIsUi) return { ok: false, error: "unit_mismatch" };

  const vial = toBase(vialRaw, input.vialUnit);
  const dose = toBase(doseRaw, input.doseUnit);

  const vialMax = int(vialIsUi ? LIMITS.vialMaxUi : LIMITS.vialMaxMg);
  if (compare(vial, vialMax) > 0) return { ok: false, error: "vial_too_big" };
  if (compare(diluent, frac(1n, 10n)) < 0 || compare(diluent, int(LIMITS.diluentMaxMl)) > 0) {
    return { ok: false, error: "diluent_out_of_range" };
  }
  if (compare(dose, vial) > 0) return { ok: false, error: "dose_above_vial" };

  const concentrationPerMl = div(vial, diluent);
  const volumeMl = div(dose, concentrationPerMl);
  const units = mul(volumeMl, int(100));
  const nearestMark = roundScaled(units, 0);
  const perSyringeUnit = div(concentrationPerMl, int(100));
  const doseAtMark = mul(int(nearestMark), perSyringeUnit);
  const markDiffPercent = mul(div(sub(int(nearestMark), units), units), int(100));
  const dosesExact = div(vial, dose);
  const fullDoses = floorInt(dosesExact);
  const leftover = sub(vial, mul(int(fullDoses), dose));

  // A seringa é comparada com as unidades como aparecem na tela (2 casas), para o número
  // mostrado e o aviso de "passa da seringa" nunca se contradizerem.
  const shownUnits = frac(roundScaled(units, 2), 100n);
  const fitsSyringe = compare(shownUnits, int(input.syringeUnits)) <= 0;
  const biggerSyringe = fitsSyringe
    ? null
    : (SYRINGES.find((s) => compare(shownUnits, int(s.units)) <= 0)?.units ?? null);
  // O aviso de "menos de 1 unidade" segue o número da tela: 0,995 aparece como 1 e não avisa.
  const belowOneUnit = compare(shownUnits, int(1)) < 0;

  return {
    ok: true,
    result: {
      baseUnit: vialIsUi ? "UI" : "mg",
      concentrationPerMl,
      concentrationMcgPerMl: vialIsUi ? null : mul(concentrationPerMl, int(1000)),
      perSyringeUnit,
      volumeMl,
      units,
      nearestMark,
      doseAtMark,
      markDiffPercent,
      fullDoses,
      dosesExact,
      leftover,
      syringeUnits: input.syringeUnits,
      fitsSyringe,
      biggerSyringe,
      belowOneUnit,
      showNearestMark: fitsSyringe && !belowOneUnit && markDiffPercent.num !== 0n,
    },
  };
}

/** Mostra uma quantidade em mg; abaixo de 1 mg também mostra em mcg. */
export function formatMass(valueMg: Fraction): string {
  const mg = `${formatFraction(valueMg, 4)} mg`;
  if (compare(valueMg, int(1)) >= 0) return mg;
  return `${mg} (${formatFraction(mul(valueMg, int(1000)), 2)} mcg)`;
}

export function formatAmount(value: Fraction, baseUnit: "mg" | "UI"): string {
  return baseUnit === "UI" ? `${formatFraction(value, 4)} UI` : formatMass(value);
}
