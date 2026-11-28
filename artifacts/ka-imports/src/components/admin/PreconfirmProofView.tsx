import { useEffect, useState } from "react";
import { FileText, Loader2 } from "lucide-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type ProofKind = "image" | "pdf";
type LoadedProof = { url: string; kind: ProofKind };

type PdfTab = { closed: boolean; opener: Window | null; location: { href: string }; close: () => void };

/**
 * Abre o comprovante com o token do admin.
 * PDF: a aba nasce no clique, antes do download, porque o bloqueador barra o que abre depois do await.
 * Foto: fica nesta tela. O blob do PDF só é revogado com atraso, para a aba já aberta não apagar.
 */
export function PreconfirmProofView({
  proofPath,
  headers,
  proofKind = null,
  compact = false,
}: {
  proofPath: string;
  headers: () => Record<string, string>;
  proofKind?: ProofKind | null;
  compact?: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [proof, setProof] = useState<LoadedProof | null>(null);
  const [open, setOpen] = useState(false);
  const [pdfRetry, setPdfRetry] = useState(false);

  useEffect(() => {
    const current = proof;
    return () => {
      if (!current?.url) return;
      const url = current.url;
      if (current.kind === "pdf") {
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
        return;
      }
      URL.revokeObjectURL(url);
    };
  }, [proof]);

  const load = async (tab: PdfTab | null) => {
    if (proof?.kind === "image") {
      setOpen(true);
      return;
    }
    if (proof?.kind === "pdf") {
      const again = window.open(proof.url, "_blank") as PdfTab | null;
      if (again) {
        again.opener = null;
        setPdfRetry(false);
      } else {
        setPdfRetry(true);
      }
      return;
    }
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`${BASE}${proofPath}`, { headers: headers() });
      if (res.status === 401 || res.status === 403) {
        tab?.close();
        setError("Sem permissão para ver o comprovante.");
        return;
      }
      if (!res.ok) {
        tab?.close();
        setError("Não foi possível abrir o comprovante.");
        return;
      }
      const blob = await res.blob();
      const mime = String(res.headers.get("content-type") || blob.type || "").toLowerCase();
      const kind: ProofKind = mime.startsWith("image/") ? "image" : "pdf";
      const url = URL.createObjectURL(blob);
      setProof({ url, kind });
      if (kind === "image") {
        tab?.close();
        setPdfRetry(false);
        setOpen(true);
        return;
      }
      if (tab && !tab.closed) {
        tab.location.href = url;
        setPdfRetry(false);
        return;
      }
      setPdfRetry(true);
    } catch {
      tab?.close();
      setError("Não foi possível abrir o comprovante.");
    } finally {
      setLoading(false);
    }
  };

  const onPress = () => {
    if (proof?.kind === "image") {
      setOpen(true);
      return;
    }
    const knownPdf = proofKind === "pdf" || proof?.kind === "pdf";
    const tab = knownPdf ? (window.open(proof?.kind === "pdf" ? proof.url : "about:blank", "_blank") as PdfTab | null) : null;
    if (tab) tab.opener = null;
    if (knownPdf && !tab) setPdfRetry(true);
    else if (proof?.kind === "pdf" && tab) setPdfRetry(false);
    if (proof?.kind === "pdf") return;
    void load(tab);
  };

  const label = pdfRetry ? "Toque de novo para abrir o PDF" : "Ver comprovante";

  return (
    <div
      className="w-full"
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className={`flex w-full items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 text-left text-amber-950 ${compact ? "min-h-11 px-2 py-1.5" : "min-h-11 px-3 py-2"}`}
        onClick={onPress}
        disabled={loading}
      >
        {loading ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" /> : <FileText className="h-4 w-4 shrink-0" />}
        {proof?.kind === "image" ? (
          <img src={proof.url} alt="Comprovante" className="h-10 w-10 shrink-0 rounded-md border border-amber-200 object-cover" />
        ) : null}
        <span className="text-xs font-semibold">{label}</span>
      </button>
      {error ? <p className="mt-1 text-xs text-red-700">{error}</p> : null}
      {open && proof?.kind === "image" ? (
        <div
          className="fixed inset-0 z-[80] flex flex-col bg-black/80 p-3"
          onClick={() => setOpen(false)}
        >
          <button
            type="button"
            className="mb-3 min-h-11 self-end rounded-full bg-white px-4 text-sm font-semibold"
            onClick={() => setOpen(false)}
          >
            Fechar
          </button>
          <img
            src={proof.url}
            alt="Comprovante de pagamento"
            className="mx-auto max-h-[80vh] max-w-full object-contain"
            onClick={(event) => event.stopPropagation()}
          />
        </div>
      ) : null}
    </div>
  );
}
