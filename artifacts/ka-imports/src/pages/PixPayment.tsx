import { useEffect, useRef, useState, useCallback } from "react";
import { useRoute, useLocation } from "wouter";
import { AppLayout } from "@/components/layout/AppLayout";
import { Button } from "@/components/ui/button";
import { Copy, CheckCircle2, Clock, AlertCircle, MessageCircle, Loader2, QrCode, Paperclip } from "lucide-react";
import { BrandLoader } from "@/components/pharma/BrandLoader";
import { toast } from "sonner";
import { useGetPixStatus, useGeneratePix } from "@workspace/api-client-react";
import { pixPaymentView } from "@/lib/pix-payment-view";
import { orderDisplayRef, orderSellerWhatsApp, pixPaidMessage, proofFileProblem, proofMessageTail, proofSendMode, storedPaidOrder, type ProofSendMode } from "@/lib/pix-proof-share";
import { checkoutPathForSlug, fetchAndCacheSellerWhatsApp, getActiveSellerCode, makeWhatsAppLink, formatCurrency, whatsAppSendUrl } from "@/lib/utils";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
/** Espera depois de copiar o código antes de mostrar "Aguardando pagamento". */
const PIX_WAITING_AFTER_COPY_MS = 3000;

interface StoredPix {
  transactionId: string;
  expiresAt: string;
  pixCode: string;
  pixBase64: string;
  pixImage?: string;
  /** Pix pela chave da loja: valor exato (com o desconto de centavos que identifica o pedido). */
  pixAmount?: number;
  /** Motoboy com Pix só da entrega: o cliente paga isto quando o motoboy chegar. */
  amountDueOnDelivery?: number;
  orderId: string;
  /** Número do pedido que aparece no admin. */
  orderNumber?: number | null;
  orderRef?: string | null;
  /** WhatsApp do vendedor que o servidor deu para este pedido. */
  sellerWhatsapp?: string | null;
}

interface PixOrderData {
  client: { name: string; email: string; phone: string; document: string };
  products: Array<{ id: string; name: string; quantity: number; price: number }>;
  amount: number;
  shippingType: string;
  includeInsurance: boolean;
  orderId: string;
}

