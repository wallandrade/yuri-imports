import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { Download, FileText } from "lucide-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { BrandLoader } from "@/components/pharma/BrandLoader";
import { PHARMA_COMPACT_THEME, useStoreTheme } from "@/lib/store-theme";
import {
  catalogCategoryOn,
  catalogSelectedNames,
  catalogSelectionAll,
  catalogToggleCategory,
  type CatalogSelection,
} from "@/lib/store-catalog-selection";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type CategoryCard = {
  name: string;
  count: number;
  image: string | null;
};

type CatalogResponse = {
  total: number;
  categories: CategoryCard[];
  priceModes: Array<{ id: "normal" | "faixas"; label: string; hint: string }>;
};

export default function CatalogoPdfPage() {
  const pharma = useStoreTheme() === PHARMA_COMPACT_THEME;
  const [data, setData] = useState<CatalogResponse | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [selection, setSelection] = useState<CatalogSelection>(catalogSelectionAll);
  const [priceMode, setPriceMode] = useState<"normal" | "faixas">("normal");
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState("");

  useEffect(() => {
    let cancel = false;
    fetch(`${BASE}/api/catalogo`, { credentials: "same-origin" })
      .then(async (res) => {
        const body = await res.json().catch(() => null) as { message?: string; categories?: CategoryCard[]; total?: number; priceModes?: CatalogResponse["priceModes"] } | null;
        if (!res.ok) throw new Error(body?.message || "Não foi possível carregar o catálogo.");
        if (!cancel) {
          setData({
            total: Number(body?.total) || 0,
            categories: Array.isArray(body?.categories) ? body.categories : [],
            priceModes: Array.isArray(body?.priceModes) && body.priceModes.length > 0
              ? body.priceModes
              : [
                { id: "normal", label: "Preço normal", hint: "1 unidade, com promoção ativa" },
                { id: "faixas", label: "Preço e faixas", hint: "preço normal e 1cx, 2cx, 3cx, 4cx+ quando existir" },
              ],
          });
        }
      })
      .catch((err: unknown) => {
        if (!cancel) setError(err instanceof Error ? err.message : "Não foi possível carregar o catálogo.");
      })
      .finally(() => {
        if (!cancel) setLoading(false);
      });
    return () => {
      cancel = true;
    };
  }, []);

  const categories = data?.categories ?? [];
  const names = useMemo(() => categories.map((card) => card.name), [categories]);
  const selectedNames = catalogSelectedNames(selection, names);
  const selectedCount = categories
    .filter((card) => selectedNames.includes(card.name))
    .reduce((sum, card) => sum + card.count, 0);
  const accent = pharma ? "var(--pharma-green)" : "var(--color-primary)";
  const ink = pharma ? "var(--pharma-green-ink)" : "var(--color-primary)";

  async function downloadPdf() {
    if (selectedCount < 1 || downloading) return;
    setDownloading(true);
    setDownloadError("");
    try {
      const params = new URLSearchParams();
      params.set("preco", priceMode);
      if (!selection.all) params.set("categorias", selectedNames.join(","));
      const res = await fetch(`${BASE}/api/catalogo/pdf?${params.toString()}`, { credentials: "same-origin" });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { message?: string } | null;
        throw new Error(body?.message || "Não foi possível gerar o PDF.");
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "catalogo-yury.pdf";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err: unknown) {
      setDownloadError(err instanceof Error ? err.message : "Não foi possível gerar o PDF.");
    } finally {
      setDownloading(false);
    }
  }

  return (
    <AppLayout>
      <div className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
        <p className="mb-4 text-sm text-muted-foreground">
          <Link href="/" className="hover:text-foreground">Início</Link>
          <span className="mx-1.5">›</span>
          <span>Catálogo</span>
        </p>
        <h1 className="font-display text-4xl tracking-tight text-foreground sm:text-5xl">Catálogo em PDF</h1>
        <p className="mt-3 max-w-3xl text-base text-muted-foreground sm:text-lg">
          Escolha as categorias e a faixa de preço. O PDF sai com fotos, preços atualizados e cada produto com link para comprar no site.
        </p>

        {loading && (
          <div className="flex min-h-64 items-center justify-center">
            <BrandLoader size="md" />
          </div>
        )}

        {!loading && error && (
          <p className="mt-8 rounded-2xl border border-border bg-white px-4 py-6 text-sm text-foreground">{error}</p>
        )}

        {!loading && data && (
          <>
            <section className="mt-8">
              <h2 className="text-base font-bold text-foreground">1. Categorias</h2>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <CategoryButton
                  title="Completo"
                  count={data.total}
                  selected={selection.all}
                  accent={accent}
                  onClick={() => setSelection(catalogSelectionAll())}
                  icon
                />
                {categories.map((card) => (
                  <CategoryButton
                    key={card.name}
                    title={card.name}
                    count={card.count}
                    image={card.image}
                    selected={catalogCategoryOn(selection, card.name) && !selection.all}
                    accent={accent}
                    onClick={() => setSelection((current) => catalogToggleCategory(current, card.name, names))}
                  />
                ))}
              </div>
            </section>

            <section className="mt-8">
              <h2 className="text-base font-bold text-foreground">2. Faixa de preço</h2>
              <div className="mt-3 flex flex-wrap gap-2">
                {(data.priceModes.length > 0 ? data.priceModes : []).map((mode) => {
                  const selected = priceMode === mode.id;
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setPriceMode(mode.id)}
                      className={`rounded-full border px-4 py-2 text-sm font-semibold transition-colors ${selected ? "border-neutral-900 bg-neutral-900 text-white" : "border-border bg-white text-foreground hover:border-neutral-400"}`}
                    >
                      {mode.label}
                      <span className={selected ? "text-white/75" : "text-muted-foreground"}>{` · ${mode.hint}`}</span>
                    </button>
                  );
                })}
              </div>
              <p className="mt-3 max-w-3xl text-sm text-muted-foreground">
                A faixa não tira produto. O preço normal é o de 1 unidade, igual ao da página: promoção ativa, ou a faixa de 1 caixa quando ela existir. Em Preço e faixas, o PDF também mostra 1cx, 2cx, 3cx e 4cx+ nos produtos que têm desconto por quantidade.
              </p>
            </section>

            <div className="mt-8">
              <div className="flex flex-col gap-3 rounded-3xl border border-border bg-white px-4 py-4 shadow-lg sm:flex-row sm:items-center sm:justify-between sm:px-5">
                <p className="text-sm font-semibold text-foreground sm:text-base">
                  {selectedCount} produtos, com fotos e link para comprar.
                </p>
                <button
                  type="button"
                  onClick={() => void downloadPdf()}
                  disabled={selectedCount < 1 || downloading}
                  className={`inline-flex h-12 items-center justify-center gap-2 rounded-full px-6 text-sm font-bold disabled:cursor-not-allowed disabled:opacity-60 ${pharma ? "text-white" : "bg-primary text-primary-foreground"}`}
                  style={pharma ? { background: accent } : undefined}
                >
                  <Download className="h-4 w-4" />
                  {downloading ? "Gerando PDF…" : "Baixar PDF"}
                </button>
              </div>
              {downloadError && <p className="mt-2 text-sm font-medium" style={{ color: ink }}>{downloadError}</p>}
              {downloading && (
                <p className="mt-2 text-sm text-muted-foreground">As fotos entram no arquivo. Pode levar um minuto.</p>
              )}
            </div>
          </>
        )}
      </div>
    </AppLayout>
  );
}

function CategoryButton({
  title,
  count,
  image,
  selected,
  accent,
  onClick,
  icon = false,
}: {
  title: string;
  count: number;
  image?: string | null;
  selected: boolean;
  accent: string;
  onClick: () => void;
  icon?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className="flex items-center gap-3 rounded-2xl border border-border bg-white px-3 py-3 text-left shadow-sm transition-shadow hover:shadow-md"
      style={selected ? { borderColor: accent, boxShadow: `0 0 0 2px ${accent}` } : undefined}
    >
      {icon ? (
        <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground">
          <FileText className="h-6 w-6" />
        </span>
      ) : image ? (
        <img src={image} alt="" className="h-12 w-12 shrink-0 rounded-xl border border-border object-cover" />
      ) : (
        <span className="h-12 w-12 shrink-0 rounded-xl border border-border bg-muted" />
      )}
      <span className="min-w-0">
        <span className="block truncate text-sm font-bold text-foreground">{title}</span>
        <span className="block text-xs text-muted-foreground">{count} produtos</span>
      </span>
    </button>
  );
}
