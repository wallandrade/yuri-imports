import { useCallback, useEffect, useMemo, useState, Fragment } from "react";
import { Button } from "@/components/ui/button";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  Truck,
} from "lucide-react";
import { toast } from "sonner";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

function formatDateBR(date: string | Date | undefined | null): string {
  if (!date) return "";
  const d = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

type TrackingEvent = {
  status: string;
  description?: string | null;
  location?: string | null;
  updated_at?: string | null;
  source?: string | null;
};

type TrackingBoardItem = {
  orderId: string;
  orderNumber?: number | null;
  clientName?: string | null;
  clientPhone?: string | null;
  orderStatus?: string | null;
  enviado?: boolean;
  sellerCode?: string | null;
  trackingCode?: string | null;
  shipmentId?: string | null;
  barcode?: string | null;
  deliveryMode?: string | null;
  status?: string | null;
  statusUpdatedAt?: string | null;
  freightCost?: number | null;
  labelUrl?: string | null;
  group: "delivered" | "in_transit" | "awaiting_pickup" | "awaiting" | "cancelled" | "other";
  lastEvents?: TrackingEvent[];
  /** Histórico completo, mais recente primeiro. */
  events?: TrackingEvent[];
};

type TrackingBoardSummary = {
  total: number;
  delivered: number;
  inTransit: number;
  awaitingPickup: number;
  awaiting: number;
  cancelled: number;
  other: number;
};

type TowerPeriod = "open" | "today" | "7" | "30" | "60";

type TowerFocus =
  | { type: "all" }
  | { type: "carrier"; carrier: string }
  | { type: "kind"; kind: string };

type TowerCarrierRank = { carrier: string; count: number; percent: number };
type TowerKindRank = { kind: string; label: string; count: number; percent: number };

type TowerItem = {
  orderId: string;
  packageId?: string | null;
  orderNumber?: number | null;
  clientName?: string | null;
  clientPhone?: string | null;
  trackingCode?: string | null;
  carrier: string;
  kind: string;
  kindLabel: string;
  action: string;
  status?: string | null;
  statusUpdatedAt?: string | null;
};

type TowerPayload = {
  occurrences: number;
  byCarrier: TowerCarrierRank[];
  byKind: TowerKindRank[];
  items: TowerItem[];
  listTruncated: boolean;
};

const TOWER_PERIODS: Array<{ value: TowerPeriod; label: string }> = [
  { value: "open", label: "Abertas (90 dias)" },
  { value: "today", label: "Hoje" },
  { value: "7", label: "Últimos 7 dias" },
  { value: "30", label: "Últimos 30 dias" },
  { value: "60", label: "Últimos 60 dias" },
];

type Props = {
  authHeaders: () => HeadersInit;
  onUnauthorized: () => void;
  onGoToOrder?: (orderId: string, orderCreatedAt?: string | null) => void;
};

const groupLabel: Record<TrackingBoardItem["group"], string> = {
  delivered: "Entregue",
  in_transit: "Em trânsito",
  awaiting_pickup: "Aguardando ser coletado",
  awaiting: "Aguardando (pagamento / criado)",
  cancelled: "Cancelado",
  other: "Outros",
};

/** Cores do badge Status frete conforme o evento EE (não só o group genérico). */
function freightStatusBadgeClass(
  status: string | null | undefined,
  group?: TrackingBoardItem["group"],
): string {
  const s = String(status || "").toLowerCase().trim();

  if (/cancelad/.test(s) || /aguardando\s+cancelamento/.test(s) || group === "cancelled") {
    return "bg-red-50 text-red-800 border-red-200";
  }
  if (/entregue/.test(s) || group === "delivered") {
    return "bg-emerald-50 text-emerald-800 border-emerald-200";
  }
  if (/saiu para entrega|saiu p\/ entrega|em rota/.test(s)) {
    return "bg-sky-50 text-sky-800 border-sky-200";
  }
  if (
    /pronto para envio|etiqueta emitida|etiqueta gerada|dc-e emitida|dce emitida|processando envio|aguardando expedi|aguardando coleta|aguardando postagem/.test(s) ||
    group === "awaiting_pickup"
  ) {
    return "bg-amber-50 text-amber-900 border-amber-200";
  }
  if (/aguardando pagamento|envio criado/.test(s) || group === "awaiting") {
    return "bg-yellow-50 text-yellow-900 border-yellow-200";
  }
  if (/expedido|recebido|recebida|coletado|coleta recebida|coleta efetuada|postado|tr[aâ]nsito|transfer[eê]ncia|n[aã]o entrou|depositad/.test(s) || group === "in_transit") {
    return "bg-slate-100 text-slate-700 border-slate-300";
  }
  return "bg-muted text-muted-foreground border-border";
}

function groupBadgeClass(group: TrackingBoardItem["group"]): string {
  return freightStatusBadgeClass(null, group);
}

function formatDeclaredValueInput(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(Number(value))) return "";
  return Number(value).toFixed(2).replace(".", ",");
}

function readDeclaredRangeDraft(minRaw: string, maxRaw: string): { min: number; max: number } | { error: string } | null {
  const minText = minRaw.trim();
  const maxText = maxRaw.trim();
  if (!minText && !maxText) return null;
  if (!minText || !maxText) {
    return { error: "Informe o valor mínimo e o máximo, ou deixe os dois vazios." };
  }
  const min = Number(minText.replace(",", "."));
  const max = Number(maxText.replace(",", "."));
  if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max > 3000 || min > max) {
    return { error: "Faixa inválida. O mínimo precisa ser menor ou igual ao máximo, até 3000." };
  }
  return { min, max };
}

function randomValueInRangeText(min: number, max: number): string {
  const low = Math.round(Math.min(min, max) * 100);
  const high = Math.round(Math.max(min, max) * 100);
  const span = Math.max(1, high - low + 1);
  let offset = Math.floor(Math.random() * span);
  if (offset < 0) offset = 0;
  if (offset >= span) offset = span - 1;
  return ((low + offset) / 100).toFixed(2).replace(".", ",");
}

