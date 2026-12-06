import { dispatchWhatsappNotice } from "./whatsapp-dispatch";
import { whatsappInstanceForSeller } from "./whatsapp-outbound-policy";

type DispatchDeps = NonNullable<Parameters<typeof dispatchWhatsappNotice>[1]>;

export function correctionWhatsappError(error: string | undefined): string {
  const text = String(error || "").trim();
  if (text === "not_configured" || text === "zapi_not_configured") return "WhatsApp não configurado.";
  if (text === "timeout" || text === "request_failed") return "A Z-API não respondeu.";
  if (text === "missing_phone") return "Pedido sem telefone para o WhatsApp.";
  return text.slice(0, 255) || "Falha no WhatsApp.";
}

/** Correção de CPF/CEP/endereço sai na hora pela Z-API. A chave n8n deste aviso não entra. */
export async function deliverCorrectionWhatsapp(input: {
  sellerCode?: string | null;
  phone: string;
  message: string;
}, deps?: DispatchDeps): Promise<{ ok: true } | { ok: false; error: string }> {
  const delivered = await dispatchWhatsappNotice({
    origin: "corrigir_dados",
    instance: whatsappInstanceForSeller(input.sellerCode),
    phone: input.phone,
    kind: "text",
    message: input.message,
    immediate: true,
  }, {
    ...deps,
    readSetting: async () => "direto",
  });
  if (delivered.ok && !delivered.queued) return { ok: true };
  if (delivered.queued) return { ok: false, error: "Na fila da Z-API. O cliente ainda não recebeu." };
  return { ok: false, error: correctionWhatsappError(delivered.error) };
}
