-- Comprovantes do grupo: pedidos da Ka × Yuri na mesma conferência.
-- A API aplica este mesmo SQL sozinha ao subir (runtime-schema.ts →
-- lib/whatsapp-statement-schema.ts). Rodar à mão só se precisar; com backup.
-- Só CREATE TABLE IF NOT EXISTS. Não dá UPDATE/DELETE em orders. Não muda
-- status, PIX, estoque nem carteira, nem toca no banco da Ka.
--
-- Retrato do pedido da Ka (id, número, status, total, nome do cliente,
-- data) lido na API da Ka quando chega comprovante dele no grupo. order_ref
-- = "ka:<id do pedido na Ka>", o mesmo valor gravado em order_id nas
-- tabelas order_payment_proof_hashes, order_payment_holds,
-- whatsapp_proof_statement_checks e whatsapp_statement_line_claims.
CREATE TABLE IF NOT EXISTS whatsapp_proof_external_orders (
  order_ref VARCHAR(255) NOT NULL,
  store VARCHAR(16) NOT NULL,
  external_order_id VARCHAR(255) NOT NULL,
  order_number BIGINT NULL,
  status VARCHAR(50) NULL,
  total DECIMAL(10,2) NULL,
  client_name VARCHAR(255) NULL,
  order_created_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (order_ref),
  KEY idx_external_proof_order_number (store, order_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
