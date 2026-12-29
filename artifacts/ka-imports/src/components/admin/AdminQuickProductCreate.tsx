import { useEffect, useMemo, useState } from "react";
import { Loader2, PackagePlus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type AdminRequest = (url: string, init?: RequestInit) => Promise<Response>;

const UNITS = ["unidade", "caixa", "caneta", "frasco"] as const;

/** Lê a foto e reduz para no máximo 1200 px, em JPEG, antes de subir. */
async function readImageAsSmallDataUrl(file: File): Promise<string> {
  const original = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("READ_FAILED"));
    reader.readAsDataURL(file);
  });
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("IMAGE_FAILED"));
    img.src = original;
  });
  const scale = Math.min(1, 1200 / Math.max(image.width || 1, image.height || 1));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return original;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.85);
}

/**
 * Cadastro rápido de produto para quem não é o admin principal e tem a liberação.
 * O produto entra oculto na loja; o admin principal confere, coloca o custo e ativa em Produtos.
 * A API aplica as mesmas regras: este formulário não é a proteção.
 */
export function AdminQuickProductCreate({ request }: { request: AdminRequest }) {
  const [open, setOpen] = useState(false);
  const [categories, setCategories] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [brand, setBrand] = useState("");
  const [unit, setUnit] = useState<string>("unidade");
  const [price, setPrice] = useState("");
  const [description, setDescription] = useState("");
  const [image, setImage] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || categories.length > 0) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await request(`${BASE}/api/products`, { credentials: "include" });
        if (!res.ok) return;
        const data = await res.json() as { products?: Array<{ category?: string | null }> };
        const list = Array.from(new Set((data.products || [])
          .map((p) => String(p?.category || "").trim())
          .filter(Boolean)))
          .sort((a, b) => a.localeCompare(b, "pt-BR"));
        if (!cancelled) setCategories(list);
      } catch { /* a lista de categorias é só sugestão */ }
    })();
    return () => { cancelled = true; };
  }, [open, categories.length, request]);

  const priceNumber = useMemo(() => Number(String(price).replace(",", ".")), [price]);

  const reset = () => {
    setName(""); setCategory(""); setBrand(""); setUnit("unidade"); setPrice(""); setDescription(""); setImage(null);
  };

  const uploadImage = async (file: File | null) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) { toast.error("Envie uma imagem (JPG, PNG ou WebP)."); return; }
    setUploading(true);
    try {
      const imageData = await readImageAsSmallDataUrl(file);
      const res = await request(`${BASE}/api/admin/products/upload-image`, {
        method: "POST",
        body: JSON.stringify({ imageData }),
      });
      const data = await res.json().catch(() => ({})) as { imageUrl?: string; message?: string };
      if (!res.ok || !data.imageUrl) { toast.error(data.message || "Erro ao subir a foto."); return; }
      setImage(data.imageUrl);
    } catch {
      toast.error("Erro ao subir a foto.");
    } finally {
      setUploading(false);
    }
  };

  const save = async () => {
    if (!name.trim() || !category.trim()) { toast.error("Preencha nome e categoria."); return; }
    if (!Number.isFinite(priceNumber) || priceNumber <= 0) { toast.error("Informe um preço maior que zero."); return; }
    setSaving(true);
    try {
      const res = await request(`${BASE}/api/admin/products`, {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          category: category.trim(),
          brand: brand.trim() || null,
          unit,
          price: priceNumber,
          description: description.trim() || undefined,
          image,
        }),
      });
      const data = await res.json().catch(() => ({})) as { message?: string };
      if (!res.ok) { toast.error(data.message || "Erro ao cadastrar o produto."); return; }
      toast.success("Produto cadastrado. Ele fica oculto até o admin principal ativar.");
      reset();
      setOpen(false);
    } catch {
      toast.error("Erro ao cadastrar o produto.");
    } finally {
      setSaving(false);
    }
  };

  const inp = "w-full h-9 px-3 rounded-lg border border-border bg-white text-sm outline-none focus:border-primary";

  if (!open) {
    return (
      <div className="mb-4 flex justify-end">
        <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setOpen(true)}>
          <PackagePlus className="w-4 h-4" />Cadastrar produto
        </Button>
      </div>
    );
  }

  return (
    <div className="mb-4 rounded-2xl border border-border bg-white p-4 space-y-3">
      <div className="flex items-center justify-between">
        <p className="font-semibold">Cadastrar produto</p>
        <Button size="icon" variant="ghost" onClick={() => setOpen(false)}><X className="w-4 h-4" /></Button>
      </div>
      <p className="text-xs text-muted-foreground">
        O produto entra oculto na loja. O admin principal confere, coloca o custo e ativa em Produtos.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nome do produto" maxLength={255} className={inp} />
        <div>
          <input value={category} onChange={(e) => setCategory(e.target.value)} placeholder="Categoria" list="quick-product-categories" maxLength={255} className={inp} />
          <datalist id="quick-product-categories">
            {categories.map((item) => <option key={item} value={item} />)}
          </datalist>
        </div>
        <input value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="Marca (opcional)" maxLength={255} className={inp} />
        <select value={unit} onChange={(e) => setUnit(e.target.value)} className={inp}>
          {UNITS.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
        <input value={price} onChange={(e) => setPrice(e.target.value)} placeholder="Preço de venda (R$)" inputMode="decimal" className={inp} />
        <label className="flex h-9 cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-border px-3 text-sm">
          <input type="file" accept="image/jpeg,image/png,image/webp" className="sr-only"
            onChange={(e) => { void uploadImage(e.target.files?.[0] || null); e.target.value = ""; }} />
          {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
          {image ? "Foto enviada (trocar)" : "Enviar foto"}
        </label>
      </div>
      {image && <img src={image} alt="" className="h-20 w-20 rounded-lg object-cover border border-border" />}
      <textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Descrição (opcional)" maxLength={5000}
        className="w-full min-h-20 rounded-lg border border-border px-3 py-2 text-sm outline-none focus:border-primary" />
      <div className="flex justify-end">
        <Button size="sm" disabled={saving || uploading} onClick={() => { void save(); }} className="gap-1.5">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <PackagePlus className="w-4 h-4" />}Cadastrar
        </Button>
      </div>
    </div>
  );
}