type LabelOptionDraft = { id: string; name: string; value: string };

const LABEL_POOL_MAX = 50;

const SUGGESTED_LABEL_OPTIONS: Array<{ name: string; value: string }> = [
  { name: "Perfume feminino importado 100 ml", value: "902,68" },
  { name: "Sérum facial antienvelhecimento premium", value: "930,43" },
  { name: "Relógio feminino de aço inoxidável", value: "814,46" },
  { name: "Óculos de sol feminino de grife", value: "985,30" },
  { name: "Carteira feminina de couro legítimo", value: "876,20" },
  { name: "Brinco de ouro 18K pequeno", value: "941,15" },
  { name: "Anel solitário feminino", value: "858,90" },
  { name: "Pulseira feminina de prata com cristais", value: "967,40" },
  { name: "Colar feminino com pedra natural", value: "823,75" },
  { name: "Pingente de ouro 18K", value: "912,08" },
  { name: "Creme facial regenerador importado", value: "889,55" },
  { name: "Mini bolsa feminina de grife", value: "954,12" },
  { name: "Porta-cartões feminino de luxo", value: "837,60" },
  { name: "Aparelho massageador facial elétrico", value: "978,25" },
  { name: "Escova de limpeza facial eletrônica premium", value: "865,33" },
  { name: "Depilador elétrico feminino premium", value: "921,70" },
  { name: "Mini prancha de cabelo profissional", value: "848,19" },
  { name: "Modelador de cachos portátil", value: "993,80" },
  { name: "Kit de maquiagem importada de luxo", value: "806,42" },
  { name: "Paleta de sombras de edição limitada", value: "917,55" },   
    { name: "Creme importado para área dos olhos", value: "845,27" },   
    { name: "Kit de batons de luxo", value: "963,18" },   
    { name: "Perfume feminino de nicho 50 ml", value: "889,40" },   
    { name: "Óleo facial regenerador premium", value: "918,73" },   
    { name: "Máscara facial eletrônica compacta", value: "857,62" },   
    { name: "Smartwatch feminino compacto", value: "975,44" },   
    { name: "Fone Bluetooth premium rosé", value: "834,91" },   
    { name: "Tornozeleira feminina de ouro", value: "946,28" },   
    { name: "Piercing de ouro com pedra preciosa", value: "901,37" },   
    { name: "Broche feminino com cristais importados", value: "872,54" },   
    { name: "Bracelete feminino de designer", value: "988,16" },   
    { name: "Conjunto de brincos e colar de prata", value: "819,83" },   
    { name: "Gargantilha feminina de designer", value: "935,69" },   
    { name: "Medalha religiosa de ouro pequena", value: "864,05" },   
    { name: "Brinco de pérolas naturais", value: "952,31" },   
    { name: "Anel feminino com topázio", value: "827,48" },   
    { name: "Pulseira feminina com berloques", value: "914,92" },   
    { name: "Nécessaire feminina de grife", value: "883,26" },   
    { name: "Lenço feminino de seda italiana", value: "971,58" },   
    { name: "Cinto feminino de couro de grife", value: "842,14" },   
    { name: "Presilha de cabelo de grife", value: "926,77" },   
    { name: "Chaveiro feminino de designer", value: "859,39" },   
    { name: "Porta-joias portátil de couro premium", value: "984,63" },   
    { name: "Espelho compacto de maquiagem de luxo", value: "811,95" },   
    { name: "Aparelho facial de microcorrente", value: "943,52" },   
    { name: "Aparelho portátil de fototerapia facial", value: "877,08" },   
    { name: "Massageador elétrico para área dos olhos", value: "961,84" },   
    { name: "Kit de pincéis profissionais importados", value: "831,67" },   
    { name: "Tratamento capilar premium em ampolas", value: "908,23" },   
    { name: "Concentrado facial de vitamina C importado", value: "896,41" },
];

let labelOptionSeq = 0;
function nextLabelOptionId(): string {
  
  labelOptionSeq += 1;
  return `label-opt-${labelOptionSeq}`;
}

function labelOptionDraft(name: string, value: string): LabelOptionDraft {
  return { id: nextLabelOptionId(), name, value };
}

function labelOptionsSnapshot(qty: string, rows: LabelOptionDraft[], valueMin: string, valueMax: string): string {
  return JSON.stringify({
    qty: qty.trim(),
    valueMin: valueMin.trim(),
    valueMax: valueMax.trim(),
    rows: rows.map((row) => ({ name: row.name.trim(), value: row.value.trim() })),
  });
}

