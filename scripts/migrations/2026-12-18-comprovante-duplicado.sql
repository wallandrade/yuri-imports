-- Comprovante duplicado entre pedidos de vendedoras diferentes.
-- Aplicar DEPOIS da revisão, com backup. Não rodar daqui no deploy automático.
-- Não dá UPDATE/DELETE em orders. Não muda status, PIX já pago, estoque nem carteira.
-- Idempotente: só cria a tabela se ela ainda não existe.

-- Como aplicar:
-- 1. Backup do banco.
-- 2. Conferir que este arquivo não contém UPDATE/DELETE em orders.
-- 3. Rodar no MySQL, uma vez.
-- 4. SHOW TABLES LIKE 'order_payment_proof_hashes';
-- Sem a tabela, confirmar COM imagem responde que a migration falta e não marca pago.
-- Marcar pago sem imagem, PIX sem conflito e pré-confirmação sem arquivo seguem.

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
