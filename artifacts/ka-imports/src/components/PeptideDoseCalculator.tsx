import { useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, Calculator, ChevronDown, Info, Lock, RotateCcw } from "lucide-react";
import {
  calculateDose,
  compare,
  DOSE_ERROR_TEXT,
  formatAmount,
  formatFraction,
  int,
  roundScaled,
  SYRINGES,
  type AmountUnit,
  type DoseResult,
  type SyringeUnits,
} from "@/lib/dose-calculator";

const VIAL_PRESETS = ["2", "5", "10", "15", "20", "30"];
const DILUENT_PRESETS = ["0,5", "1", "1,5", "2", "2,5", "3"];
/** Acima disso (em %), a marca inteira mais próxima muda a dose de forma que vale avisar. */
const MARK_WARN_PERCENT = 2;

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-xl border px-3 py-2 text-sm font-medium transition ${
        active ? "border-primary bg-primary text-primary-foreground" : "border-border bg-white text-foreground hover:border-primary/40"
      }`}
    >
      {children}
    </button>
  );
}

function StepCard({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <div className="rounded-2xl border border-border bg-white p-4">
      <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary">{n}</span>
        {title}
      </h3>
      <div className="mt-3">{children}</div>
    </div>
  );
}

function NumberField({
  value,
  onChange,
  placeholder,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
}) {
  return (
    <input
      type="text"
      inputMode="decimal"
      autoComplete="off"
      aria-label={label}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value.replace(/[^\d.,]/g, "").slice(0, 14))}
      className="h-11 w-full min-w-0 rounded-xl border border-border bg-white px-3 text-base font-medium text-foreground outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
    />
  );
}

function UnitSelect({
  value,
  options,
  onChange,
  label,
}: {
  value: AmountUnit;
  options: AmountUnit[];
  onChange: (value: AmountUnit) => void;
  label: string;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value as AmountUnit)}
      className="h-11 shrink-0 rounded-xl border border-border bg-white px-3 text-sm font-semibold text-foreground outline-none focus:border-primary"
    >
      {options.map((unit) => (
        <option key={unit} value={unit}>{unit}</option>
      ))}
    </select>
  );
}

function SyringeBar({ result }: { result: DoseResult }) {
  const capacity = result.syringeUnits;
  const exact = Number(roundScaled(result.units, 2)) / 100;
  const fill = Math.min(100, Math.max(0, (exact / capacity) * 100));
  const step = capacity === 100 ? 10 : 5;
  const ticks = Array.from({ length: capacity / step + 1 }, (_, i) => i * step);
  return (
    <div aria-hidden className="pt-1">
      <div className="relative h-7 overflow-hidden rounded-lg border border-slate-300 bg-slate-50">
        <div className={`h-full ${result.fitsSyringe ? "bg-primary/70" : "bg-red-400"}`} style={{ width: `${fill}%` }} />
        {ticks.map((tick) => (
          <span key={tick} className="absolute top-0 h-2 w-px bg-slate-400" style={{ left: `${(tick / capacity) * 100}%` }} />
        ))}
      </div>
      <div className="relative mt-1 h-4 text-[10px] text-muted-foreground">
        {ticks.map((tick) => (
          <span key={tick} className="absolute -translate-x-1/2" style={{ left: `${(tick / capacity) * 100}%` }}>{tick}</span>
        ))}
      </div>
    </div>
  );
}

export default function PeptideDoseCalculator({
  contentOpen = null,
  onRequireSubscription,
}: {
  contentOpen?: boolean | null;
  onRequireSubscription?: () => void;
}) {
  const [vial, setVial] = useState("10");
  const [vialUnit, setVialUnit] = useState<AmountUnit>("mg");
  const [diluent, setDiluent] = useState("2");
  const [syringe, setSyringe] = useState<SyringeUnits>(100);
  const [dose, setDose] = useState("");
  const [doseUnit, setDoseUnit] = useState<AmountUnit>("mg");
  const [howOpen, setHowOpen] = useState(false);

  const outcome = useMemo(
    () => calculateDose({ vial, vialUnit, diluentMl: diluent, dose, doseUnit, syringeUnits: syringe }),
    [vial, vialUnit, diluent, dose, doseUnit, syringe],
  );

  function changeVialUnit(unit: AmountUnit) {
    setVialUnit(unit);
    if (unit === "UI") setDoseUnit("UI");
    else if (doseUnit === "UI") setDoseUnit("mg");
  }

  function reset() {
    setVial("10");
    setVialUnit("mg");
    setDiluent("2");
    setSyringe(100);
    setDose("");
    setDoseUnit("mg");
  }

  if (contentOpen === false) {
    return (
      <div className="mx-auto max-w-xl rounded-3xl border border-border bg-white p-8 text-center">
        <Lock className="mx-auto h-8 w-8 text-primary" />
        <h2 className="mt-3 text-lg font-semibold text-foreground">Calculadora</h2>
        <p className="mt-2 text-sm text-muted-foreground">Ative a assinatura para usar a calculadora.</p>
        <button
          type="button"
          onClick={() => onRequireSubscription?.()}
          className="mt-4 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground"
        >
          Ativar assinatura
        </button>
      </div>
    );
  }

  const doseUnits: AmountUnit[] = vialUnit === "UI" ? ["UI"] : ["mg", "mcg"];
  const result = outcome.ok ? outcome.result : null;
  const showError = !outcome.ok && !(outcome.error === "dose_invalid" && dose.trim() === "");
  const markWarn = result
    && result.nearestMark > 0n
    && compare(
      result.markDiffPercent.num < 0n ? { num: -result.markDiffPercent.num, den: result.markDiffPercent.den } : result.markDiffPercent,
      int(MARK_WARN_PERCENT),
    ) > 0;
  const unitsText = result ? formatFraction(result.units, 2) : "";
  const markIsExact = result ? result.markDiffPercent.num === 0n : false;

  return (
    <div className="mx-auto max-w-xl">
      <div className="flex items-start gap-3">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary">
          <Calculator className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">Ferramenta de conta</p>
          <h2 className="text-2xl font-semibold tracking-tight text-foreground">Calculadora de reconstituição</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Digite o que tem no frasco, o diluente e a dose que você já tem definida. A calculadora mostra quanto puxar na seringa U-100.
          </p>
        </div>
        <button
          type="button"
          onClick={reset}
          className="shrink-0 rounded-full p-2 text-muted-foreground hover:bg-muted"
          aria-label="Limpar valores"
          title="Limpar valores"
        >
          <RotateCcw className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-5 space-y-3">
        <StepCard n={1} title="Quanto tem no frasco">
          {vialUnit !== "UI" ? (
            <div className="mb-3 grid grid-cols-3 gap-2 sm:grid-cols-6">
              {VIAL_PRESETS.map((value) => (
                <Chip key={value} active={vialUnit === "mg" && vial === value} onClick={() => { setVial(value); setVialUnit("mg"); if (doseUnit === "UI") setDoseUnit("mg"); }}>
                  {value} mg
                </Chip>
              ))}
            </div>
          ) : null}
          <div className="flex gap-2">
            <NumberField value={vial} onChange={setVial} placeholder="Ex.: 10" label="Quantidade no frasco" />
            <UnitSelect value={vialUnit} options={["mg", "mcg", "UI"]} onChange={changeVialUnit} label="Unidade do frasco" />
          </div>
        </StepCard>

        <StepCard n={2} title="Diluente colocado no frasco (mL)">
          <div className="mb-3 grid grid-cols-3 gap-2 sm:grid-cols-6">
            {DILUENT_PRESETS.map((value) => (
              <Chip key={value} active={diluent === value} onClick={() => setDiluent(value)}>
                {value} mL
              </Chip>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <NumberField value={diluent} onChange={setDiluent} placeholder="Ex.: 2" label="mL de diluente" />
            <span className="shrink-0 px-2 text-sm font-semibold text-muted-foreground">mL</span>
          </div>
        </StepCard>

        <StepCard n={3} title="Seringa de insulina U-100">
          <div className="grid grid-cols-3 gap-2">
            {SYRINGES.map((item) => (
              <Chip key={item.units} active={syringe === item.units} onClick={() => setSyringe(item.units)}>
                <span className="block">{item.ml} mL</span>
                <span className="block text-[11px] opacity-80">{item.units} unidades</span>
              </Chip>
            ))}
          </div>
        </StepCard>

        <StepCard n={4} title="Dose por aplicação">
          <div className="flex gap-2">
            <NumberField value={dose} onChange={setDose} placeholder="Digite a dose" label="Dose por aplicação" />
            <UnitSelect value={doseUnit} options={doseUnits} onChange={setDoseUnit} label="Unidade da dose" />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">A calculadora não indica dose. Use o valor que você já tem definido.</p>
        </StepCard>
      </div>

      <div className="mt-4 rounded-2xl border border-primary/30 bg-primary/5 p-4" aria-live="polite">
        <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">Resultado</p>

        {showError && !outcome.ok ? (
          <p className="mt-2 flex items-start gap-2 text-sm text-red-700">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            {DOSE_ERROR_TEXT[outcome.error]}
          </p>
        ) : null}

        {!result && !showError ? (
          <p className="mt-2 text-sm text-muted-foreground">Preencha a dose para ver quanto puxar na seringa.</p>
        ) : null}

        {result ? (
          <div className="mt-2 space-y-3">
            <div>
              <p className="text-sm text-muted-foreground">Puxar na seringa até</p>
              <p className="text-4xl font-bold tracking-tight text-foreground">
                {unitsText} <span className="text-lg font-semibold">unidades</span>
              </p>
              <p className="text-sm text-muted-foreground">
                Volume: <strong className="text-foreground">{formatFraction(result.volumeMl, 4)} mL</strong>
              </p>
            </div>

            <SyringeBar result={result} />

            {!result.fitsSyringe ? (
              <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  A dose dá {unitsText} unidades e passa da seringa de {result.syringeUnits} unidades.
                  {result.biggerSyringe ? (
                    <>
                      {" "}
                      <button type="button" onClick={() => setSyringe(result.biggerSyringe!)} className="font-semibold underline">
                        Trocar para a de {result.biggerSyringe} unidades
                      </button>
                    </>
                  ) : " Ela passa até da seringa de 100 unidades."}
                </span>
              </div>
            ) : null}

            {result.belowOneUnit ? (
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>A dose dá menos de 1 unidade, o que é difícil de medir na seringa com precisão.</span>
              </div>
            ) : !markIsExact ? (
              <div className={`rounded-xl border px-3 py-2 text-sm ${markWarn ? "border-amber-200 bg-amber-50 text-amber-900" : "border-border bg-white text-foreground"}`}>
                <p>
                  Na marca inteira mais próxima, <strong>{result.nearestMark.toString()} unidades</strong>, sai{" "}
                  <strong>{formatAmount(result.doseAtMark, result.baseUnit)}</strong>{" "}
                  ({result.markDiffPercent.num > 0n ? "+" : ""}{formatFraction(result.markDiffPercent, 2)}% em relação à dose digitada).
                </p>
                {markWarn ? (
                  <p className="mt-1 text-xs">A diferença passa de {MARK_WARN_PERCENT}%. Confira a escala da sua seringa antes de arredondar.</p>
                ) : null}
              </div>
            ) : null}

            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-xl border border-border bg-white px-3 py-2">
                <p className="text-xs text-muted-foreground">Concentração</p>
                <p className="text-sm font-semibold text-foreground">
                  {formatFraction(result.concentrationPerMl, 4)} {result.baseUnit}/mL
                </p>
                {result.concentrationMcgPerMl ? (
                  <p className="text-xs text-muted-foreground">{formatFraction(result.concentrationMcgPerMl, 2)} mcg/mL</p>
                ) : null}
              </div>
              <div className="rounded-xl border border-border bg-white px-3 py-2">
                <p className="text-xs text-muted-foreground">Cada unidade da seringa</p>
                <p className="text-sm font-semibold text-foreground">{formatAmount(result.perSyringeUnit, result.baseUnit)}</p>
              </div>
              <div className="col-span-2 rounded-xl border border-border bg-white px-3 py-2">
                <p className="text-xs text-muted-foreground">Doses no frasco</p>
                <p className="text-sm font-semibold text-foreground">
                  {result.fullDoses.toString()} {result.fullDoses === 1n ? "dose inteira" : "doses inteiras"}
                  {result.leftover.num > 0n ? (
                    <span className="font-normal text-muted-foreground"> · sobra {formatAmount(result.leftover, result.baseUnit)}</span>
                  ) : null}
                </p>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div className="mt-3 rounded-2xl border border-border bg-white">
        <button
          type="button"
          onClick={() => setHowOpen((open) => !open)}
          className="flex w-full items-center justify-between px-4 py-3 text-left text-sm font-semibold text-foreground"
          aria-expanded={howOpen}
        >
          Como a conta é feita
          <ChevronDown className={`h-4 w-4 transition-transform ${howOpen ? "rotate-180" : ""}`} />
        </button>
        {howOpen ? (
          <div className="space-y-1 px-4 pb-4 text-sm text-muted-foreground">
            <p>Concentração = quantidade no frasco ÷ mL de diluente.</p>
            <p>Volume da dose (mL) = dose ÷ concentração.</p>
            <p>Unidades na seringa U-100 = volume × 100 (100 unidades = 1 mL, 1 unidade = 0,01 mL).</p>
            <p>Doses no frasco = quantidade no frasco ÷ dose. 1 mg = 1.000 mcg.</p>
            <p>A conta é feita com frações exatas e só é arredondada na hora de mostrar.</p>
          </div>
        ) : null}
      </div>

      <p className="mt-3 flex items-start gap-2 text-xs text-muted-foreground">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        Esta é só uma ferramenta de conta com os valores que você digita. Ela não indica dose e não substitui orientação de um profissional de saúde.
      </p>
    </div>
  );
}
