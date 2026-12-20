-- Comprovantes × extrato: cada linha do extrato casa com UM pedido só.
-- A API aplica este mesmo SQL sozinha ao subir (runtime-schema.ts →
-- lib/whatsapp-statement-schema.ts). Rodar à mão só se precisar; com backup.
-- Não dá UPDATE/DELETE em orders. Não muda status, PIX já pago, estoque nem carteira.
-- Idempotente: só cria a tabela se ela ainda não existir; o preenchimento usa INSERT IGNORE.
-- Depende da migration 2026-12-19-comprovantes-extratos.sql.
--
-- Como aplicar:
-- 1. Backup do banco.
-- 2. Conferir que este arquivo não contém UPDATE/DELETE em orders.
-- 3. Rodar no MySQL, uma vez.
-- 4. SHOW TABLES LIKE 'whatsapp_statement_line_claims';
-- Sem esta tabela, o código novo não casa comprovante com extrato (nenhum
-- "confirmado no extrato ✅" sai): o comprovante segue registrado e
-- segurado aguardando o Wallace, como na v1.

-- whatsapp_proof_statement_checks.status ganha um valor novo, sem mudar a
-- tabela: 'needs_review' (Pix de mesmo valor, mas conferência manual).

-- Reserva de uma linha de extrato por um comprovante. A PRIMARY KEY em
-- statement_line_id é a trava: dois comprovantes nunca levam a mesma linha,
-- mesmo chegando ao mesmo tempo. check_id único: um comprovante reserva uma
-- linha só.
CREATE TABLE IF NOT EXISTS whatsapp_statement_line_claims (
  statement_line_id VARCHAR(64) NOT NULL,
  check_id VARCHAR(64) NOT NULL,
  order_id VARCHAR(255) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (statement_line_id),
  UNIQUE KEY uniq_line_claim_check (check_id),
  KEY idx_line_claim_order (order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Casamentos feitos antes desta correção: a linha fica reservada pro
-- primeiro comprovante que casou com ela (os seguintes não ganham reserva;
-- se houver, conferir à mão com a consulta abaixo).
INSERT IGNORE INTO whatsapp_statement_line_claims (statement_line_id, check_id, order_id)
SELECT statement_line_id, id, order_id
FROM whatsapp_proof_statement_checks
WHERE status = 'matched' AND statement_line_id IS NOT NULL
ORDER BY updated_at ASC, created_at ASC;

-- Conferência (só leitura): linhas que casaram com mais de um pedido antes
-- desta correção.
-- SELECT statement_line_id, COUNT(*) AS pedidos, GROUP_CONCAT(order_number) AS numeros
-- FROM whatsapp_proof_statement_checks
-- WHERE status = 'matched' AND statement_line_id IS NOT NULL
-- GROUP BY statement_line_id HAVING COUNT(*) > 1;