export default function PixPayment() {
  const [, params] = useRoute("/pix/:id");
  const transactionId = params?.id ?? "";
  const [, setLocation] = useLocation();

  const sellerCode = getActiveSellerCode();
  const checkoutHref = checkoutPathForSlug(sellerCode);

  const [timeLeft, setTimeLeft] = useState<number | null>(null);
  const [storedPix, setStoredPix] = useState<StoredPix | null>(null);
  const [isCopied, setIsCopied] = useState(false);
  const [isRegenerating, setIsRegenerating] = useState(false);
  // Depois de copiar o código, a tela passa para "Aguardando pagamento"
  // (o cliente foi pagar no app do banco). "Ver código Pix novamente" volta.
  const [waitingAfterCopy, setWaitingAfterCopy] = useState(false);
  const [showCodeAgain, setShowCodeAgain] = useState(false);
  const waitingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // "Já fiz o pagamento" (Pix pela chave da loja): anexar o comprovante e
  // avisar o vendedor no WhatsApp. O comprovante não vai para a loja.
  const [proofOpen, setProofOpen] = useState(false);
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [proofError, setProofError] = useState<string | null>(null);
  const [proofSent, setProofSent] = useState<ProofSendMode | null>(null);

  useEffect(() => () => {
    if (waitingTimer.current) clearTimeout(waitingTimer.current);
  }, []);

  const { mutate: generatePix } = useGeneratePix();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pixStatusOptions: any = {
    query: {
      enabled: Boolean(transactionId),
      queryKey: ["pixStatus", transactionId],
      refetchInterval: (q: { state: { data?: { status?: string } } }) => {
        const st = (q.state.data?.status || "").toUpperCase();
        if (st === "OK" || st === "PAID" || st === "APPROVED" || st === "CONFIRMED") return false;
        return 2000;
      },
    },
  };
  const { data: statusData } = useGetPixStatus(transactionId, pixStatusOptions);

  useEffect(() => {
    const s = (statusData?.status || "").toUpperCase();
    if (s === "OK" || s === "PAID" || s === "APPROVED" || s === "CONFIRMED") {
      setLocation("/success");
    }
  }, [statusData, setLocation]);

  // Pre-fetch seller WhatsApp if not already in session (e.g. page refresh)
  useEffect(() => {
    const sellerCode = getActiveSellerCode();
    if (sellerCode && !sessionStorage.getItem("sellerWhatsapp")) {
      fetchAndCacheSellerWhatsApp(sellerCode);
    }
  }, []);

  useEffect(() => {
    if (!transactionId) return;

    const stored = localStorage.getItem("currentPix");

    if (!stored) {
      setLocation(checkoutHref);
      return;
    }

    let parsed: StoredPix;
    try {
      parsed = JSON.parse(stored) as StoredPix;
    } catch {
      setLocation(checkoutHref);
      return;
    }

    if (parsed.transactionId !== transactionId) {
      setLocation(checkoutHref);
      return;
    }

    setStoredPix(parsed);

    const expires = new Date(parsed.expiresAt).getTime();
    const interval = setInterval(() => {
      const diff = Math.max(0, Math.floor((expires - Date.now()) / 1000));
      setTimeLeft(diff);
      if (diff === 0) clearInterval(interval);
    }, 1000);

    return () => clearInterval(interval);
  }, [checkoutHref, transactionId, setLocation]);

  const handleCopy = async () => {
    if (!storedPix?.pixCode) return;
    try {
      await navigator.clipboard.writeText(storedPix.pixCode);
      setIsCopied(true);
      toast.success("Código PIX copiado!");
      setTimeout(() => setIsCopied(false), 2000);
      if (waitingTimer.current) clearTimeout(waitingTimer.current);
      waitingTimer.current = setTimeout(() => {
        setShowCodeAgain(false);
        setWaitingAfterCopy(true);
      }, PIX_WAITING_AFTER_COPY_MS);
    } catch {
      toast.error("Falha ao copiar código");
    }
  };

  const handleRegenerate = useCallback(async () => {
    const raw = localStorage.getItem("pixOrderData");
    if (!raw) {
      // If no saved data, go back to checkout
      setLocation(checkoutHref);
      return;
    }

    let orderData: PixOrderData;
    try {
      orderData = JSON.parse(raw) as PixOrderData;
    } catch {
      setLocation(checkoutHref);
      return;
    }

    setIsRegenerating(true);
    generatePix(
      {
        data: {
          client:          orderData.client,
          products:        orderData.products,
          amount:          orderData.amount,
          shippingType:    orderData.shippingType,
          includeInsurance: orderData.includeInsurance,
          orderId:         orderData.orderId,
        },
      },
      {
        onSuccess: (response) => {
          localStorage.setItem(
            "currentPix",
            JSON.stringify({
              transactionId: response.transactionId,
              expiresAt:     response.expiresAt,
              pixCode:       response.pixCode,
              pixBase64:     response.pixBase64,
              pixImage:      response.pixImage,
              pixAmount:     typeof (response as unknown as { pixAmount?: unknown }).pixAmount === "number"
                ? (response as unknown as { pixAmount: number }).pixAmount
                : undefined,
              amountDueOnDelivery: storedPix?.orderId === orderData.orderId ? storedPix?.amountDueOnDelivery : undefined,
              orderId:       orderData.orderId,
              // Mesmo pedido: continua com o vendedor que o servidor deu.
              sellerWhatsapp: storedPix?.orderId === orderData.orderId ? storedPix?.sellerWhatsapp ?? null : null,
            })
          );
          setIsRegenerating(false);
          setLocation(`${BASE}/pix/${response.transactionId}`);
          setTimeout(() => window.location.reload(), 100);
        },
        onError: () => {
          setIsRegenerating(false);
          toast.error("Erro ao gerar novo PIX. Tente novamente.");
        },
      }
    );
  }, [checkoutHref, generatePix, setLocation, storedPix]);

  const formatTime = (seconds: number) => {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  };

  const paidMessage = (closing?: string) =>
    pixPaidMessage(
      storedPaidOrder(localStorage.getItem("successOrder"), storedPix?.orderId),
      orderDisplayRef(storedPix),
      formatCurrency,
      closing,
    );

  // Conversa do vendedor deste pedido; sem o número dele salvo, a regra de antes (vendedor do link ou loja).
  const sellerChatLink = (text: string) => {
    const orderSeller = orderSellerWhatsApp(storedPix?.sellerWhatsapp);
    return orderSeller ? whatsAppSendUrl(orderSeller, text) : makeWhatsAppLink(text);
  };

  const handleSupportClick = () => {
    window.open(sellerChatLink(paidMessage()), "_blank", "noopener,noreferrer");
  };

  const handleProofFile = (file: File | null) => {
    setProofSent(null);
    if (!file) {
      setProofFile(null);
      setProofError(null);
      return;
    }
    const problem = proofFileProblem(file);
    setProofError(problem);
    setProofFile(problem ? null : file);
  };

  // Abre a conversa do vendedor com a mensagem; o cliente anexa o comprovante lá.
  const openSellerChat = () => {
    window.open(sellerChatLink(paidMessage(proofMessageTail("chat"))), "_blank", "noopener,noreferrer");
    setProofSent("chat");
  };

  const handleNotifySeller = async () => {
    const file = proofFile;
    if (!file) {
      setProofError(proofFileProblem(null));
      return;
    }
    let canShareFiles = false;
    try {
      canShareFiles = typeof navigator !== "undefined"
        && typeof navigator.canShare === "function"
        && typeof navigator.share === "function"
        && navigator.canShare({ files: [file] });
    } catch {
      canShareFiles = false;
    }
    if (proofSendMode({ hasFile: true, canShareFiles }) === "chat") {
      openSellerChat();
      return;
    }
    try {
      await navigator.share({ files: [file], text: paidMessage(proofMessageTail("share")) });
      setProofError(null);
      setProofSent("share");
    } catch (err) {
      if ((err as { name?: string } | null)?.name === "AbortError") return; // o cliente fechou o menu
      setProofError("Não deu para compartilhar o arquivo daqui. Abra a conversa com seu vendedor abaixo e anexe o comprovante lá.");
    }
  };

  const isLoading = timeLeft === null;

  if (isLoading) {
    return (
      <AppLayout minimal>
        <div className="flex-1 flex items-center justify-center">
          <div className="flex flex-col items-center">
            <BrandLoader size="lg" className="mb-4" />
            <p className="text-muted-foreground font-medium">Carregando pagamento...</p>
          </div>
        </div>
      </AppLayout>
    );
  }

  // Pix pela chave da loja: o Pix já foi achado no extrato (valor exato). O
  // pagamento ainda é confirmado pela loja; a tela só avisa que chegou.
  const depositFound = Boolean((statusData as unknown as { depositFound?: boolean } | undefined)?.depositFound);
  const isExpired = timeLeft === 0 && !depositFound;
  // QR e copia e cola somem depois de copiar (ou com o Pix já recebido),
  // a não ser que o cliente peça pra ver de novo.
  const { hideCode, showWaitingPanel } = pixPaymentView({ waitingAfterCopy, showCodeAgain, depositFound });

  const getQRSource = () => {
    if (storedPix?.pixBase64 && storedPix.pixBase64.length > 10) {
      return storedPix.pixBase64.startsWith("data:image")
        ? storedPix.pixBase64
        : `data:image/png;base64,${storedPix.pixBase64}`;
    }
    if (storedPix?.pixImage && storedPix.pixImage.startsWith("http")) {
      return storedPix.pixImage;
    }
    return null;
  };

  const qrSource = getQRSource();
  // Pix pela chave da loja (tem o valor exato com centavos): o cliente avisa o vendedor com o comprovante.
  const isChavePix = typeof storedPix?.pixAmount === "number" && storedPix.pixAmount > 0;

  return (
    <AppLayout minimal>
      <div className="flex-1 max-w-3xl mx-auto w-full px-4 py-12">
        <div className="bg-card rounded-3xl shadow-xl border border-border/50 overflow-hidden">
          <div className="bg-primary p-8 text-center text-white">
            <h1 className="text-3xl font-display font-bold mb-2">Pagamento via PIX</h1>
            <p className="text-white/80">Escaneie o QR Code ou copie o código para pagar.</p>
          </div>

          <div className="p-8 md:p-12 flex flex-col items-center">
            {isExpired ? (
              <div className="text-center space-y-6 animate-in fade-in zoom-in duration-500">
                <div className="w-24 h-24 bg-destructive/10 rounded-full flex items-center justify-center mx-auto">
                  <AlertCircle className="w-12 h-12 text-destructive" />
                </div>
                <div>
                  <h2 className="text-2xl font-bold text-foreground">PIX Expirado</h2>
                  <p className="text-muted-foreground mt-2">O tempo limite de 15 minutos foi atingido.</p>
                </div>
                <div className="flex flex-col gap-3 w-full max-w-xs">
                  <Button
                    size="lg"
                    onClick={handleRegenerate}
                    disabled={isRegenerating}
                    className="gap-2"
                  >
                    {isRegenerating ? (
                      <><Loader2 className="w-5 h-5 animate-spin" />Gerando novo PIX...</>
                    ) : (
                      "Gerar Novo PIX"
                    )}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="w-full max-w-sm space-y-8 animate-in fade-in zoom-in duration-500">
                {/* Timer (some quando o Pix já foi recebido) */}
                {depositFound ? (
                  <div className="flex items-center justify-center gap-3 text-green-700 font-semibold text-lg bg-green-50 py-4 px-4 rounded-2xl border border-green-200 text-center">
                    <CheckCircle2 className="w-6 h-6 shrink-0" />
                    <span>Pix recebido, estamos confirmando seu pedido.</span>
                  </div>
                ) : (
                  <div className="flex items-center justify-center gap-3 text-secondary font-bold text-2xl bg-secondary/10 py-3 rounded-2xl border border-secondary/20">
                    <Clock className="w-6 h-6 animate-pulse" />
                    <span>{formatTime(timeLeft)}</span>
                  </div>
                )}

                {/* Valor exato (Pix pela chave da loja) */}
                {typeof storedPix?.pixAmount === "number" && storedPix.pixAmount > 0 ? (
                  <div className="text-center space-y-1">
                    <p className="text-sm text-muted-foreground">Valor a pagar</p>
                    <p className="text-3xl font-bold text-foreground">{formatCurrency(storedPix.pixAmount)}</p>
                    <p className="text-xs text-muted-foreground">
                      Pague exatamente este valor, com os centavos. Eles identificam o seu pedido.
                    </p>
                  </div>
                ) : null}

                {/* Motoboy com Pix só da entrega */}
                {typeof storedPix?.amountDueOnDelivery === "number" && storedPix.amountDueOnDelivery > 0 ? (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 text-center">
                    Este Pix é só da entrega do motoboy. Quando ele chegar, você paga o restante:{" "}
                    <span className="font-bold">{formatCurrency(storedPix.amountDueOnDelivery)}</span>.
                  </div>
                ) : null}

                {/* Aguardando pagamento (depois de copiar o código) */}
                {showWaitingPanel ? (
                  <div className="flex flex-col items-center text-center gap-4 py-4" role="status" aria-live="polite">
                    <div className="relative w-24 h-24 flex items-center justify-center">
                      <span className="absolute inset-0 rounded-full border-4 border-green-100 border-t-green-600 animate-spin" />
                      <QrCode className="w-10 h-10 text-green-600 animate-pulse" />
                    </div>
                    <div className="space-y-1">
                      <p className="text-xl font-bold text-foreground">Aguardando pagamento</p>
                      <p className="text-sm text-muted-foreground">
                        Pague no app do seu banco com o código copiado. Assim que o Pix for confirmado, esta tela muda sozinha.
                      </p>
                    </div>
                  </div>
                ) : null}

                {hideCode ? (
                  <button
                    type="button"
                    onClick={() => setShowCodeAgain(true)}
                    className="w-full text-sm font-medium text-primary underline underline-offset-4"
                  >
                    Ver código Pix novamente
                  </button>
                ) : null}

                {!hideCode ? (
                <>
                {/* QR Code */}
                <div className="bg-white p-4 rounded-3xl shadow-md border-2 border-border mx-auto w-64 h-64 flex items-center justify-center overflow-hidden">
                  {qrSource ? (
                    <img src={qrSource} alt="QR Code PIX" className="w-full h-full object-contain" />
                  ) : (
                    <div className="text-center text-muted-foreground flex flex-col items-center gap-2">
                      <svg viewBox="0 0 21 21" className="w-40 h-40 opacity-30" fill="currentColor">
                        <path d="M0 0h9v9H0zm2 2v5h5V2zm1 1h3v3H3zM12 0h9v9h-9zm2 2v5h5V2zm1 1h3v3h-3zM0 12h9v9H0zm2 2v5h5v-5zm1 1h3v3H3zM12 11h2v2h-2zm2 2h2v2h-2zm-2 2h2v2h-2zm2 2h2v2h-2zm2-4h2v2h-2zm0 4h2v2h-2zm2-2h2v2h-2z"/>
                      </svg>
                      <p className="text-xs font-medium">QR Code</p>
                    </div>
                  )}
                </div>

                {/* Copy code */}
                {storedPix?.pixCode ? (
                  <div className="space-y-3 w-full">
                    <label className="text-sm font-semibold text-foreground text-center block">Código Copia e Cola</label>
                    <div className="relative">
                      <input
                        type="text"
                        value={storedPix.pixCode}
                        readOnly
                        className="w-full h-14 pl-4 pr-14 rounded-xl border-2 border-border bg-muted/50 text-muted-foreground text-sm font-mono truncate outline-none"
                      />
                      <Button
                        size="icon"
                        variant="ghost"
                        className="absolute right-2 top-2 h-10 w-10 bg-white shadow-sm border border-border text-primary hover:text-primary hover:bg-primary/5"
                        onClick={handleCopy}
                      >
                        {isCopied ? <CheckCircle2 className="w-5 h-5 text-green-500" /> : <Copy className="w-5 h-5" />}
                      </Button>
                    </div>
                    <Button className="w-full gap-2" variant={isCopied ? "default" : "outline"} onClick={handleCopy}>
                      {isCopied ? <><CheckCircle2 className="w-4 h-4" />Copiado!</> : <><Copy className="w-4 h-4" />Copiar Código PIX</>}
                    </Button>
                  </div>
                ) : !qrSource ? (
                  <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-center space-y-2">
                    <p className="text-sm font-semibold text-amber-800">Código PIX indisponível</p>
                    <p className="text-xs text-amber-700">Use o botão abaixo para falar com o suporte e concluir o pagamento.</p>
                  </div>
                ) : null}
                </>
                ) : null}

                {!showWaitingPanel ? (
                  <p className="text-center text-sm text-muted-foreground">
                    {depositFound
                      ? "Recebemos o seu Pix. Assim que a loja confirmar, esta tela muda sozinha."
                      : "Aguardando confirmação do pagamento. Esta tela será atualizada automaticamente."}
                  </p>
                ) : null}

                {isChavePix ? (
                  proofOpen ? (
                    <div className="w-full rounded-2xl border border-border bg-muted/30 p-5 space-y-4">
                      <div className="space-y-1 text-center">
                        <p className="text-lg font-bold text-foreground">Envie o comprovante ao seu vendedor</p>
                        <p className="text-xs text-muted-foreground">
                          Ele confere o comprovante e marca o seu pedido como pago no site.
                        </p>
                      </div>

                      <div className="space-y-2">
                        <p className="text-sm font-semibold text-foreground">1. Anexe o comprovante do Pix</p>
                        <label className="flex items-center justify-center gap-2 w-full h-12 rounded-xl border-2 border-dashed border-border bg-white text-sm font-medium text-foreground cursor-pointer hover:border-primary">
                          <Paperclip className="w-4 h-4" />
                          <span className="truncate max-w-[14rem]">{proofFile ? proofFile.name : "Escolher foto ou PDF"}</span>
                          <input
                            type="file"
                            accept="image/*,application/pdf"
                            className="sr-only"
                            onChange={(e) => handleProofFile(e.target.files?.[0] ?? null)}
                          />
                        </label>
                      </div>

                      <div className="space-y-2">
                        <p className="text-sm font-semibold text-foreground">2. Avise o seu vendedor</p>
                        <Button className="w-full gap-2 bg-green-600 hover:bg-green-700 text-white" onClick={() => { void handleNotifySeller(); }}>
                          <MessageCircle className="w-4 h-4" />
                          Avisar meu vendedor no WhatsApp
                        </Button>
                      </div>

                      {proofError ? (
                        <p className="text-sm text-destructive text-center" role="alert">{proofError}</p>
                      ) : null}

                      {proofSent === "share" ? (
                        <p className="text-sm text-green-700 text-center" role="status">
                          Pronto! Escolha a conversa do seu vendedor para enviar. Quando ele marcar o pedido como pago, esta tela muda sozinha.
                        </p>
                      ) : null}
                      {proofSent === "chat" ? (
                        <p className="text-sm text-green-700 text-center" role="status">
                          Na conversa com o seu vendedor, toque no clipe e envie o comprovante. Quando ele marcar o pedido como pago, esta tela muda sozinha.
                        </p>
                      ) : null}

                      <button
                        type="button"
                        onClick={openSellerChat}
                        className="w-full text-sm font-medium text-primary underline underline-offset-4"
                      >
                        Abrir a conversa com meu vendedor
                      </button>
                    </div>
                  ) : (
                    <Button size="lg" className="w-full gap-2" onClick={() => setProofOpen(true)}>
                      <CheckCircle2 className="w-5 h-5" />
                      Já fiz o pagamento
                    </Button>
                  )
                ) : (
                  <button
                    type="button"
                    onClick={handleSupportClick}
                    className="flex items-center justify-center gap-2 text-sm text-green-700 font-medium hover:text-green-800 transition-colors"
                  >
                    <MessageCircle className="w-4 h-4" />
                    Já paguei e não atualizou? Fale conosco
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </AppLayout>
  );
}
