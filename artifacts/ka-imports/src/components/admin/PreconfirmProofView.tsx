import { useEffect, useState } from "react";
import { FileText, Loader2 } from "lucide-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type LoadedProof = { url: string; kind: "image" | "pdf" };

/**
 * Abre o comprovante com o token do admin. A miniatura não usa URL pública.
 * PDF vai para outra aba no mesmo toque. O endereço blob não é revogado,
 * senão a aba fica em branco quando o card sai da tela.
 */
export function PreconfirmProofView({
  proofPath,
  headers,
  compact = false,
}: {
  proofPath: string;
  headers: () => Record<string, string>;
  compact?: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [proof, setProof] = useState<LoadedProof | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const current = proof;
    return () => {
      if (current?.kind === "image") URL.revokeObjectURL(current.url);
    };
  }, [proof]);

  const load = async () => {
    if (proof?.kind === "image") {
      setOpen(true);
      return;
    }
    if (proof?.kind === "pdf") {
      window.open(proof.url, "_blank");
      return;
    }
    const popup = window.open("about:blank", "_blank");
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`${BASE}${proofPath}`, { headers: headers() });
      if (res.status === 401 || res.status === 403) {
        popup?.close();
        setError("Sem permissão para ver o comprovante.");
        return;
      }
      if (!res.ok) {
        popup?.close();
        setError("Não foi possível abrir o comprovante.");
        return;
      }
      const blob = await res.blob();
      const mime = String(res.headers.get("content-type") || blob.type || "").toLowerCase();
      const kind = mime.startsWith("image/") ? "image" : "pdf";
      const url = URL.createObjectURL(blob);
      setProof({ url, kind });
      if (kind === "image") {
        popup?.close();
        setOpen(true);
        return;
      }
      if (popup && !popup.closed) {
        popup.location.href = url;
        try { popup.opener = null; } catch { /* a aba já seguiu sozinha */ }
        return;
      }
      window.open(url, "_blank");
    } catch {
      popup?.close();
      setError("Não foi possível abrir o comprovante.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="w-full"
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className={`flex w-full items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 text-left text-amber-950 ${compact ? "min-h-11 px-2 py-1.5" : "min-h-11 px-3 py-2"}`}
        onClick={() => { void load(); }}
        disabled={loading}
      >
        {loading ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" /> : <FileText className="h-4 w-4 shrink-0" />}
        {proof?.kind === "image" ? (
          <img src={proof.url} alt="Comprovante" className="h-10 w-10 shrink-0 rounded-md border border-amber-200 object-cover" />
        ) : null}
        <span className="text-xs font-semibold">
          {proof?.kind === "pdf" ? "Abrir PDF de novo" : "Ver comprovante"}
        </span>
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
