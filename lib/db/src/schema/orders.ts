import { mysqlTable, varchar, text, mediumtext, decimal, boolean, timestamp, json, int, bigint } from "drizzle-orm/mysql-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const ordersTable = mysqlTable("orders", {
  id: varchar("id", { length: 255 }).primaryKey(),
  orderNumber: bigint("order_number", { mode: "number", unsigned: true }).autoincrement().notNull().unique(),
  /** Pedido pai quando este é um reenvio (filho) criado pelo suporte */
  parentOrderId: varchar("parent_order_id", { length: 255 }),
  userId: varchar("user_id", { length: 255 }),
  guestAccessToken: varchar("guest_access_token", { length: 255 }).unique(),
  affiliateUserId: varchar("affiliate_user_id", { length: 255 }),
  affiliateCode: varchar("affiliate_code", { length: 32 }),
  clientName: varchar("client_name", { length: 255 }).notNull(),
  clientEmail: varchar("client_email", { length: 255 }).notNull(),
  clientPhone: varchar("client_phone", { length: 255 }).notNull(),
  clientDocument: varchar("client_document", { length: 255 }).notNull(),
  purchaseIp: varchar("purchase_ip", { length: 64 }),
  ipCity: varchar("ip_city", { length: 100 }),
  ipRegion: varchar("ip_region", { length: 100 }),
  ipIsp: varchar("ip_isp", { length: 255 }),
  ipIsProxy: boolean("ip_is_proxy"),
  addressCep: varchar("address_cep", { length: 255 }),
  addressStreet: varchar("address_street", { length: 255 }),
  addressNumber: varchar("address_number", { length: 255 }),
  addressComplement: varchar("address_complement", { length: 255 }),
  addressNeighborhood: varchar("address_neighborhood", { length: 255 }),
  addressCity: varchar("address_city", { length: 255 }),
  addressState: varchar("address_state", { length: 2 }),
  products: json("products").notNull(),
  shippingType: varchar("shipping_type", { length: 50 }).notNull(),
  includeInsurance: boolean("include_insurance").notNull().default(false),
  insurancePlan: varchar("insurance_plan", { length: 16 }),
  subtotal: decimal("subtotal", { precision: 10, scale: 2 }).notNull(),
  shippingCost: decimal("shipping_cost", { precision: 10, scale: 2 }).notNull(),
  insuranceAmount: decimal("insurance_amount", { precision: 10, scale: 2 }).notNull(),
  insuranceKeepAmount: decimal("insurance_keep_amount", { precision: 10, scale: 2 }),
  insuranceCashbackAmount: decimal("insurance_cashback_amount", { precision: 10, scale: 2 }),
  insuranceClaimStatus: varchar("insurance_claim_status", { length: 32 }),
  insuranceReshipCount: int("insurance_reship_count"),
  insuranceCashbackGranted: boolean("insurance_cashback_granted").notNull().default(false),
  insurancePixRefundDone: boolean("insurance_pix_refund_done").notNull().default(false),
  storeCreditUsed: decimal("store_credit_used", { precision: 10, scale: 2 }),
  /** Motoboy com Pix só da entrega: saldo que o cliente paga quando o motoboy chega. Vazio = pedido comum. */
  amountDueOnDelivery: decimal("amount_due_on_delivery", { precision: 10, scale: 2 }),
  /** Soma ja creditada na carteira por reducao na edicao do pedido (paidAmount continua o PIX recebido). */
  storeCreditFromEdit: decimal("store_credit_from_edit", { precision: 10, scale: 2 }),
  /** Soma de reducao que o admin escolheu nao enviar a carteira. Entra no prepaid efetivo para nao creditar depois. */
  storeCreditWithheldFromEdit: decimal("store_credit_withheld_from_edit", { precision: 10, scale: 2 }),
  /** Sobra calculada na edição, ainda não enviada à carteira nem marcada como devolvida por fora. */
  surplusPendingReturn: decimal("surplus_pending_return", { precision: 10, scale: 2 }).notNull().default("0.00"),
  /** Cliente da sobra, congelado quando ela nasce. E-mail/CPF editados depois não mudam o destino. */
  surplusCreditUserId: varchar("surplus_credit_user_id", { length: 255 }),
  surplusCreditEmail: varchar("surplus_credit_email", { length: 255 }),
  surplusCreditDocument: varchar("surplus_credit_document", { length: 255 }),
  /** A rota Shopee já guardou a sobra como pendente. Não é crédito na carteira. */
  shopeeSurplusQueuedAt: timestamp("shopee_surplus_queued_at"),
  /** Valor devolvido pela rota Shopee no momento em que foi registrado. Não segue o total editado. */
  shopeeReturnedAmount: decimal("shopee_returned_amount", { precision: 10, scale: 2 }),
  /** 1 só quando uma edição subiu o preço de um pedido que já tinha cobertura. Pedido aguardando o primeiro pagamento fica 0. */
  editDifferenceOpen: boolean("edit_difference_open").notNull().default(false),
  total: decimal("total", { precision: 10, scale: 2 }).notNull(),
  status: varchar("status", { length: 50 }).notNull().default("pending"),
  paymentMethod: varchar("payment_method", { length: 50 }).default("pix"),
  cardInstallments: int("card_installments"),
  proofUrl: mediumtext("proof_url"),
  proofUrls: mediumtext("proof_urls"),
  transactionId: varchar("transaction_id", { length: 255 }),
  /** 1 = esta linha nasceu com whsec na URL. Null = cobrança antiga. */
  pixSecretBound: int("pix_secret_bound"),
  sellerCode: varchar("seller_code", { length: 255 }),
  whatsappGroup: varchar("whatsapp_group", { length: 64 }),
  sellerCommissionRateSnapshot: decimal("seller_commission_rate_snapshot", { precision: 5, scale: 2 }),
  sellerCommissionBatchId: varchar("seller_commission_batch_id", { length: 255 }),
  sellerCommissionPaidAt: timestamp("seller_commission_paid_at"),
  couponCode: varchar("coupon_code", { length: 255 }),
  discountAmount: decimal("discount_amount", { precision: 10, scale: 2 }),
  affiliateCreditUsed: decimal("affiliate_credit_used", { precision: 10, scale: 2 }),
  observation: text("observation"),
  /** Se true, o texto de observation aparece na conta do cliente. Default interno. */
  observationVisibleToCustomer: boolean("observation_visible_to_customer").notNull().default(false),
  cardInstallmentsActual: int("card_installments_actual"),
  cardInstallmentValue: decimal("card_installment_value", { precision: 10, scale: 2 }),
  cardTotalActual: decimal("card_total_actual", { precision: 10, scale: 2 }),
  paidAmount: decimal("paid_amount", { precision: 10, scale: 2 }),
  pixCode: mediumtext("pix_code"),
  pixBase64: mediumtext("pix_base64"),
  /** Pix pela chave da loja: centavos (1–99) somados ao total para o valor identificar o pedido no extrato. null = sem centavos. */
  pixUniqueCents: int("pix_unique_cents"),
  enviado: boolean("enviado").notNull().default(false),
  /** null = envio normal do card. "shopee" = coluna Envio Shopee. Não muda status nem estoque. */
  shippingVia: varchar("shipping_via", { length: 16 }),
  /** Data (YYYY-MM-DD) que o admin informa ao cliente como previsão de envio. Não marca enviado nem baixa estoque. */
  shippingForecastDate: varchar("shipping_forecast_date", { length: 10 }),
  /** Momento em que `enviado` passou a true (manual ou EE). Usado p/ “Entregue” após 25 dias no envio manual. */
  enviadoAt: timestamp("enviado_at"),
  /** Admin estacionou o pedido na sub-aba Pedidos aguardando estoque (manual). */
  aguardandoEstoque: boolean("aguardando_estoque").notNull().default(false),
  inventoryPool: varchar("inventory_pool", { length: 16 }),
  inventoryReserved: boolean("inventory_reserved").notNull().default(false),
  /** Saiu da fila Baixa de etiqueta sem descontar saldo. O card ainda pode dar baixa. */
  labelDebitWaived: boolean("label_debit_waived").notNull().default(false),
  /** Saldo da promoção já foi descontado neste pedido. Evita descontar de novo no webhook. */
  promoStockConsumed: boolean("promo_stock_consumed").notNull().default(false),
  /** Cliente corrigiu CPF/CEP/endereço pelo link da etiqueta. */
  clientDataCorrectedAt: timestamp("client_data_corrected_at"),
  /** WhatsApp do pedido pago já foi entregue ao n8n. Um retry de PIX não manda de novo. */
  paidWhatsappSentAt: timestamp("paid_whatsapp_sent_at"),
  /** Texto da filmagem já entrou na fila. Uma vez por pedido. Null em pedido pago antes deste aviso. */
  filmagemWhatsappSentAt: timestamp("filmagem_whatsapp_sent_at"),
  /** Prazo do texto 1, gravado só quando o pedido vira pago. Null = não enviar. */
  filmagemWhatsappDueAt: timestamp("filmagem_whatsapp_due_at"),
  /** Lembrete da filmagem quando a EnvioEcom marca saiu para entrega. Uma vez por pedido. */
  filmagemDeliveryWhatsappSentAt: timestamp("filmagem_delivery_whatsapp_sent_at"),
  /** Códigos de rastreio que já saíram no WhatsApp. JSON. EC não entra. */
  trackingWhatsappCodes: text("tracking_whatsapp_codes"),
  /** Pacotes que já receberam o WhatsApp de postado. JSON. */
  postedWhatsappKeys: text("posted_whatsapp_keys"),
  /** Pacotes que já receberam o WhatsApp de entregue. JSON. */
  deliveredWhatsappKeys: text("delivered_whatsapp_keys"),
  /** Pacotes que já receberam o WhatsApp de saiu para entrega. JSON. */
  outForDeliveryWhatsappKeys: text("out_for_delivery_whatsapp_keys"),
  /** Cliente avisado para comprar o produto da Shopee. Sem estoque. */
  shopeeRouteRequestedAt: timestamp("shopee_route_requested_at"),
  shopeeOrderId: varchar("shopee_order_id", { length: 32 }),
  shopeeRouteReviewReason: varchar("shopee_route_review_reason", { length: 32 }),
  shopeeWalletCreditedAt: timestamp("shopee_wallet_credited_at"),
  trackingCode: varchar("tracking_code", { length: 255 }),
  trackingLabelUrl: mediumtext("tracking_label_url"),
  trackingLabelText: mediumtext("tracking_label_text"),
  trackingDetectedName: varchar("tracking_detected_name", { length: 255 }),
  trackingDetectedAddress: text("tracking_detected_address"),
  // EnvioEcom integration
  envioecomShipmentId: varchar("envioecom_shipment_id", { length: 64 }),
  envioecomBarcode: varchar("envioecom_barcode", { length: 64 }),
  envioecomTrackingKey: varchar("envioecom_tracking_key", { length: 128 }),
  envioecomDeliveryMode: varchar("envioecom_delivery_mode", { length: 128 }),
  envioecomStatus: varchar("envioecom_status", { length: 255 }),
  envioecomStatusUpdatedAt: timestamp("envioecom_status_updated_at"),
  envioecomStatusHistory: json("envioecom_status_history"),
  envioecomLabelUrl: mediumtext("envioecom_label_url"),
  envioecomFreightCost: decimal("envioecom_freight_cost", { precision: 10, scale: 2 }),
  envioecomExternalOrderNumber: varchar("envioecom_external_order_number", { length: 64 }),
  /** Qual conta EnvioEcom criou/sincronizou este envio (`env` = Railway). */
  envioecomAccountId: varchar("envioecom_account_id", { length: 64 }),
  /** Etiqueta SuperFrete. Não mistura com os campos EnvioEcom. */
  superfreteOrderId: varchar("superfrete_order_id", { length: 64 }),
  superfreteStatus: varchar("superfrete_status", { length: 32 }),
  superfreteTracking: varchar("superfrete_tracking", { length: 64 }),
  superfreteLabelUrl: mediumtext("superfrete_label_url"),
  superfreteFreightCost: decimal("superfrete_freight_cost", { precision: 10, scale: 2 }),
  superfreteServiceId: int("superfrete_service_id"),
  superfreteAccountId: varchar("superfrete_account_id", { length: 64 }),
  /** Conciliação com extrato OFX: ok | confirmed_100 | not_found | null */
  bankDepositMatchStatus: varchar("bank_deposit_match_status", { length: 32 }),
  bankDepositFitid: varchar("bank_deposit_fitid", { length: 64 }),
  bankDepositAmount: decimal("bank_deposit_amount", { precision: 10, scale: 2 }),
  bankDepositPayerName: varchar("bank_deposit_payer_name", { length: 255 }),
  bankDepositPostedAt: varchar("bank_deposit_posted_at", { length: 10 }),
  bankDepositMatchedAt: timestamp("bank_deposit_matched_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertOrderSchema = createInsertSchema(ordersTable).omit({ createdAt: true, updatedAt: true, orderNumber: true });
export type InsertOrder = z.infer<typeof insertOrderSchema>;
export type Order = typeof ordersTable.$inferSelect;
