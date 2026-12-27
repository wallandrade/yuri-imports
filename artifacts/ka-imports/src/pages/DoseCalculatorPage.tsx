import { AppLayout } from "@/components/layout/AppLayout";
import PeptideDoseCalculator from "@/components/PeptideDoseCalculator";

/** compras-yu.com/calculadora: aberta para qualquer visitante, sem login e sem assinatura. */
export default function DoseCalculatorPage() {
  return (
    <AppLayout>
      <div className="w-full px-4 py-8 sm:py-12">
        <PeptideDoseCalculator contentOpen />
      </div>
    </AppLayout>
  );
}
