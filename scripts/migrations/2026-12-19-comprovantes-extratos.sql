-- Extratos bancários do grupo interno de comprovantes (v2 do fluxo da Z-API).
-- Aplicar DEPOIS da revisão, com backup. Não rodar daqui no deploy automático.
-- Não dá UPDATE/DELETE em orders. Não muda status, PIX já pago, estoque nem carteira.
-- Idempotente: só cria as tabelas se elas ainda não existirem.
-- Depende da migration 2026-12-18-comprovante-duplicado.sql (order_payment_holds).
--
-- Como aplicar:
-- 1. Backup do banco.
-- 2. Conferir que este arquivo não contém UPDATE/DELETE em orders.
-- 3. Rodar no MySQL, uma vez.
-- 4. SHOW TABLES LIKE 'whatsapp_bank_statement%';
-- Sem as tabelas, o restante segue como hoje: o comprovante do grupo é
-- registrado e segurado igual à v1, só a conferência com extrato fica de fora.
-- Extratos NUNCA são apagados por este fluxo: a base é acumulativa entre
-- bancos e é ela que prova que o Pix do comprovante realmente caiu.

-- Um arquivo de extrato recebido no grupo (só do número do Wallace).
-- O mesmo arquivo reenviado cai no UNIQUE de file_sha256 e é ignorado.
CREATE TABLE IF NOT EXISTS whatsapp_bank_statements (
  id VARCHAR(64) NOT NULL,
  source VARCHAR(32) NOT NULL,
  sender_phone VARCHAR(32) NULL,
  sender_name VARCHAR(255) NULL,
  file_name VARCHAR(255) NULL,
  mime_type VARCHAR(128) NULL,
  file_sha256 CHAR(64) NOT NULL,
  storage_ref VARCHAR(512) NULL,
  bank VARCHAR(64) NULL,
  parsed TINYINT(1) NOT NULL DEFAULT 0,
  line_count INT NOT NULL DEFAULT 0,
  period_start DATE NULL,
  period_end DATE NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_stmt_file_sha (file_sha256)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Linhas de crédito (Pix recebido) extraídas dos extratos CSV.
-- dedupe_key é única: ID da transação quando houver; senão valor+data+pagador.
-- O mesmo Pix em extratos sobrepostos (ou de bancos repetidos) entra uma vez só.
CREATE TABLE IF NOT EXISTS whatsapp_bank_statement_lines (
  id VARCHAR(64) NOT NULL,
  statement_id VARCHAR(64) NOT NULL,
  dedupe_key VARCHAR(255) NOT NULL,
  posted_at DATETIME NULL,
  posted_date DATE NOT NULL,
  amount DECIMAL(12, 2) NOT NULL,
  amount_cents BIGINT NOT NULL,
  payer_name VARCHAR(255) NULL,
  description VARCHAR(512) NULL,
  transaction_id VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_stmt_line_dedupe (dedupe_key),
  KEY idx_stmt_line_amount (amount_cents),
  KEY idx_stmt_line_tx (transaction_id),
  KEY idx_stmt_line_statement (statement_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Estado da conferência com extrato de cada comprovante do grupo.
-- status: 'awaiting_statement' (ainda sem Pix correspondente na base) ou
-- 'matched' (Pix localizado; pronto pra aprovação do Wallace).
-- Isto NUNCA marca pedido como pago: só registra que o extrato casou.
CREATE TABLE IF NOT EXISTS whatsapp_proof_statement_checks (
  id VARCHAR(64) NOT NULL,
  order_id VARCHAR(255) NOT NULL,
  order_number INT NULL,
  proof_sha256 CHAR(64) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'awaiting_statement',
  statement_id VARCHAR(64) NULL,
  statement_line_id VARCHAR(64) NULL,
  bank VARCHAR(64) NULL,
  detail VARCHAR(512) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_proof_stmt_check (order_id, proof_sha256),
  KEY idx_proof_stmt_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