export default function AdminEnvioEcomTrackingPanel({
  authHeaders,
  onUnauthorized,
  onGoToOrder,
}: Props) {
  const [items, setItems] = useState<TrackingBoardItem[]>([]);
  const [summary, setSummary] = useState<TrackingBoardSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [group, setGroup] = useState<"all" | TrackingBoardItem["group"]>("all");
  const [configured, setConfigured] = useState(true);
  const [itemQtyDraft, setItemQtyDraft] = useState("1");
  const [itemValueMinDraft, setItemValueMinDraft] = useState("");
  const [itemValueMaxDraft, setItemValueMaxDraft] = useState("");
  const [itemOptionsDraft, setItemOptionsDraft] = useState<LabelOptionDraft[]>(() => [
    labelOptionDraft("Mercadoria", "5,00"),
  ]);
  const [itemLabelSavedSnapshot, setItemLabelSavedSnapshot] = useState("");
  const [itemLabelReady, setItemLabelReady] = useState(false);
  const [itemPoolMax, setItemPoolMax] = useState(LABEL_POOL_MAX);
  const [itemNameLoading, setItemNameLoading] = useState(true);
  const [itemNameSaving, setItemNameSaving] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [towerPeriod, setTowerPeriod] = useState<TowerPeriod>("open");
  const [towerFocus, setTowerFocus] = useState<TowerFocus | null>(null);
  const [tower, setTower] = useState<TowerPayload | null>(null);
  const [towerLoading, setTowerLoading] = useState(true);

  const fetchItemName = useCallback(async () => {
    setItemNameLoading(true);
    try {
      const res = await fetch(`${BASE}/api/admin/envioecom/shipment-item-name`, {
        headers: authHeaders(),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json() as {
        name?: string;
        defaultName?: string;
        quantity?: number;
        defaultQuantity?: number;
        declaredValue?: number | null;
        defaultDeclaredValue?: number;
        maxOptions?: number;
        options?: Array<{ name?: string; declaredValue?: number }>;
        valueMin?: number | null;
        valueMax?: number | null;
        message?: string;
      };
      if (!res.ok) {
        toast.error(data.message || "Falha ao carregar dados da etiqueta EnvioEcom.");
        return;
      }
      const name = String(data.name || data.defaultName || "Mercadoria").trim() || "Mercadoria";
      const qty = Math.max(1, Number(data.quantity || data.defaultQuantity || 1) || 1);
      const valueText = formatDeclaredValueInput(
        data.declaredValue ?? data.defaultDeclaredValue ?? 5,
      ) || "5,00";
      const loaded = Array.isArray(data.options) ? data.options : [];
      const rows = loaded.length
        ? loaded.slice(0, LABEL_POOL_MAX).map((row) => labelOptionDraft(
          String(row.name || "").trim() || "Mercadoria",
          formatDeclaredValueInput(row.declaredValue) || "5,00",
        ))
        : [labelOptionDraft(name, valueText)];
      const qtyText = String(qty);
      const minText = formatDeclaredValueInput(data.valueMin);
      const maxText = formatDeclaredValueInput(data.valueMax);
      setItemPoolMax(Math.max(1, Number(data.maxOptions) || LABEL_POOL_MAX));
      setItemQtyDraft(qtyText);
      setItemValueMinDraft(minText);
      setItemValueMaxDraft(maxText);
      setItemOptionsDraft(rows);
      setItemLabelSavedSnapshot(labelOptionsSnapshot(qtyText, rows, minText, maxText));
      setItemLabelReady(true);
    } catch {
      toast.error("Erro ao carregar dados da etiqueta EnvioEcom.");
    } finally {
      setItemNameLoading(false);
    }
  }, [authHeaders, onUnauthorized]);

  const saveItemName = async () => {
    const rawQty = itemQtyDraft.trim() || "1";
    const qty = Number(rawQty.replace(",", "."));
    if (!Number.isFinite(qty) || qty < 1 || qty > 999) {
      toast.error("Quantidade inválida. Use de 1 a 999.");
      return;
    }
    const options = itemOptionsDraft.map((row) => ({
      name: row.name.trim().slice(0, 120),
      declaredValue: row.value.trim(),
    }));
    if (!options.length) {
      toast.error("Deixe pelo menos 1 opção de nome e valor.");
      return;
    }
    if (options.length > itemPoolMax) {
      toast.error(`Use no máximo ${itemPoolMax} opções.`);
      return;
    }
    const minText = itemValueMinDraft.trim();
    const maxText = itemValueMaxDraft.trim();
    if ((minText && !maxText) || (!minText && maxText)) {
      toast.error("Informe o valor mínimo e o máximo, ou deixe os dois vazios.");
      return;
    }
    if (minText && maxText) {
      const minValue = Number(minText.replace(",", "."));
      const maxValue = Number(maxText.replace(",", "."));
      if (!Number.isFinite(minValue) || !Number.isFinite(maxValue) || minValue < 0 || maxValue > 3000 || minValue > maxValue) {
        toast.error("Faixa inválida. O mínimo precisa ser menor ou igual ao máximo, até 3000.");
        return;
      }
      if (Math.round(qty) * maxValue > 3000) {
        toast.error("Quantidade × máximo passa de R$ 3000. Baixe o máximo ou a quantidade.");
        return;
      }
    }
    for (let i = 0; i < options.length; i += 1) {
      if (!options[i].name) {
        toast.error(`Informe o nome da opção ${i + 1}.`);
        return;
      }
      const parsedValue = Number(options[i].declaredValue.replace(",", ".") || "");
      if (!Number.isFinite(parsedValue) || parsedValue < 0 || parsedValue > 3000) {
        toast.error(`Valor inválido na opção ${i + 1}. Use de 0 a 3000.`);
        return;
      }
    }
    setItemNameSaving(true);
    try {
      const res = await fetch(`${BASE}/api/admin/envioecom/shipment-item-name`, {
        method: "PUT",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({
          quantity: Math.round(qty),
          options,
          valueMin: minText,
          valueMax: maxText,
        }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json() as {
        quantity?: number;
        options?: Array<{ name?: string; declaredValue?: number }>;
        valueMin?: number | null;
        valueMax?: number | null;
        message?: string;
      };
      if (!res.ok) {
        toast.error(data.message || "Falha ao salvar dados da etiqueta.");
        return;
      }
      const savedQty = String(Math.max(1, Number(data.quantity || qty) || 1));
      const fromApi = Array.isArray(data.options) ? data.options : [];
      const normalized = (fromApi.length ? fromApi : options).map((row) => labelOptionDraft(
        String(row.name || "").trim() || "Mercadoria",
        formatDeclaredValueInput(typeof row.declaredValue === "number" ? row.declaredValue : Number(String(row.declaredValue).replace(",", "."))) || "5,00",
      ));
      const savedMin = formatDeclaredValueInput(data.valueMin);
      const savedMax = formatDeclaredValueInput(data.valueMax);
      setItemQtyDraft(savedQty);
      setItemValueMinDraft(savedMin);
      setItemValueMaxDraft(savedMax);
      setItemOptionsDraft(normalized);
      setItemLabelSavedSnapshot(labelOptionsSnapshot(savedQty, normalized, savedMin, savedMax));
      toast.success(
        savedMin && savedMax
          ? `${normalized.length} nomes salvos. Cada etiqueta usa um valor entre R$ ${savedMin} e R$ ${savedMax}.`
          : normalized.length > 1
            ? `${normalized.length} opções salvas. Cada etiqueta nova pega a próxima, sem repetir até acabar a lista.`
            : "Etiqueta salva. Só o próximo create usa esses dados.",
      );
    } catch {
      toast.error("Erro ao salvar dados da etiqueta.");
    } finally {
      setItemNameSaving(false);
    }
  };

  const fetchBoard = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ limit: "200" });
      if (q.trim()) params.set("q", q.trim());
      if (group !== "all") params.set("group", group);
      const res = await fetch(`${BASE}/api/admin/envioecom/tracking-board?${params}`, {
        headers: authHeaders(),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json() as {
        items?: TrackingBoardItem[];
        summary?: TrackingBoardSummary;
        configured?: boolean;
        message?: string;
      };
      if (!res.ok) {
        toast.error(data.message || "Falha ao carregar rastreios.");
        return;
      }
      setItems(Array.isArray(data.items) ? data.items : []);
      setSummary(data.summary || null);
      setConfigured(data.configured !== false);
    } catch {
      toast.error("Erro ao carregar painel de rastreios.");
    } finally {
      setLoading(false);
    }
  }, [authHeaders, group, onUnauthorized, q]);

  useEffect(() => {
    void fetchBoard();
  }, [fetchBoard]);

  const towerCarrier = towerFocus?.type === "carrier" ? towerFocus.carrier : "";
  const towerKind = towerFocus?.type === "kind" ? towerFocus.kind : "";

  const fetchTower = useCallback(async () => {
    setTowerLoading(true);
    try {
      const params = new URLSearchParams({ period: towerPeriod });
      if (towerCarrier) params.set("carrier", towerCarrier);
      if (towerKind) params.set("kind", towerKind);
      const res = await fetch(`${BASE}/api/admin/envioecom/control-tower?${params}`, {
        headers: authHeaders(),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json() as Partial<TowerPayload> & { message?: string };
      if (!res.ok) {
        toast.error(data.message || "Falha ao carregar ocorrências.");
        return;
      }
      setTower({
        occurrences: Number(data.occurrences) || 0,
        byCarrier: Array.isArray(data.byCarrier) ? data.byCarrier : [],
        byKind: Array.isArray(data.byKind) ? data.byKind : [],
        items: Array.isArray(data.items) ? data.items : [],
        listTruncated: Boolean(data.listTruncated),
      });
    } catch {
      toast.error("Erro ao carregar ocorrências.");
    } finally {
      setTowerLoading(false);
    }
  }, [authHeaders, onUnauthorized, towerCarrier, towerKind, towerPeriod]);

  useEffect(() => {
    void fetchTower();
  }, [fetchTower]);

  const toggleTowerFocus = (next: TowerFocus) => {
    setTowerFocus((prev) => {
      if (!prev || prev.type !== next.type) return next;
      if (prev.type === "all" && next.type === "all") return null;
      if (prev.type === "carrier" && next.type === "carrier" && prev.carrier === next.carrier) return null;
      if (prev.type === "kind" && next.type === "kind" && prev.kind === next.kind) return null;
      return next;
    });
  };

  useEffect(() => {
    void fetchItemName();
  }, [fetchItemName]);

  const syncBatch = async () => {
    setSyncing(true);
    try {
      const res = await fetch(`${BASE}/api/admin/envioecom/tracking-board/sync`, {
        method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ limit: 20 }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json() as { synced?: number; failed?: number; message?: string };
      if (!res.ok) {
        toast.error(data.message || "Falha no sync em lote.");
        return;
      }
      toast.success(
        `Sync: ${data.synced || 0} ok${data.failed ? `, ${data.failed} falha(s)` : ""} (prioriza Pronto/aguardando coleta).`,
      );
      // Volta para Todos para não “sumir” pedido que saiu do filtro atual
      if (group !== "all") setGroup("all");
      else await fetchBoard();
    } catch {
      toast.error("Erro ao sincronizar rastreios.");
    } finally {
      setSyncing(false);
    }
  };

  const syncOne = async (item: TrackingBoardItem) => {
    setSyncingId(item.orderId);
    try {
      const knownId = String(item.shipmentId || "").trim();
      const knownBarcode = String(item.barcode || item.trackingCode || "").trim();
      const body: Record<string, string> = knownId
        ? { shipment_id: knownId }
        : knownBarcode
          ? { barcode: knownBarcode }
          : {};
      const res = await fetch(`${BASE}/api/admin/envioecom/orders/${item.orderId}/sync`, {
        method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json() as {
        tracking?: { status?: string | null };
        resolved?: { status?: string | null };
        message?: string;
      };
      if (!res.ok) {
        toast.error(data.message || "Falha ao sincronizar.");
        return;
      }
      const newStatus = data.resolved?.status || data.tracking?.status;
      toast.success(newStatus ? `Status: ${newStatus}` : "Sincronizado.");
      // Se estava filtrado (ex. Aguardando coleta), limpa filtro para o pedido não sumir
      if (group !== "all") setGroup("all");
      else await fetchBoard();
    } catch {
      toast.error("Erro ao sincronizar pedido.");
    } finally {
      setSyncingId(null);
    }
  };

  const cards = useMemo(() => ([
    { key: "total", group: "all" as const, label: "Total com envio", value: summary?.total ?? items.length },
    { key: "awaitingPickup", group: "awaiting_pickup" as const, label: "Aguardando ser coletado", value: summary?.awaitingPickup ?? 0 },
    { key: "awaiting", group: "awaiting" as const, label: "Aguardando (outros)", value: summary?.awaiting ?? 0 },
    { key: "inTransit", group: "in_transit" as const, label: "Em trânsito", value: summary?.inTransit ?? 0 },
    { key: "delivered", group: "delivered" as const, label: "Entregues", value: summary?.delivered ?? 0 },
    { key: "cancelled", group: "cancelled" as const, label: "Cancelados", value: summary?.cancelled ?? 0 },
  ]), [items.length, summary]);

  const itemNameDirty = labelOptionsSnapshot(itemQtyDraft, itemOptionsDraft, itemValueMinDraft, itemValueMaxDraft) !== itemLabelSavedSnapshot;

  const updateOption = (id: string, patch: Partial<Pick<LabelOptionDraft, "name" | "value">>) => {
    setItemOptionsDraft((rows) => rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const applySuggestedOptions = () => {
    const range = readDeclaredRangeDraft(itemValueMinDraft, itemValueMaxDraft);
    if (range && "error" in range) {
      toast.error(range.error);
      return;
    }
    setItemOptionsDraft(SUGGESTED_LABEL_OPTIONS.map((row) => labelOptionDraft(
      row.name,
      range ? randomValueInRangeText(range.min, range.max) : row.value,
    )));
    if (range) {
      toast.success(`50 sugestões com valor entre R$ ${formatDeclaredValueInput(range.min)} e R$ ${formatDeclaredValueInput(range.max)}. Salve para gravar.`);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-teal-100 bg-teal-50/50 p-4 flex flex-col lg:flex-row lg:items-center gap-3 justify-between">
        <div>
          <p className="text-sm font-bold text-teal-900 flex items-center gap-2">
            <Truck className="w-4 h-4" />
            Painel de rastreios EnvioEcom
          </p>
          <p className="text-xs text-teal-800/80 mt-1">
            Status e últimas atualizações de todos os pedidos com envio. Sync na linha = igual ao card do pedido.
            “Sync abertos” puxa até 20, priorizando Pronto/aguardando coleta.
          </p>
          {!configured && (
            <p className="text-xs text-amber-800 mt-1 font-semibold">
              EnvioEcom não configurado no servidor (token/credenciais).
            </p>
          )}
        </div>
        <div className="flex gap-2 flex-wrap">
          <Button
            size="sm"
            variant="outline"
            className="gap-1.5"
            disabled={loading || syncing}
            onClick={() => { void fetchBoard(); }}
          >
            {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            Atualizar lista
          </Button>
          <Button
            size="sm"
            className="gap-1.5 bg-teal-700 hover:bg-teal-800"
            disabled={loading || syncing || !configured}
            title="Sincroniza até 20 abertos; prioriza etiqueta/Pronto para envio"
            onClick={() => { void syncBatch(); }}
          >
            {syncing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            Sync abertos (até 20)
          </Button>
        </div>
      </div>

      <div className="rounded-2xl border border-amber-200 bg-amber-50/60 p-4 space-y-3">
        <div>
          <p className="text-sm font-bold text-amber-950">Item da etiqueta EnvioEcom</p>
          <p className="text-xs text-amber-900/80 mt-0.5">
            O create manda sempre 1 linha. O nome vem da próxima opção da lista e não repete até a lista acabar.
            Com mínimo e máximo, o valor declarado de cada etiqueta fica nessa faixa e o valor da linha não entra.
            Usar 50 sugestões, com a faixa preenchida, coloca em cada linha um valor dentro do mínimo e do máximo.
            A quantidade vale para todas.
            Pedido, estoque, comissão e cotação (pacote 2×12×17, 0,3 kg, R$ 5) não mudam. Envios já gerados não mudam.
          </p>
        </div>
        <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
          <label className="flex items-center gap-2 text-xs font-semibold text-amber-950">
            Qtd
            <input
              value={itemQtyDraft}
              onChange={(e) => {
                const next = e.target.value.replace(/[^\d]/g, "").slice(0, 3);
                setItemQtyDraft(next);
              }}
              disabled={itemNameLoading || itemNameSaving || !itemLabelReady}
              inputMode="numeric"
              placeholder="1"
              className="w-20 h-11 px-3 rounded-xl border-2 border-amber-200 bg-white focus:border-amber-500 outline-none text-sm font-normal"
            />
          </label>
          <label className="flex items-center gap-2 text-xs font-semibold text-amber-950">
            Mínimo
            <input
              value={itemValueMinDraft}
              onChange={(e) => setItemValueMinDraft(e.target.value.replace(/[^\d.,]/g, "").slice(0, 8))}
              disabled={itemNameLoading || itemNameSaving || !itemLabelReady}
              inputMode="decimal"
              placeholder="100"
              className="w-24 h-11 px-3 rounded-xl border-2 border-amber-200 bg-white focus:border-amber-500 outline-none text-sm font-normal"
            />
          </label>
          <label className="flex items-center gap-2 text-xs font-semibold text-amber-950">
            Máximo
            <input
              value={itemValueMaxDraft}
              onChange={(e) => setItemValueMaxDraft(e.target.value.replace(/[^\d.,]/g, "").slice(0, 8))}
              disabled={itemNameLoading || itemNameSaving || !itemLabelReady}
              inputMode="decimal"
              placeholder="500"
              className="w-24 h-11 px-3 rounded-xl border-2 border-amber-200 bg-white focus:border-amber-500 outline-none text-sm font-normal"
            />
          </label>
          <Button
            type="button"
            variant="outline"
            className="h-11 border-amber-300 bg-white"
            disabled={itemNameLoading || itemNameSaving || !itemLabelReady}
            onClick={applySuggestedOptions}
          >
            Usar 50 sugestões
          </Button>
          <Button
            className="h-11 gap-1.5 bg-amber-700 hover:bg-amber-800 sm:ml-auto"
            disabled={itemNameLoading || itemNameSaving || !itemLabelReady || !itemNameDirty}
            onClick={() => { void saveItemName(); }}
          >
            {itemNameSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            {itemNameSaving ? "Salvando..." : "Salvar"}
          </Button>
        </div>
        <div className="max-h-80 overflow-y-auto space-y-2 pr-1">
          {itemOptionsDraft.map((row, index) => (
            <div key={row.id} className="flex gap-2 items-center">
              <span className="w-6 shrink-0 text-xs font-semibold text-amber-900/70">{index + 1}</span>
              <input
                value={row.name}
                onChange={(e) => updateOption(row.id, { name: e.target.value.slice(0, 120) })}
                disabled={itemNameLoading || itemNameSaving || !itemLabelReady}
                placeholder="Ex.: Perfume feminino importado 100 ml"
                className="flex-1 min-w-0 h-11 px-3 rounded-xl border-2 border-amber-200 bg-white focus:border-amber-500 outline-none text-sm"
                maxLength={120}
              />
              <input
                value={row.value}
                onChange={(e) => {
                  const next = e.target.value.replace(/[^\d.,]/g, "").slice(0, 8);
                  updateOption(row.id, { value: next });
                }}
                disabled={itemNameLoading || itemNameSaving || !itemLabelReady}
                inputMode="decimal"
                placeholder="R$"
                className="w-24 sm:w-28 h-11 px-3 rounded-xl border-2 border-amber-200 bg-white focus:border-amber-500 outline-none text-sm"
              />
              <Button
                type="button"
                variant="outline"
                className="h-11 w-11 shrink-0 border-amber-200 bg-white px-0"
                disabled={itemNameLoading || itemNameSaving || !itemLabelReady || itemOptionsDraft.length <= 1}
                title="Remover opção"
                onClick={() => {
                  setItemOptionsDraft((rows) => rows.filter((item) => item.id !== row.id));
                }}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </Button>
            </div>
          ))}
        </div>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2 justify-between">
          <Button
            type="button"
            variant="outline"
            className="h-10 gap-1.5 border-amber-300 bg-white"
            disabled={itemNameLoading || itemNameSaving || !itemLabelReady || itemOptionsDraft.length >= itemPoolMax}
            onClick={() => {
              setItemOptionsDraft((rows) => [...rows, labelOptionDraft("", "")]);
            }}
          >
            <Plus className="w-3.5 h-3.5" />
            Adicionar opção
          </Button>
          <p className="text-[11px] text-amber-900/70">
            {itemNameLoading
              ? "Carregando…"
              : itemValueMinDraft.trim() && itemValueMaxDraft.trim()
                ? `${itemOptionsDraft.length} nomes · qty ${itemQtyDraft.trim() || "1"} · valor entre R$ ${itemValueMinDraft.trim()} e R$ ${itemValueMaxDraft.trim()}`
                : `${itemOptionsDraft.length} opção(ões) · qty ${itemQtyDraft.trim() || "1"} · cada create usa o valor da linha`}
          </p>
        </div>
      </div>

      <section className="rounded-2xl border border-border bg-white p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <p className="text-sm font-bold text-foreground">Ocorrências</p>
            <p className="text-xs text-muted-foreground mt-0.5">
              Problema aberto na última movimentação. Não marca Enviado, não baixa estoque e não tira da cópia.
            </p>
          </div>
          <select
            value={towerPeriod}
            onChange={(e) => {
              setTowerFocus(null);
              setTowerPeriod(e.target.value as TowerPeriod);
            }}
            className="h-10 px-3 rounded-xl border-2 border-border bg-white text-sm"
          >
            {TOWER_PERIODS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </div>

        <button
          type="button"
          onClick={() => toggleTowerFocus({ type: "all" })}
          className={`rounded-xl border px-3 py-3 text-left transition-colors w-full sm:max-w-xs ${
            towerFocus?.type === "all"
              ? "border-amber-500 bg-amber-50 ring-1 ring-amber-400"
              : "border-amber-200 bg-amber-50/40 hover:bg-amber-50"
          }`}
        >
          <p className="text-[11px] uppercase tracking-wide text-amber-900/80 font-semibold">Ocorrências</p>
          <p className="text-2xl font-bold text-foreground mt-1">
            {towerLoading && !tower ? "…" : tower?.occurrences ?? 0}
          </p>
          <p className="text-[11px] text-amber-900 mt-1 font-medium">
            {towerFocus?.type === "all" ? "Fechar" : "Ver mais"}
          </p>
        </button>

        <div className="grid md:grid-cols-2 gap-3">
          <div className="rounded-xl border border-border p-3">
            <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Transportadoras</p>
            {towerLoading && !tower ? (
              <p className="text-xs text-muted-foreground mt-2">Carregando…</p>
            ) : !tower?.byCarrier.length ? (
              <p className="text-xs text-muted-foreground mt-2">Nenhuma transportadora com ocorrência.</p>
            ) : (
              <ul className="mt-2 divide-y divide-border">
                {tower.byCarrier.map((row) => {
                  const active = towerFocus?.type === "carrier" && towerFocus.carrier === row.carrier;
                  return (
                    <li key={row.carrier} className="flex items-center justify-between gap-2 py-2">
                      <div>
                        <p className="text-sm font-medium text-foreground">{row.carrier}</p>
                        <p className="text-[11px] text-muted-foreground">{row.count} · {row.percent}%</p>
                      </div>
                      <button
                        type="button"
                        className="text-xs font-semibold text-teal-700"
                        onClick={() => toggleTowerFocus({ type: "carrier", carrier: row.carrier })}
                      >
                        {active ? "Fechar" : "Ver mais"}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div className="rounded-xl border border-border p-3">
            <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Tipos</p>
            {towerLoading && !tower ? (
              <p className="text-xs text-muted-foreground mt-2">Carregando…</p>
            ) : !tower?.byKind.length ? (
              <p className="text-xs text-muted-foreground mt-2">Nenhum tipo de ocorrência.</p>
            ) : (
              <ul className="mt-2 divide-y divide-border">
                {tower.byKind.map((row) => {
                  const active = towerFocus?.type === "kind" && towerFocus.kind === row.kind;
                  return (
                    <li key={row.kind} className="flex items-center justify-between gap-2 py-2">
                      <div>
                        <p className="text-sm font-medium text-foreground">{row.label}</p>
                        <p className="text-[11px] text-muted-foreground">{row.count} · {row.percent}%</p>
                      </div>
                      <button
                        type="button"
                        className="text-xs font-semibold text-teal-700"
                        onClick={() => toggleTowerFocus({ type: "kind", kind: row.kind })}
                      >
                        {active ? "Fechar" : "Ver mais"}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        {towerFocus && (
          <div className="overflow-x-auto rounded-xl border border-border">
            {tower?.listTruncated && (
              <p className="px-3 py-2 text-[11px] text-amber-900 bg-amber-50 border-b border-amber-100">
                Mostrando as 200 atualizações mais antigas. O total e os rankings usam o período inteiro.
              </p>
            )}
            {towerLoading ? (
              <div className="flex items-center justify-center py-8 text-muted-foreground text-sm">
                <Loader2 className="w-4 h-4 animate-spin mr-2" />
                Carregando…
              </div>
            ) : !tower?.items.length ? (
              <p className="px-3 py-6 text-sm text-center text-muted-foreground">Nenhuma ocorrência neste recorte.</p>
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/40 text-left">
                    <th className="px-3 py-2 font-semibold text-muted-foreground">Pedido</th>
                    <th className="px-3 py-2 font-semibold text-muted-foreground">Cliente</th>
                    <th className="px-3 py-2 font-semibold text-muted-foreground">Tipo</th>
                    <th className="px-3 py-2 font-semibold text-muted-foreground">Ação</th>
                    <th className="px-3 py-2 font-semibold text-muted-foreground">Atualização</th>
                    <th className="px-3 py-2 font-semibold text-muted-foreground" />
                  </tr>
                </thead>
                <tbody>
                  {tower.items.map((item) => (
                    <tr key={`${item.orderId}:${item.packageId || "order"}`} className="border-b border-border/70 align-top">
                      <td className="px-3 py-2.5">
                        <p className="font-bold text-foreground">
                          #{item.orderNumber != null ? item.orderNumber : item.orderId.slice(0, 8)}
                        </p>
                        <p className="text-[11px] text-muted-foreground">{item.carrier}</p>
                        <p className="font-mono text-[11px] text-muted-foreground break-all">{item.trackingCode || "—"}</p>
                      </td>
                      <td className="px-3 py-2.5">
                        <p className="font-medium text-foreground">{item.clientName || "—"}</p>
                        {item.clientPhone && (
                          <p className="text-[11px] text-muted-foreground">{item.clientPhone}</p>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <p className="font-medium text-foreground">{item.kindLabel}</p>
                        {item.status && (
                          <p className="text-[11px] text-muted-foreground max-w-[180px]">{item.status}</p>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-xs text-foreground max-w-[220px]">{item.action}</td>
                      <td className="px-3 py-2.5 text-xs text-muted-foreground whitespace-nowrap">
                        {item.statusUpdatedAt ? formatDateBR(item.statusUpdatedAt) : "—"}
                      </td>
                      <td className="px-3 py-2.5">
                        {onGoToOrder && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 text-xs"
                            onClick={() => onGoToOrder(item.orderId)}
                          >
                            Pedido
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </section>

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        {cards.map((card) => {
          const active = group === card.group;
          return (
            <button
              key={card.key}
              type="button"
              title={
                card.key === "awaitingPickup"
                  ? "Etiqueta gerada / pronta — ainda não coletado"
                  : undefined
              }
              onClick={() => setGroup(card.group)}
              className={`rounded-xl border px-3 py-3 text-left transition-colors ${
                active
                  ? "border-teal-500 bg-teal-50 ring-1 ring-teal-400"
                  : "border-border bg-white hover:bg-muted/40"
              }`}
            >
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground font-semibold">{card.label}</p>
              <p className="text-2xl font-bold text-foreground mt-1">{card.value}</p>
            </button>
          );
        })}
      </div>

      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void fetchBoard();
            }}
            placeholder="Buscar nº pedido, cliente, código, status..."
            className="w-full h-11 pl-10 pr-3 rounded-xl border-2 border-border bg-white focus:border-primary outline-none text-sm"
          />
        </div>
        <select
          value={group}
          onChange={(e) => setGroup(e.target.value as typeof group)}
          className="h-11 px-3 rounded-xl border-2 border-border bg-white text-sm"
        >
          <option value="all">Todos os grupos</option>
          <option value="awaiting_pickup">Aguardando ser coletado</option>
          <option value="awaiting">Aguardando (pagamento / criado)</option>
          <option value="in_transit">Em trânsito</option>
          <option value="delivered">Entregues</option>
          <option value="cancelled">Cancelados</option>
          <option value="other">Outros</option>
        </select>
        <Button variant="outline" className="h-11" onClick={() => { void fetchBoard(); }}>
          Filtrar
        </Button>
      </div>

      {loading ? (
        <div className="flex flex-col items-center justify-center py-16 text-muted-foreground">
          <Loader2 className="w-8 h-8 animate-spin mb-3 text-primary" />
          Carregando rastreios...
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border p-10 text-center text-muted-foreground">
          Nenhum envio EnvioEcom encontrado com esses filtros.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-border bg-white">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/40 text-left">
                <th className="px-3 py-2.5 font-semibold text-muted-foreground">Pedido</th>
                <th className="px-3 py-2.5 font-semibold text-muted-foreground">Cliente</th>
                <th className="px-3 py-2.5 font-semibold text-muted-foreground">Status frete</th>
                <th className="px-3 py-2.5 font-semibold text-muted-foreground">Código</th>
                <th className="px-3 py-2.5 font-semibold text-muted-foreground">Última atualização</th>
                <th className="px-3 py-2.5 font-semibold text-muted-foreground">Ações</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const timeline = item.events?.length
                  ? item.events
                  : (item.lastEvents || []);
                const last = timeline[0];
                const open = expandedId === item.orderId;
                const toggle = () =>
                  setExpandedId((prev) => (prev === item.orderId ? null : item.orderId));
                return (
                  <Fragment key={item.orderId}>
                    <tr
                      className={`border-b border-border/70 align-top hover:bg-muted/20 cursor-pointer ${open ? "bg-teal-50/40" : ""}`}
                      onClick={toggle}
                    >
                      <td className="px-3 py-3">
                        <div className="flex items-start gap-1.5">
                          {open ? (
                            <ChevronUp className="w-4 h-4 text-teal-700 mt-0.5 shrink-0" />
                          ) : (
                            <ChevronDown className="w-4 h-4 text-muted-foreground mt-0.5 shrink-0" />
                          )}
                          <div>
                            <p className="font-bold text-foreground">
                              #{item.orderNumber != null ? item.orderNumber : item.orderId.slice(0, 8)}
                            </p>
                            {item.deliveryMode && (
                              <p className="text-[11px] text-muted-foreground mt-0.5">{item.deliveryMode}</p>
                            )}
                            {item.shipmentId && (
                              <p className="text-[11px] font-mono text-muted-foreground">ID {item.shipmentId}</p>
                            )}
                            <p className="text-[10px] text-teal-700 mt-1 font-medium">
                              {open ? "Ocultar rastreio" : "Ver histórico do rastreio"}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-3">
                        <p className="font-medium text-foreground">{item.clientName || "—"}</p>
                        {item.clientPhone && (
                          <p className="text-[11px] text-muted-foreground">{item.clientPhone}</p>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        <span className={`inline-flex px-2 py-1 rounded-full text-[11px] font-semibold border ${freightStatusBadgeClass(item.status, item.group)}`}>
                          {item.status || groupLabel[item.group]}
                        </span>
                        {last?.location && (
                          <p className="text-[11px] text-muted-foreground mt-1 max-w-[220px]">{last.location}</p>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        <p className="font-mono text-xs break-all">{item.trackingCode || item.barcode || "—"}</p>
                      </td>
                      <td className="px-3 py-3 text-xs text-muted-foreground whitespace-nowrap">
                        {item.statusUpdatedAt
                          ? formatDateBR(item.statusUpdatedAt)
                          : last?.updated_at
                            ? formatDateBR(last.updated_at)
                            : "—"}
                      </td>
                      <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                        <div className="flex flex-wrap gap-1.5">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 text-xs"
                            disabled={syncingId === item.orderId || syncing}
                            onClick={() => { void syncOne(item); }}
                          >
                            {syncingId === item.orderId ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              "Sync"
                            )}
                          </Button>
                          {item.labelUrl && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-8 text-xs"
                              onClick={() => window.open(String(item.labelUrl), "_blank", "noopener,noreferrer")}
                            >
                              PDF
                            </Button>
                          )}
                          {onGoToOrder && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-8 text-xs"
                              onClick={() => onGoToOrder(item.orderId)}
                            >
                              Pedido
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {open && (
                      <tr className="border-b border-border/70 bg-slate-50/80">
                        <td colSpan={6} className="px-4 py-4">
                          <TrackingTimeline events={timeline} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function TrackingTimeline({ events }: { events: TrackingEvent[] }) {
  if (!events.length) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-white px-4 py-6 text-center text-sm text-muted-foreground">
        Sem histórico de rastreio ainda. Clique em Sync para puxar da EnvioEcom.
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-border bg-white p-4 max-w-2xl">
      <div className="mb-3">
        <p className="text-sm font-bold text-slate-900">Status do envio</p>
        <p className="text-xs text-muted-foreground">Movimentações do pacote · mais recente em cima</p>
      </div>
      <ol className="relative space-y-0">
        {events.map((ev, idx) => {
          const isFirst = idx === 0;
          const isDone =
            /entregue|dc-e emitida|dce emitida/i.test(String(ev.status || ""));
          const detail = [ev.location, ev.description].filter(Boolean).join(" · ");
          return (
            <li key={`${ev.status}-${ev.updated_at}-${idx}`} className="relative flex gap-3 pb-5 last:pb-0">
              {idx < events.length - 1 && (
                <span className="absolute left-[11px] top-6 bottom-0 w-px bg-slate-200" aria-hidden />
              )}
              <span
                className={`relative z-10 mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border ${
                  isDone
                    ? "bg-emerald-500 border-emerald-500 text-white"
                    : isFirst
                      ? "bg-sky-500 border-sky-500 text-white"
                      : "bg-white border-sky-300 text-sky-600"
                }`}
              >
                {isDone ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Package className="w-3 h-3" />}
              </span>
              <div className="min-w-0 flex-1 pt-0.5">
                <p className={`text-sm font-semibold ${isDone ? "text-emerald-700" : "text-sky-700"}`}>
                  {ev.status || "Atualização"}
                </p>
                {detail ? (
                  <p className="text-xs text-muted-foreground mt-0.5 whitespace-pre-wrap break-words">{detail}</p>
                ) : null}
                {ev.updated_at ? (
                  <p className="text-[11px] text-muted-foreground mt-1 flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    {formatDateBR(ev.updated_at)}
                  </p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
