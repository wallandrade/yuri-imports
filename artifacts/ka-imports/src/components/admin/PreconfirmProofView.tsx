import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileText, Loader2 } from "lucide-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type ProofKind = "image" | "pdf";
type LoadedProof = { url: string; kind: ProofKind };

type PdfTab = { closed: boolean; opener: Window | null; location: { href: string }; close: () => void };

const FOCUSABLE = 'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])';

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => !el.hasAttribute("disabled"));
}

function isImageProof(proofKind: ProofKind | null, loaded: LoadedProof | null): loaded is LoadedProof & { kind: "image" } {
  if (proofKind === "pdf") return false;
  return loaded?.kind === "image";
}

/**
 * Abre o comprovante com o token do admin.
 * PDF: a aba nasce no clique, antes do download, porque o bloqueador barra o que abre depois do await.
 * Foto: fica nesta tela, num lightbox no document.body. O blob do PDF só é revogado com atraso, para a aba já aberta não apagar.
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
  const [imageFailed, setImageFailed] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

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

  useEffect(() => {
    if (!open) return;
    const appRoot = document.getElementById("root");
    const previous = document.activeElement;
    if (appRoot) appRoot.inert = true;
    closeRef.current?.focus();

    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const items = focusableIn(dialog);
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      const inside = active instanceof HTMLElement && dialog.contains(active);
      if (event.shiftKey) {
        if (!inside || active === first) {
          event.preventDefault();
          last.focus();
        }
        return;
      }
      if (!inside || active === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (appRoot) appRoot.inert = false;
      if (previous instanceof HTMLElement && document.contains(previous)) previous.focus();
    };
  }, [open]);

  const load = async (tab: PdfTab | null) => {
    if (isImageProof(proofKind, proof)) {
      setImageFailed(false);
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
      const kind: ProofKind = proofKind === "pdf" || !mime.startsWith("image/") ? "pdf" : "image";
      const url = URL.createObjectURL(blob);
      setProof({ url, kind });
      if (kind === "image") {
        tab?.close();
        setPdfRetry(false);
        setImageFailed(false);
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
    if (isImageProof(proofKind, proof)) {
      setImageFailed(false);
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
  const imageProof = isImageProof(proofKind, proof) ? proof : null;

  const lightbox = open && proof ? (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="Comprovante de pagamento"
      className="fixed inset-0 z-[80] flex flex-col bg-black/80 p-3"
      onClick={() => setOpen(false)}
    >
      <button
        ref={closeRef}
        type="button"
        className="mb-3 min-h-11 self-end rounded-full bg-white px-4 text-sm font-semibold"
        onClick={() => setOpen(false)}
      >
        Fechar
      </button>
      {imageProof && !imageFailed ? (
        <img
          src={imageProof.url}
          alt="Comprovante de pagamento"
          className="mx-auto max-h-[80vh] w-auto max-w-[90vw] object-contain"
          onClick={(event) => event.stopPropagation()}
          onError={() => setImageFailed(true)}
        />
      ) : (
        <div
          className="mx-auto flex max-w-md flex-col items-center gap-3 rounded-xl bg-white px-4 py-6 text-center"
          onClick={(event) => event.stopPropagation()}
        >
          <p className="text-sm font-medium text-gray-900">
            {imageProof ? "Não foi possível carregar o comprovante" : "Este comprovante é um PDF."}
          </p>
          <a
            href={proof.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center text-sm font-semibold text-violet-800 underline"
          >
            Abrir em nova aba
          </a>
        </div>
      )}
    </div>
  ) : null;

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
        {imageProof && !imageFailed ? (
          <img
            src={imageProof.url}
            alt="Comprovante"
            className="h-10 w-10 shrink-0 rounded-md border border-amber-200 object-cover"
            onError={() => setImageFailed(true)}
          />
        ) : null}
        <span className="text-xs font-semibold">{label}</span>
      </button>
      {error ? <p className="mt-1 text-xs text-red-700">{error}</p> : null}
      {lightbox ? createPortal(lightbox, document.body) : null}
    </div>
  );
}
