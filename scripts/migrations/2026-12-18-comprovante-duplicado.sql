-- Comprovante duplicado entre pedidos de vendedoras diferentes.
-- Aplicar DEPOIS da revisão, com backup. Não rodar daqui no deploy automático.
-- Não dá UPDATE/DELETE em orders. Não muda status, PIX já pago, estoque nem carteira.
-- Idempotente: só cria a tabela se ela ainda não existe.

-- Como aplicar:
-- 1. Backup do banco.
-- 2. Conferir que este arquivo não contém UPDATE/DELETE em orders.
-- 3. Rodar no MySQL, uma vez.
-- 4. SHOW TABLES LIKE 'order_payment_proof_hashes';
-- Sem as tabelas, a confirmação segue como hoje. A checagem de imagem repetida
-- fica de fora e o PIX segurado não aparece na lista até esta migration rodar.
-- Marcar pago, PIX sem conflito e pré-confirmação continuam.

CREATE TABLE IF NOT EXISTS order_payment_proof_hashes (
  id VARCHAR(64) NOT NULL,
  order_id VARCHAR(255) NOT NULL,
  sha256 CHAR(64) NOT NULL,
  source VARCHAR(32) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_proof_order_hash (order_id, sha256),
  KEY idx_proof_sha (sha256)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- PIX recebido que ficou segurado. Não altera orders.
-- open_order_id só existe enquanto status = 'held', então um pedido tem no máximo uma pendência.
CREATE TABLE IF NOT EXISTS order_payment_holds (
  id VARCHAR(64) NOT NULL,
  order_id VARCHAR(255) NOT NULL,
  status VARCHAR(32) NOT NULL,
  source VARCHAR(32) NOT NULL,
  amount DECIMAL(10, 2) NULL,
  transaction_id VARCHAR(255) NULL,
  other_order_id VARCHAR(255) NULL,
  other_order_number VARCHAR(64) NULL,
  other_seller_name VARCHAR(255) NULL,
  message TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  released_at TIMESTAMP NULL,
  released_by VARCHAR(255) NULL,
  open_order_id VARCHAR(255)
    GENERATED ALWAYS AS (IF(status = 'held', order_id, NULL)) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_payment_hold_open (open_order_id),
  KEY idx_payment_hold_order (order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
