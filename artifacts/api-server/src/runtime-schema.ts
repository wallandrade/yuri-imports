import { pool } from "@workspace/db";
import { ensureExternalProofOrdersTable, ensureStatementLineClaimsTable } from "./lib/whatsapp-statement-schema";

function getDatabaseName(): string {
  const databaseUrl = process.env.DATABASE_URL || "";
  const parsed = new URL(databaseUrl);
  return parsed.pathname.replace(/^\//, "");
}

async function tableExists(tableName: string, databaseName: string): Promise<boolean> {
  const [rows] = await pool.query(
    `
      SELECT 1
      FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
      LIMIT 1
    `,
    [databaseName, tableName],
  );

  return Array.isArray(rows) && rows.length > 0;
}

function mysqlErrno(err: unknown): number {
  const record = err as { errno?: unknown; code?: unknown; cause?: { errno?: unknown; code?: unknown } };
  const errno = Number(record?.errno ?? record?.cause?.errno);
  if (errno === 1060) return 1060;
  const code = String(record?.code || record?.cause?.code || "");
  return code === "ER_DUP_FIELDNAME" ? 1060 : errno;
}

async function addColumnIgnoreDuplicate(sqlText: string): Promise<void> {
  try {
    await pool.query(sqlText);
  } catch (err) {
    if (mysqlErrno(err) === 1060) return;
    throw err;
  }
}

async function columnExists(tableName: string, columnName: string, databaseName: string): Promise<boolean> {
  const [rows] = await pool.query(
    `
      SELECT 1
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?
      LIMIT 1
    `,
    [databaseName, tableName, columnName],
  );

  return Array.isArray(rows) && rows.length > 0;
}

async function indexExists(tableName: string, indexName: string, databaseName: string): Promise<boolean> {
  const [rows] = await pool.query(
    `
      SELECT 1
      FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ?
      LIMIT 1
    `,
    [databaseName, tableName, indexName],
  );

  return Array.isArray(rows) && rows.length > 0;
}

async function hasUniqueIndexOnColumn(tableName: string, columnName: string, databaseName: string): Promise<boolean> {
  const [rows] = await pool.query(
    `
      SELECT 1
      FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ? AND NON_UNIQUE = 0
      LIMIT 1
    `,
    [databaseName, tableName, columnName],
  );

  return Array.isArray(rows) && rows.length > 0;
}

async function isAutoIncrementColumn(tableName: string, columnName: string, databaseName: string): Promise<boolean> {
  const [rows] = await pool.query(
    `
      SELECT EXTRA
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?
      LIMIT 1
    `,
    [databaseName, tableName, columnName],
  );

  if (!Array.isArray(rows) || rows.length === 0) return false;
  const extra = String((rows[0] as { EXTRA?: unknown }).EXTRA ?? "").toLowerCase();
  return extra.includes("auto_increment");
}

async function ensureOrderNumberColumn(databaseName: string): Promise<void> {
  const exists = await columnExists("orders", "order_number", databaseName);
  if (!exists) {
    await pool.query("ALTER TABLE orders ADD COLUMN order_number BIGINT UNSIGNED NULL");
  }

  await pool.query("SET @ka_order_seq := (SELECT COALESCE(MAX(order_number), 0) FROM orders)");
  await pool.query(
    "UPDATE orders SET order_number = (@ka_order_seq := @ka_order_seq + 1) WHERE order_number IS NULL ORDER BY created_at, id",
  );

  if (!(await hasUniqueIndexOnColumn("orders", "order_number", databaseName))) {
    await pool.query("ALTER TABLE orders ADD UNIQUE KEY orders_order_number_unique (order_number)");
  }

  if (!(await isAutoIncrementColumn("orders", "order_number", databaseName))) {
    await pool.query("ALTER TABLE orders MODIFY COLUMN order_number BIGINT UNSIGNED NOT NULL AUTO_INCREMENT");
  }
}

async function ensureOrdersColumns(databaseName: string): Promise<void> {
  await ensureOrderNumberColumn(databaseName);

  const definitions = [
    { name: "user_id", sql: "ALTER TABLE orders ADD COLUMN user_id VARCHAR(255) NULL" },
    { name: "guest_access_token", sql: "ALTER TABLE orders ADD COLUMN guest_access_token VARCHAR(255) NULL" },
    { name: "affiliate_user_id", sql: "ALTER TABLE orders ADD COLUMN affiliate_user_id VARCHAR(255) NULL" },
    { name: "affiliate_code", sql: "ALTER TABLE orders ADD COLUMN affiliate_code VARCHAR(32) NULL" },
    { name: "purchase_ip", sql: "ALTER TABLE orders ADD COLUMN purchase_ip VARCHAR(64) NULL" },
    { name: "affiliate_credit_used", sql: "ALTER TABLE orders ADD COLUMN affiliate_credit_used DECIMAL(10,2) NULL" },
    {
      name: "seller_commission_rate_snapshot",
      sql: "ALTER TABLE orders ADD COLUMN seller_commission_rate_snapshot DECIMAL(5,2) NULL",
    },
    {
      name: "seller_commission_batch_id",
      sql: "ALTER TABLE orders ADD COLUMN seller_commission_batch_id VARCHAR(255) NULL",
    },
    {
      name: "seller_commission_paid_at",
      sql: "ALTER TABLE orders ADD COLUMN seller_commission_paid_at TIMESTAMP NULL",
    },
    {
      name: "whatsapp_group",
      sql: "ALTER TABLE orders ADD COLUMN whatsapp_group VARCHAR(64) NULL",
    },
    // Novo campo para status de envio
    {
      name: "enviado",
      sql: "ALTER TABLE orders ADD COLUMN enviado TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "shipping_via",
      sql: "ALTER TABLE orders ADD COLUMN shipping_via VARCHAR(16) NULL",
    },
    {
      name: "enviado_at",
      sql: "ALTER TABLE orders ADD COLUMN enviado_at TIMESTAMP NULL",
    },
    {
      name: "inventory_pool",
      sql: "ALTER TABLE orders ADD COLUMN inventory_pool VARCHAR(16) NULL",
    },
    {
      name: "inventory_reserved",
      sql: "ALTER TABLE orders ADD COLUMN inventory_reserved TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "label_debit_waived",
      sql: "ALTER TABLE orders ADD COLUMN label_debit_waived TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "promo_stock_consumed",
      sql: "ALTER TABLE orders ADD COLUMN promo_stock_consumed TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "paid_whatsapp_sent_at",
      sql: "ALTER TABLE orders ADD COLUMN paid_whatsapp_sent_at TIMESTAMP NULL",
    },
    {
      name: "filmagem_whatsapp_sent_at",
      sql: "ALTER TABLE orders ADD COLUMN filmagem_whatsapp_sent_at TIMESTAMP NULL",
    },
    {
      name: "filmagem_whatsapp_due_at",
      sql: "ALTER TABLE orders ADD COLUMN filmagem_whatsapp_due_at TIMESTAMP NULL",
    },
    {
      name: "filmagem_delivery_whatsapp_sent_at",
      sql: "ALTER TABLE orders ADD COLUMN filmagem_delivery_whatsapp_sent_at TIMESTAMP NULL",
    },
    {
      name: "tracking_whatsapp_codes",
      sql: "ALTER TABLE orders ADD COLUMN tracking_whatsapp_codes TEXT NULL",
    },
    {
      name: "posted_whatsapp_keys",
      sql: "ALTER TABLE orders ADD COLUMN posted_whatsapp_keys TEXT NULL",
    },
    {
      name: "delivered_whatsapp_keys",
      sql: "ALTER TABLE orders ADD COLUMN delivered_whatsapp_keys TEXT NULL",
    },
    {
      name: "out_for_delivery_whatsapp_keys",
      sql: "ALTER TABLE orders ADD COLUMN out_for_delivery_whatsapp_keys TEXT NULL",
    },
    {
      name: "is_prioridade",
      sql: "ALTER TABLE orders ADD COLUMN is_prioridade TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "client_data_corrected_at",
      sql: "ALTER TABLE orders ADD COLUMN client_data_corrected_at TIMESTAMP NULL",
    },
    // Campos de geolocalização do IP
    { name: "ip_city",     sql: "ALTER TABLE orders ADD COLUMN ip_city VARCHAR(100) NULL" },
    { name: "ip_region",   sql: "ALTER TABLE orders ADD COLUMN ip_region VARCHAR(100) NULL" },
    { name: "ip_isp",      sql: "ALTER TABLE orders ADD COLUMN ip_isp VARCHAR(255) NULL" },
    { name: "ip_is_proxy", sql: "ALTER TABLE orders ADD COLUMN ip_is_proxy TINYINT(1) NULL" },
    // Campos de rastreio por etiqueta
    { name: "tracking_code", sql: "ALTER TABLE orders ADD COLUMN tracking_code VARCHAR(255) NULL" },
    { name: "tracking_label_url", sql: "ALTER TABLE orders ADD COLUMN tracking_label_url MEDIUMTEXT NULL" },
    { name: "tracking_label_text", sql: "ALTER TABLE orders ADD COLUMN tracking_label_text MEDIUMTEXT NULL" },
    { name: "tracking_detected_name", sql: "ALTER TABLE orders ADD COLUMN tracking_detected_name VARCHAR(255) NULL" },
    { name: "tracking_detected_address", sql: "ALTER TABLE orders ADD COLUMN tracking_detected_address TEXT NULL" },
    // EnvioEcom
    { name: "envioecom_shipment_id", sql: "ALTER TABLE orders ADD COLUMN envioecom_shipment_id VARCHAR(64) NULL" },
    { name: "envioecom_barcode", sql: "ALTER TABLE orders ADD COLUMN envioecom_barcode VARCHAR(64) NULL" },
    { name: "envioecom_tracking_key", sql: "ALTER TABLE orders ADD COLUMN envioecom_tracking_key VARCHAR(128) NULL" },
    { name: "envioecom_delivery_mode", sql: "ALTER TABLE orders ADD COLUMN envioecom_delivery_mode VARCHAR(128) NULL" },
    { name: "envioecom_status", sql: "ALTER TABLE orders ADD COLUMN envioecom_status VARCHAR(255) NULL" },
    { name: "envioecom_status_updated_at", sql: "ALTER TABLE orders ADD COLUMN envioecom_status_updated_at TIMESTAMP NULL" },
    { name: "envioecom_status_history", sql: "ALTER TABLE orders ADD COLUMN envioecom_status_history JSON NULL" },
    { name: "envioecom_label_url", sql: "ALTER TABLE orders ADD COLUMN envioecom_label_url MEDIUMTEXT NULL" },
    { name: "envioecom_freight_cost", sql: "ALTER TABLE orders ADD COLUMN envioecom_freight_cost DECIMAL(10,2) NULL" },
    { name: "envioecom_external_order_number", sql: "ALTER TABLE orders ADD COLUMN envioecom_external_order_number VARCHAR(64) NULL" },
    { name: "envioecom_account_id", sql: "ALTER TABLE orders ADD COLUMN envioecom_account_id VARCHAR(64) NULL" },
    { name: "superfrete_order_id", sql: "ALTER TABLE orders ADD COLUMN superfrete_order_id VARCHAR(64) NULL" },
    { name: "superfrete_status", sql: "ALTER TABLE orders ADD COLUMN superfrete_status VARCHAR(32) NULL" },
    { name: "superfrete_tracking", sql: "ALTER TABLE orders ADD COLUMN superfrete_tracking VARCHAR(64) NULL" },
    { name: "superfrete_label_url", sql: "ALTER TABLE orders ADD COLUMN superfrete_label_url MEDIUMTEXT NULL" },
    { name: "superfrete_freight_cost", sql: "ALTER TABLE orders ADD COLUMN superfrete_freight_cost DECIMAL(10,2) NULL" },
    { name: "superfrete_service_id", sql: "ALTER TABLE orders ADD COLUMN superfrete_service_id INT NULL" },
    { name: "superfrete_account_id", sql: "ALTER TABLE orders ADD COLUMN superfrete_account_id VARCHAR(64) NULL" },
    { name: "bank_deposit_match_status", sql: "ALTER TABLE orders ADD COLUMN bank_deposit_match_status VARCHAR(32) NULL" },
    { name: "bank_deposit_fitid", sql: "ALTER TABLE orders ADD COLUMN bank_deposit_fitid VARCHAR(64) NULL" },
    { name: "bank_deposit_amount", sql: "ALTER TABLE orders ADD COLUMN bank_deposit_amount DECIMAL(10,2) NULL" },
    { name: "bank_deposit_payer_name", sql: "ALTER TABLE orders ADD COLUMN bank_deposit_payer_name VARCHAR(255) NULL" },
    { name: "bank_deposit_posted_at", sql: "ALTER TABLE orders ADD COLUMN bank_deposit_posted_at VARCHAR(10) NULL" },
    { name: "bank_deposit_matched_at", sql: "ALTER TABLE orders ADD COLUMN bank_deposit_matched_at TIMESTAMP NULL" },
    { name: "parent_order_id", sql: "ALTER TABLE orders ADD COLUMN parent_order_id VARCHAR(255) NULL" },
    { name: "insurance_keep_amount", sql: "ALTER TABLE orders ADD COLUMN insurance_keep_amount DECIMAL(10,2) NULL" },
    { name: "insurance_cashback_amount", sql: "ALTER TABLE orders ADD COLUMN insurance_cashback_amount DECIMAL(10,2) NULL" },
    { name: "insurance_claim_status", sql: "ALTER TABLE orders ADD COLUMN insurance_claim_status VARCHAR(32) NULL" },
    { name: "insurance_reship_count", sql: "ALTER TABLE orders ADD COLUMN insurance_reship_count INT NULL" },
    { name: "insurance_cashback_granted", sql: "ALTER TABLE orders ADD COLUMN insurance_cashback_granted TINYINT(1) NOT NULL DEFAULT 0" },
    { name: "insurance_pix_refund_done", sql: "ALTER TABLE orders ADD COLUMN insurance_pix_refund_done TINYINT(1) NOT NULL DEFAULT 0" },
    { name: "insurance_plan", sql: "ALTER TABLE orders ADD COLUMN insurance_plan VARCHAR(16) NULL" },
    { name: "store_credit_used", sql: "ALTER TABLE orders ADD COLUMN store_credit_used DECIMAL(10,2) NULL" },
    // Motoboy com Pix só da entrega: saldo que o cliente paga quando o motoboy chega.
    { name: "amount_due_on_delivery", sql: "ALTER TABLE orders ADD COLUMN amount_due_on_delivery DECIMAL(10,2) NULL" },
    { name: "store_credit_from_edit", sql: "ALTER TABLE orders ADD COLUMN store_credit_from_edit DECIMAL(10,2) NULL" },
    { name: "store_credit_withheld_from_edit", sql: "ALTER TABLE orders ADD COLUMN store_credit_withheld_from_edit DECIMAL(10,2) NULL" },
    { name: "edit_difference_open", sql: "ALTER TABLE orders ADD COLUMN edit_difference_open TINYINT(1) NOT NULL DEFAULT 0" },
    { name: "surplus_pending_return", sql: "ALTER TABLE orders ADD COLUMN surplus_pending_return DECIMAL(10,2) NOT NULL DEFAULT 0.00" },
    { name: "surplus_credit_user_id", sql: "ALTER TABLE orders ADD COLUMN surplus_credit_user_id VARCHAR(255) NULL" },
    { name: "surplus_credit_email", sql: "ALTER TABLE orders ADD COLUMN surplus_credit_email VARCHAR(255) NULL" },
    { name: "surplus_credit_document", sql: "ALTER TABLE orders ADD COLUMN surplus_credit_document VARCHAR(255) NULL" },
    { name: "shopee_surplus_queued_at", sql: "ALTER TABLE orders ADD COLUMN shopee_surplus_queued_at TIMESTAMP NULL" },
    { name: "shopee_returned_amount", sql: "ALTER TABLE orders ADD COLUMN shopee_returned_amount DECIMAL(10,2) NULL" },
    {
      name: "observation_visible_to_customer",
      sql: "ALTER TABLE orders ADD COLUMN observation_visible_to_customer TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "aguardando_estoque",
      sql: "ALTER TABLE orders ADD COLUMN aguardando_estoque TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "shipping_forecast_date",
      sql: "ALTER TABLE orders ADD COLUMN shipping_forecast_date VARCHAR(10) NULL",
    },
    {
      name: "shopee_route_requested_at",
      sql: "ALTER TABLE orders ADD COLUMN shopee_route_requested_at TIMESTAMP NULL",
    },
    {
      name: "shopee_order_id",
      sql: "ALTER TABLE orders ADD COLUMN shopee_order_id VARCHAR(32) NULL",
    },
    {
      name: "shopee_route_review_reason",
      sql: "ALTER TABLE orders ADD COLUMN shopee_route_review_reason VARCHAR(32) NULL",
    },
    {
      name: "shopee_wallet_credited_at",
      sql: "ALTER TABLE orders ADD COLUMN shopee_wallet_credited_at TIMESTAMP NULL",
    },
    {
      // Pix pela chave da loja: centavos somados ao pedido para o valor achar o pedido no extrato.
      name: "pix_unique_cents",
      sql: "ALTER TABLE orders ADD COLUMN pix_unique_cents INT NULL",
    },
  ];

  for (const definition of definitions) {
    if (!(await columnExists("orders", definition.name, databaseName))) {
      if (definition.name === "edit_difference_open" || definition.name === "surplus_pending_return" || definition.name === "surplus_credit_user_id" || definition.name === "surplus_credit_email" || definition.name === "surplus_credit_document" || definition.name === "shopee_surplus_queued_at" || definition.name === "shopee_returned_amount" || definition.name === "pix_unique_cents") {
        await addColumnIgnoreDuplicate(definition.sql);
      } else await pool.query(definition.sql);
    }
  }

  if (!(await indexExists("orders", "orders_guest_access_token_unique", databaseName))) {
    try {
      await pool.query("ALTER TABLE orders ADD UNIQUE KEY orders_guest_access_token_unique (guest_access_token)");
    } catch {
      // Ignore duplicate or unsupported index creation issues.
    }
  }

  const indexes = [
    { name: "orders_seller_code_idx", sql: "ALTER TABLE orders ADD KEY orders_seller_code_idx (seller_code)" },
    { name: "orders_status_idx", sql: "ALTER TABLE orders ADD KEY orders_status_idx (status)" },
    { name: "orders_created_at_idx", sql: "ALTER TABLE orders ADD KEY orders_created_at_idx (created_at)" },
    {
      name: "orders_seller_commission_batch_id_idx",
      sql: "ALTER TABLE orders ADD KEY orders_seller_commission_batch_id_idx (seller_commission_batch_id)",
    },
    {
      name: "orders_seller_commission_paid_at_idx",
      sql: "ALTER TABLE orders ADD KEY orders_seller_commission_paid_at_idx (seller_commission_paid_at)",
    },
    {
      name: "orders_envioecom_barcode_idx",
      sql: "ALTER TABLE orders ADD KEY orders_envioecom_barcode_idx (envioecom_barcode)",
    },
    {
      name: "orders_envioecom_shipment_id_idx",
      sql: "ALTER TABLE orders ADD KEY orders_envioecom_shipment_id_idx (envioecom_shipment_id)",
    },
    {
      name: "orders_bank_deposit_fitid_idx",
      sql: "ALTER TABLE orders ADD KEY orders_bank_deposit_fitid_idx (bank_deposit_fitid)",
    },
    {
      name: "orders_parent_order_id_idx",
      sql: "ALTER TABLE orders ADD KEY orders_parent_order_id_idx (parent_order_id)",
    },
    {
      name: "orders_filmagem_whatsapp_due_idx",
      sql: "ALTER TABLE orders ADD KEY orders_filmagem_whatsapp_due_idx (filmagem_whatsapp_due_at, filmagem_whatsapp_sent_at)",
    },
    {
      name: "orders_shopee_order_id_idx",
      sql: "ALTER TABLE orders ADD KEY orders_shopee_order_id_idx (shopee_order_id)",
    },
    {
      name: "orders_shopee_route_requested_at_idx",
      sql: "ALTER TABLE orders ADD KEY orders_shopee_route_requested_at_idx (shopee_route_requested_at)",
    },
  ];

  for (const index of indexes) {
    if (!(await indexExists("orders", index.name, databaseName))) {
      try {
        await pool.query(index.sql);
      } catch {
        // Ignore index creation races in startup.
      }
    }
  }
}

async function ensureSellerCommissionBatchesTable(databaseName: string): Promise<void> {
  if (!(await tableExists("seller_commission_batches", databaseName))) {
    await pool.query(`
      CREATE TABLE seller_commission_batches (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        seller_code VARCHAR(255) NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'open',
        date_from TIMESTAMP NOT NULL,
        date_to TIMESTAMP NOT NULL,
        order_ids JSON NOT NULL,
        order_count INT NOT NULL,
        total_amount DECIMAL(10,2) NOT NULL,
        payment_method VARCHAR(64) NOT NULL,
        notes TEXT NULL,
        paid_at TIMESTAMP NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY seller_commission_batches_seller_code_idx (seller_code),
        KEY seller_commission_batches_status_idx (status),
        KEY seller_commission_batches_created_at_idx (created_at)
      )
    `);
    return;
  }

  const definitions = [
    { name: "seller_code", sql: "ALTER TABLE seller_commission_batches ADD COLUMN seller_code VARCHAR(255) NOT NULL" },
    { name: "status", sql: "ALTER TABLE seller_commission_batches ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'open'" },
    { name: "date_from", sql: "ALTER TABLE seller_commission_batches ADD COLUMN date_from TIMESTAMP NOT NULL" },
    { name: "date_to", sql: "ALTER TABLE seller_commission_batches ADD COLUMN date_to TIMESTAMP NOT NULL" },
    { name: "order_ids", sql: "ALTER TABLE seller_commission_batches ADD COLUMN order_ids JSON NOT NULL" },
    { name: "order_count", sql: "ALTER TABLE seller_commission_batches ADD COLUMN order_count INT NOT NULL DEFAULT 0" },
    { name: "total_amount", sql: "ALTER TABLE seller_commission_batches ADD COLUMN total_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00" },
    { name: "payment_method", sql: "ALTER TABLE seller_commission_batches ADD COLUMN payment_method VARCHAR(64) NOT NULL DEFAULT 'pix'" },
    { name: "notes", sql: "ALTER TABLE seller_commission_batches ADD COLUMN notes TEXT NULL" },
    { name: "paid_at", sql: "ALTER TABLE seller_commission_batches ADD COLUMN paid_at TIMESTAMP NULL" },
    { name: "created_at", sql: "ALTER TABLE seller_commission_batches ADD COLUMN created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP" },
    { name: "updated_at", sql: "ALTER TABLE seller_commission_batches ADD COLUMN updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP" },
  ];

  for (const definition of definitions) {
    if (!(await columnExists("seller_commission_batches", definition.name, databaseName))) {
      await pool.query(definition.sql);
    }
  }

  const indexes = [
    {
      name: "seller_commission_batches_seller_code_idx",
      sql: "ALTER TABLE seller_commission_batches ADD KEY seller_commission_batches_seller_code_idx (seller_code)",
    },
    {
      name: "seller_commission_batches_status_idx",
      sql: "ALTER TABLE seller_commission_batches ADD KEY seller_commission_batches_status_idx (status)",
    },
    {
      name: "seller_commission_batches_created_at_idx",
      sql: "ALTER TABLE seller_commission_batches ADD KEY seller_commission_batches_created_at_idx (created_at)",
    },
  ];

  for (const index of indexes) {
    if (!(await indexExists("seller_commission_batches", index.name, databaseName))) {
      try {
        await pool.query(index.sql);
      } catch {
        // Ignore index creation races in startup.
      }
    }
  }
}

async function ensureProductsColumns(databaseName: string): Promise<void> {
  if (!(await tableExists("products", databaseName))) return;

  const definitions = [
    {
      name: "brand",
      sql: "ALTER TABLE products ADD COLUMN brand VARCHAR(255) NULL",
    },
    {
      name: "cost_price",
      sql: "ALTER TABLE products ADD COLUMN cost_price DECIMAL(10,2) NOT NULL DEFAULT 0.00",
    },
    {
      name: "is_sold_out",
      sql: "ALTER TABLE products ADD COLUMN is_sold_out TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "is_launch",
      sql: "ALTER TABLE products ADD COLUMN is_launch TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "bulk_discount_enabled",
      sql: "ALTER TABLE products ADD COLUMN bulk_discount_enabled TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "bulk_discount_tiers",
      sql: "ALTER TABLE products ADD COLUMN bulk_discount_tiers MEDIUMTEXT NULL",
    },
    {
      name: "variant_groups",
      sql: "ALTER TABLE products ADD COLUMN variant_groups MEDIUMTEXT NULL",
    },
    {
      name: "show_stock_quantity",
      sql: "ALTER TABLE products ADD COLUMN show_stock_quantity TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "promo_until_stock",
      sql: "ALTER TABLE products ADD COLUMN promo_until_stock TINYINT(1) NOT NULL DEFAULT 0",
    },
    {
      name: "promo_stock_left",
      sql: "ALTER TABLE products ADD COLUMN promo_stock_left INT NULL",
    },
    {
      name: "show_page_stock",
      sql: "ALTER TABLE products ADD COLUMN show_page_stock TINYINT(1) NOT NULL DEFAULT 0",
    },
  ];

  for (const definition of definitions) {
    if (!(await columnExists("products", definition.name, databaseName))) {
      await pool.query(definition.sql);
    }
  }
}

async function ensureProductStockReservationsTable(databaseName: string): Promise<void> {
  if (!(await tableExists("product_stock_reservations", databaseName))) {
    await pool.query(`
      CREATE TABLE product_stock_reservations (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        order_id VARCHAR(255) NOT NULL,
        product_id VARCHAR(255) NOT NULL,
        quantity INT NOT NULL,
        settled_quantity INT NOT NULL DEFAULT 0,
        held_until_debit TINYINT(1) NOT NULL DEFAULT 0,
        expires_at DATETIME NOT NULL,
        released_at DATETIME NULL,
        release_reason VARCHAR(32) NULL,
        client_ip VARCHAR(64) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY product_stock_reservations_order_product_uq (order_id, product_id),
        KEY product_stock_reservations_product_idx (product_id, released_at, expires_at)
      )
    `);
    console.log("[RuntimeSchema] Created table product_stock_reservations");
    return;
  }
  if (!(await columnExists("product_stock_reservations", "settled_quantity", databaseName))) {
    await pool.query("ALTER TABLE product_stock_reservations ADD COLUMN settled_quantity INT NOT NULL DEFAULT 0");
  }
  if (!(await columnExists("product_stock_reservations", "held_until_debit", databaseName))) {
    await pool.query("ALTER TABLE product_stock_reservations ADD COLUMN held_until_debit TINYINT(1) NOT NULL DEFAULT 0");
  }
  if (!(await columnExists("product_stock_reservations", "client_ip", databaseName))) {
    await pool.query("ALTER TABLE product_stock_reservations ADD COLUMN client_ip VARCHAR(64) NULL");
  }
}

async function ensureSellersColumns(databaseName: string): Promise<void> {
  if (!(await tableExists("sellers", databaseName))) return;

  const definitions = [
    {
      name: "has_commission",
      sql: "ALTER TABLE sellers ADD COLUMN has_commission TINYINT(1) NOT NULL DEFAULT 1",
    },
    {
      name: "commission_rate",
      sql: "ALTER TABLE sellers ADD COLUMN commission_rate DECIMAL(5,2) NOT NULL DEFAULT 5.00",
    },
    {
      name: "display_name",
      sql: "ALTER TABLE sellers ADD COLUMN display_name VARCHAR(255) NOT NULL DEFAULT ''",
    },
  ];

  for (const definition of definitions) {
    if (!(await columnExists("sellers", definition.name, databaseName))) {
      await pool.query(definition.sql);
    }
  }
}

async function ensureSellerLinkAliasesTable(databaseName: string): Promise<void> {
  if (await tableExists("seller_link_aliases", databaseName)) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS seller_link_aliases (
      alias VARCHAR(255) NOT NULL PRIMARY KEY,
      seller_slug VARCHAR(255) NOT NULL,
      is_current TINYINT(1) NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY seller_link_aliases_seller_slug_idx (seller_slug)
    )
  `);
  console.log("[RuntimeSchema] Created table seller_link_aliases");
}

/** Link curto (Bitly) de cada link de vendedor. Sem a tabela, o admin copia o link longo. */
async function ensureSellerShortLinksTable(databaseName: string): Promise<void> {
  try {
    if (await tableExists("seller_short_links", databaseName)) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS seller_short_links (
        long_url VARCHAR(512) NOT NULL PRIMARY KEY,
        short_url VARCHAR(255) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    console.log("[RuntimeSchema] Created table seller_short_links");
  } catch (err) {
    // Não trava o resto do schema: sem a tabela, o admin só copia o link longo.
    console.warn("[RuntimeSchema] seller_short_links não criada:", err instanceof Error ? err.message : err);
  }
}

/** Liberações por login (editar pedido, cadastrar produto). Sem a tabela, só o admin principal faz. */
async function ensureAdminUserPermissionsTable(databaseName: string): Promise<void> {
  if (!(await tableExists("admin_user_permissions", databaseName))) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS admin_user_permissions (
        user_id VARCHAR(255) NOT NULL PRIMARY KEY,
        can_edit_orders TINYINT(1) NOT NULL DEFAULT 0,
        can_create_products TINYINT(1) NOT NULL DEFAULT 0,
        updated_by VARCHAR(255) NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    console.log("[RuntimeSchema] Created table admin_user_permissions");
    return;
  }
  if (!(await columnExists("admin_user_permissions", "can_create_products", databaseName))) {
    await pool.query("ALTER TABLE admin_user_permissions ADD COLUMN can_create_products TINYINT(1) NOT NULL DEFAULT 0");
  }
}

async function ensureCouponsColumns(databaseName: string): Promise<void> {
  if (!(await tableExists("coupons", databaseName))) return;

  const definitions = [
    {
      name: "eligible_product_ids",
      sql: "ALTER TABLE coupons ADD COLUMN eligible_product_ids JSON NULL",
    },
  ];

  for (const definition of definitions) {
    if (!(await columnExists("coupons", definition.name, databaseName))) {
      await pool.query(definition.sql);
    }
  }
}

async function ensureOrderBumpsColumns(databaseName: string): Promise<void> {
  const definitions = [
    { name: "offer_product_id", sql: "ALTER TABLE order_bumps ADD COLUMN offer_product_id VARCHAR(255) NULL" },
  ];

  for (const definition of definitions) {
    if (!(await columnExists("order_bumps", definition.name, databaseName))) {
      await pool.query(definition.sql);
    }
  }
}

async function ensureCustomerUsersTable(databaseName: string): Promise<void> {
  if (!(await tableExists("customer_users", databaseName))) {
    await pool.query(`
      CREATE TABLE customer_users (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) NOT NULL,
        document VARCHAR(32) NULL,
        password_hash VARCHAR(255) NOT NULL,
        salt VARCHAR(255) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY customer_users_email_unique (email)
      )
    `);
    return;
  }

  if (!(await columnExists("customer_users", "document", databaseName))) {
    await pool.query("ALTER TABLE customer_users ADD COLUMN document VARCHAR(32) NULL");
  }
}

async function ensureOrderDeliveryCorrectionsTable(databaseName: string): Promise<void> {
  if (await tableExists("order_delivery_corrections", databaseName)) return;
  await pool.query(`
    CREATE TABLE order_delivery_corrections (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      order_id VARCHAR(255) NOT NULL,
      token VARCHAR(64) NOT NULL,
      fields VARCHAR(64) NOT NULL,
      expires_at TIMESTAMP NOT NULL,
      whatsapp_attempted_at TIMESTAMP NULL,
      whatsapp_sent_at TIMESTAMP NULL,
      whatsapp_error VARCHAR(255) NULL,
      corrected_at TIMESTAMP NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY order_delivery_corrections_token_uq (token),
      KEY order_delivery_corrections_order_idx (order_id)
    )
  `);
}

async function ensureCustomerPasswordResetsTable(databaseName: string): Promise<void> {
  if (await tableExists("customer_password_resets", databaseName)) return;
  await pool.query(`
    CREATE TABLE customer_password_resets (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      user_id VARCHAR(255) NOT NULL,
      token_hash VARCHAR(64) NOT NULL,
      expires_at TIMESTAMP NOT NULL,
      used_at TIMESTAMP NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY customer_password_resets_token_hash_uq (token_hash),
      KEY customer_password_resets_user_idx (user_id)
    )
  `);
}

async function ensureAffiliatesTables(databaseName: string): Promise<void> {
  if (!(await tableExists("affiliates", databaseName))) {
    await pool.query(`
      CREATE TABLE affiliates (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL,
        affiliate_code VARCHAR(32) NOT NULL,
        facebook_pixel_id VARCHAR(255) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY affiliates_user_id_unique (user_id),
        UNIQUE KEY affiliates_affiliate_code_unique (affiliate_code)
      )
    `);
  }

  if (!(await tableExists("affiliate_referrals", databaseName))) {
    await pool.query(`
      CREATE TABLE affiliate_referrals (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        affiliate_user_id VARCHAR(255) NOT NULL,
        referred_user_id VARCHAR(255) NULL,
        referred_email VARCHAR(255) NULL,
        converted_orders INT NOT NULL DEFAULT 0,
        has_converted BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  if (!(await tableExists("affiliate_commissions", databaseName))) {
    await pool.query(`
      CREATE TABLE affiliate_commissions (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        affiliate_user_id VARCHAR(255) NOT NULL,
        order_id VARCHAR(255) NOT NULL,
        referred_user_id VARCHAR(255) NULL,
        referred_email VARCHAR(255) NULL,
        rate DECIMAL(5,4) NOT NULL,
        base_amount DECIMAL(10,2) NOT NULL,
        commission_amount DECIMAL(10,2) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'pending',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY affiliate_commissions_order_id_unique (order_id)
      )
    `);
  }

  if (!(await tableExists("affiliate_credit_uses", databaseName))) {
    await pool.query(`
      CREATE TABLE affiliate_credit_uses (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        affiliate_user_id VARCHAR(255) NOT NULL,
        order_id VARCHAR(255) NOT NULL,
        amount DECIMAL(10,2) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY affiliate_credit_uses_order_id_unique (order_id)
      )
    `);
  }
}

async function ensureRaffleTables(databaseName: string): Promise<void> {
  if (!(await tableExists("raffles", databaseName))) {
    await pool.query(`
      CREATE TABLE raffles (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        description TEXT NULL,
        image_url MEDIUMTEXT NULL,
        total_numbers INT NOT NULL,
        price_per_number DECIMAL(10,2) NOT NULL,
        reservation_hours INT NOT NULL DEFAULT 24,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  if (!(await tableExists("raffle_reservations", databaseName))) {
    await pool.query(`
      CREATE TABLE raffle_reservations (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        raffle_id VARCHAR(255) NOT NULL,
        numbers TEXT NOT NULL,
        client_name VARCHAR(255) NOT NULL,
        client_email VARCHAR(255) NOT NULL,
        client_phone VARCHAR(255) NOT NULL,
        client_document VARCHAR(32) NULL,
        total_amount DECIMAL(10,2) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'reserved',
        transaction_id VARCHAR(255) NULL,
        pix_code MEDIUMTEXT NULL,
        pix_base64 MEDIUMTEXT NULL,
        pix_expires_at TIMESTAMP NULL,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY raffle_reservations_raffle_id_idx (raffle_id),
        KEY raffle_reservations_client_phone_idx (client_phone),
        KEY raffle_reservations_client_document_idx (client_document),
        KEY raffle_reservations_status_idx (status),
        KEY raffle_reservations_transaction_id_idx (transaction_id)
      )
    `);
  }

  if (!(await columnExists("raffle_reservations", "client_document", databaseName))) {
    await pool.query("ALTER TABLE raffle_reservations ADD COLUMN client_document VARCHAR(32) NULL AFTER client_phone");
  }

  if (!(await indexExists("raffle_reservations", "raffle_reservations_client_document_idx", databaseName))) {
    await pool.query("ALTER TABLE raffle_reservations ADD KEY raffle_reservations_client_document_idx (client_document)");
  }

  if (!(await columnExists("raffle_reservations", "pix_expires_at", databaseName))) {
    await pool.query("ALTER TABLE raffle_reservations ADD COLUMN pix_expires_at TIMESTAMP NULL AFTER pix_base64");
  }

  if (!(await tableExists("raffle_results", databaseName))) {
    await pool.query(`
      CREATE TABLE raffle_results (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        raffle_id VARCHAR(255) NOT NULL,
        winner_number INT NOT NULL,
        winner_reservation_id VARCHAR(255) NULL,
        winner_client_name VARCHAR(255) NULL,
        winner_client_phone VARCHAR(255) NULL,
        draw_method VARCHAR(64) NOT NULL DEFAULT 'manual',
        notes TEXT NULL,
        drawn_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY raffle_results_raffle_id_unique (raffle_id),
        KEY raffle_results_winner_reservation_id_idx (winner_reservation_id)
      )
    `);
  }

  if (!(await tableExists("raffle_promotions", databaseName))) {
    await pool.query(`
      CREATE TABLE raffle_promotions (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        raffle_id VARCHAR(255) NOT NULL,
        quantity INT NOT NULL,
        promo_price DECIMAL(10,2) NOT NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        sort_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY raffle_promotions_raffle_id_idx (raffle_id),
        KEY raffle_promotions_active_idx (is_active)
      )
    `);
  }
}

async function ensureSupportTicketsTable(databaseName: string): Promise<void> {
  if (!(await tableExists("support_tickets", databaseName))) {
    await pool.query(`
      CREATE TABLE support_tickets (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        order_id VARCHAR(255) NOT NULL,
        client_document VARCHAR(32) NOT NULL,
        client_name VARCHAR(255) NOT NULL,
        tracking_code VARCHAR(255) NULL,
        description TEXT NOT NULL,
        image_url MEDIUMTEXT NULL,
        address_change_json MEDIUMTEXT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'open',
        resolution_reason VARCHAR(64) NULL,
        order_total DECIMAL(10,2) NULL,
        order_created_at TIMESTAMP NULL,
        resolved_at TIMESTAMP NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY support_tickets_order_id_idx (order_id),
        KEY support_tickets_client_document_idx (client_document),
        KEY support_tickets_status_idx (status),
        KEY support_tickets_created_at_idx (created_at)
      )
    `);
    return;
  }

  const definitions = [
    { name: "tracking_code", sql: "ALTER TABLE support_tickets ADD COLUMN tracking_code VARCHAR(255) NULL" },
    { name: "order_total", sql: "ALTER TABLE support_tickets ADD COLUMN order_total DECIMAL(10,2) NULL" },
    { name: "order_created_at", sql: "ALTER TABLE support_tickets ADD COLUMN order_created_at TIMESTAMP NULL" },
    { name: "resolved_at", sql: "ALTER TABLE support_tickets ADD COLUMN resolved_at TIMESTAMP NULL" },
    { name: "resolution_reason", sql: "ALTER TABLE support_tickets ADD COLUMN resolution_reason VARCHAR(64) NULL" },
    { name: "address_change_json", sql: "ALTER TABLE support_tickets ADD COLUMN address_change_json MEDIUMTEXT NULL" },
    { name: "problem_type", sql: "ALTER TABLE support_tickets ADD COLUMN problem_type VARCHAR(32) NULL" },
    { name: "missing_products_json", sql: "ALTER TABLE support_tickets ADD COLUMN missing_products_json MEDIUMTEXT NULL" },
  ];

  for (const definition of definitions) {
    if (!(await columnExists("support_tickets", definition.name, databaseName))) {
      await pool.query(definition.sql);
    }
  }

  const indexes = [
    { name: "support_tickets_order_id_idx", sql: "ALTER TABLE support_tickets ADD KEY support_tickets_order_id_idx (order_id)" },
    {
      name: "support_tickets_client_document_idx",
      sql: "ALTER TABLE support_tickets ADD KEY support_tickets_client_document_idx (client_document)",
    },
    { name: "support_tickets_status_idx", sql: "ALTER TABLE support_tickets ADD KEY support_tickets_status_idx (status)" },
    { name: "support_tickets_created_at_idx", sql: "ALTER TABLE support_tickets ADD KEY support_tickets_created_at_idx (created_at)" },
  ];

  for (const index of indexes) {
    if (!(await indexExists("support_tickets", index.name, databaseName))) {
      await pool.query(index.sql);
    }
  }
}

async function ensureReshipmentsTable(databaseName: string): Promise<void> {
  if (!(await tableExists("reshipments", databaseName))) {
    await pool.query(`
      CREATE TABLE reshipments (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        order_id VARCHAR(255) NOT NULL,
        support_ticket_id VARCHAR(255) NOT NULL,
        status VARCHAR(50) NOT NULL DEFAULT 'reenvio_aguardando_estoque',
        products_snapshot JSON NOT NULL,
        resolved_reason VARCHAR(255) NULL,
        authorized_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        sent_at TIMESTAMP NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY reshipments_order_id_unique (order_id),
        KEY reshipments_support_ticket_id_idx (support_ticket_id),
        KEY reshipments_status_idx (status),
        KEY reshipments_created_at_idx (created_at)
      )
    `);
    return;
  }

  const definitions = [
    { name: "support_ticket_id", sql: "ALTER TABLE reshipments ADD COLUMN support_ticket_id VARCHAR(255) NOT NULL DEFAULT ''" },
    { name: "status", sql: "ALTER TABLE reshipments ADD COLUMN status VARCHAR(50) NOT NULL DEFAULT 'reenvio_aguardando_estoque'" },
    { name: "products_snapshot", sql: "ALTER TABLE reshipments ADD COLUMN products_snapshot JSON NULL" },
    { name: "resolved_reason", sql: "ALTER TABLE reshipments ADD COLUMN resolved_reason VARCHAR(255) NULL" },
    { name: "authorized_at", sql: "ALTER TABLE reshipments ADD COLUMN authorized_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP" },
    { name: "sent_at", sql: "ALTER TABLE reshipments ADD COLUMN sent_at TIMESTAMP NULL" },
  ];

  for (const definition of definitions) {
    if (!(await columnExists("reshipments", definition.name, databaseName))) {
      await pool.query(definition.sql);
    }
  }

  const indexes = [
    { name: "reshipments_order_id_unique", sql: "ALTER TABLE reshipments ADD UNIQUE KEY reshipments_order_id_unique (order_id)" },
    { name: "reshipments_support_ticket_id_idx", sql: "ALTER TABLE reshipments ADD KEY reshipments_support_ticket_id_idx (support_ticket_id)" },
    { name: "reshipments_status_idx", sql: "ALTER TABLE reshipments ADD KEY reshipments_status_idx (status)" },
    { name: "reshipments_created_at_idx", sql: "ALTER TABLE reshipments ADD KEY reshipments_created_at_idx (created_at)" },
  ];

  for (const index of indexes) {
    if (!(await indexExists("reshipments", index.name, databaseName))) {
      try {
        await pool.query(index.sql);
      } catch {
        // Ignore index creation races in startup.
      }
    }
  }
}

async function ensureInventoryTables(databaseName: string): Promise<void> {
  if (!(await tableExists("inventory_balances", databaseName))) {
    await pool.query(`
      CREATE TABLE inventory_balances (
        product_id VARCHAR(255) NOT NULL PRIMARY KEY,
        quantity INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  if (!(await tableExists("inventory_movements", databaseName))) {
    await pool.query(`
      CREATE TABLE inventory_movements (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        product_id VARCHAR(255) NOT NULL,
        type VARCHAR(32) NOT NULL DEFAULT 'entry',
        entry_source VARCHAR(32) NULL,
        client_name VARCHAR(255) NULL,
        client_phone VARCHAR(255) NULL,
        tracking_code VARCHAR(255) NULL,
        quantity INT NOT NULL,
        reason VARCHAR(255) NULL,
        reference_id VARCHAR(255) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY inventory_movements_product_id_idx (product_id),
        KEY inventory_movements_type_idx (type),
        KEY inventory_movements_created_at_idx (created_at)
      )
    `);
  } else {
    const definitions = [
      { name: "type", sql: "ALTER TABLE inventory_movements ADD COLUMN type VARCHAR(32) NOT NULL DEFAULT 'entry'" },
      { name: "entry_source", sql: "ALTER TABLE inventory_movements ADD COLUMN entry_source VARCHAR(32) NULL" },
      { name: "client_name", sql: "ALTER TABLE inventory_movements ADD COLUMN client_name VARCHAR(255) NULL" },
      { name: "client_phone", sql: "ALTER TABLE inventory_movements ADD COLUMN client_phone VARCHAR(255) NULL" },
      { name: "tracking_code", sql: "ALTER TABLE inventory_movements ADD COLUMN tracking_code VARCHAR(255) NULL" },
      { name: "reason", sql: "ALTER TABLE inventory_movements ADD COLUMN reason VARCHAR(255) NULL" },
      { name: "reference_id", sql: "ALTER TABLE inventory_movements ADD COLUMN reference_id VARCHAR(255) NULL" },
    ];

    for (const definition of definitions) {
      if (!(await columnExists("inventory_movements", definition.name, databaseName))) {
        await pool.query(definition.sql);
      }
    }
  }

  const indexes = [
    {
      name: "inventory_movements_product_id_idx",
      sql: "ALTER TABLE inventory_movements ADD KEY inventory_movements_product_id_idx (product_id)",
    },
    { name: "inventory_movements_type_idx", sql: "ALTER TABLE inventory_movements ADD KEY inventory_movements_type_idx (type)" },
    {
      name: "inventory_movements_created_at_idx",
      sql: "ALTER TABLE inventory_movements ADD KEY inventory_movements_created_at_idx (created_at)",
    },
  ];

  for (const index of indexes) {
    if (!(await indexExists("inventory_movements", index.name, databaseName))) {
      await pool.query(index.sql);
    }
  }

  if (!(await tableExists("inventory_motoboy_balances", databaseName))) {
    await pool.query(`
      CREATE TABLE inventory_motoboy_balances (
        product_id VARCHAR(255) NOT NULL PRIMARY KEY,
        quantity INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  if (!(await tableExists("inventory_motoboy_movements", databaseName))) {
    await pool.query(`
      CREATE TABLE inventory_motoboy_movements (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        product_id VARCHAR(255) NOT NULL,
        type VARCHAR(32) NOT NULL DEFAULT 'entry',
        entry_source VARCHAR(32) NULL,
        client_name VARCHAR(255) NULL,
        client_phone VARCHAR(255) NULL,
        tracking_code VARCHAR(255) NULL,
        quantity INT NOT NULL,
        reason VARCHAR(255) NULL,
        reference_id VARCHAR(255) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY inventory_motoboy_movements_product_id_idx (product_id),
        KEY inventory_motoboy_movements_type_idx (type),
        KEY inventory_motoboy_movements_created_at_idx (created_at)
      )
    `);
  }

  if (!(await tableExists("inventory_minas_balances", databaseName))) {
    await pool.query(`
      CREATE TABLE inventory_minas_balances (
        product_id VARCHAR(255) NOT NULL PRIMARY KEY,
        quantity INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  if (!(await tableExists("inventory_minas_movements", databaseName))) {
    await pool.query(`
      CREATE TABLE inventory_minas_movements (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        product_id VARCHAR(255) NOT NULL,
        type VARCHAR(32) NOT NULL DEFAULT 'entry',
        entry_source VARCHAR(32) NULL,
        client_name VARCHAR(255) NULL,
        client_phone VARCHAR(255) NULL,
        tracking_code VARCHAR(255) NULL,
        quantity INT NOT NULL,
        reason VARCHAR(255) NULL,
        reference_id VARCHAR(255) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY inventory_minas_movements_product_id_idx (product_id),
        KEY inventory_minas_movements_type_idx (type),
        KEY inventory_minas_movements_created_at_idx (created_at)
      )
    `);
  }

  if (!(await tableExists("inventory_santa_catarina_balances", databaseName))) {
    await pool.query(`
      CREATE TABLE inventory_santa_catarina_balances (
        product_id VARCHAR(255) NOT NULL PRIMARY KEY,
        quantity INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  if (!(await tableExists("inventory_santa_catarina_movements", databaseName))) {
    await pool.query(`
      CREATE TABLE inventory_santa_catarina_movements (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        product_id VARCHAR(255) NOT NULL,
        type VARCHAR(32) NOT NULL DEFAULT 'entry',
        entry_source VARCHAR(32) NULL,
        client_name VARCHAR(255) NULL,
        client_phone VARCHAR(255) NULL,
        tracking_code VARCHAR(255) NULL,
        quantity INT NOT NULL,
        reason VARCHAR(255) NULL,
        reference_id VARCHAR(255) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY inventory_santa_catarina_movements_product_id_idx (product_id),
        KEY inventory_santa_catarina_movements_type_idx (type),
        KEY inventory_santa_catarina_movements_created_at_idx (created_at)
      )
    `);
  }
}

async function ensureManualReshipmentsTable(databaseName: string): Promise<void> {
  if (!(await tableExists("manual_reshipments", databaseName))) {
    await pool.query(`
      CREATE TABLE manual_reshipments (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        status VARCHAR(50) NOT NULL DEFAULT 'reenvio_aguardando_estoque',
        products_snapshot JSON NOT NULL,
        client_name VARCHAR(255) NOT NULL,
        client_phone VARCHAR(255) NOT NULL,
        client_document VARCHAR(32) NULL,
        address_cep VARCHAR(20) NOT NULL,
        address_street VARCHAR(255) NOT NULL,
        address_number VARCHAR(64) NOT NULL,
        address_complement VARCHAR(255) NULL,
        address_neighborhood VARCHAR(255) NOT NULL,
        address_city VARCHAR(255) NOT NULL,
        address_state VARCHAR(64) NOT NULL,
        notes TEXT NULL,
        created_by_username VARCHAR(255) NULL,
        authorized_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        sent_at TIMESTAMP NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY manual_reshipments_status_idx (status),
        KEY manual_reshipments_created_at_idx (created_at)
      )
    `);
    return;
  }

  const indexes = [
    { name: "manual_reshipments_status_idx", sql: "ALTER TABLE manual_reshipments ADD KEY manual_reshipments_status_idx (status)" },
    { name: "manual_reshipments_created_at_idx", sql: "ALTER TABLE manual_reshipments ADD KEY manual_reshipments_created_at_idx (created_at)" },
  ];

  for (const index of indexes) {
    if (!(await indexExists("manual_reshipments", index.name, databaseName))) {
      await pool.query(index.sql);
    }
  }
}

async function ensureManualReturnItemsTable(databaseName: string): Promise<void> {
  if (!(await tableExists("manual_return_items", databaseName))) {
    await pool.query(`
      CREATE TABLE manual_return_items (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        status VARCHAR(32) NOT NULL DEFAULT 'pending',
        client_name VARCHAR(255) NOT NULL,
        returning_order VARCHAR(255) NULL,
        product_id VARCHAR(255) NOT NULL,
        product_name VARCHAR(255) NOT NULL,
        quantity INT NOT NULL DEFAULT 1,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY manual_return_items_status_idx (status),
        KEY manual_return_items_created_at_idx (created_at)
      )
    `);
    return;
  }

  const definitions = [
    { name: "status", sql: "ALTER TABLE manual_return_items ADD COLUMN status VARCHAR(32) NOT NULL DEFAULT 'pending'" },
    { name: "client_name", sql: "ALTER TABLE manual_return_items ADD COLUMN client_name VARCHAR(255) NOT NULL" },
    { name: "returning_order", sql: "ALTER TABLE manual_return_items ADD COLUMN returning_order VARCHAR(255) NULL" },
    { name: "product_id", sql: "ALTER TABLE manual_return_items ADD COLUMN product_id VARCHAR(255) NOT NULL" },
    { name: "product_name", sql: "ALTER TABLE manual_return_items ADD COLUMN product_name VARCHAR(255) NOT NULL" },
    { name: "quantity", sql: "ALTER TABLE manual_return_items ADD COLUMN quantity INT NOT NULL DEFAULT 1" },
    { name: "created_at", sql: "ALTER TABLE manual_return_items ADD COLUMN created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP" },
    { name: "updated_at", sql: "ALTER TABLE manual_return_items ADD COLUMN updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP" },
  ];

  for (const definition of definitions) {
    if (!(await columnExists("manual_return_items", definition.name, databaseName))) {
      await pool.query(definition.sql);
    }
  }

  const indexes = [
    { name: "manual_return_items_status_idx", sql: "ALTER TABLE manual_return_items ADD KEY manual_return_items_status_idx (status)" },
    { name: "manual_return_items_created_at_idx", sql: "ALTER TABLE manual_return_items ADD KEY manual_return_items_created_at_idx (created_at)" },
  ];

  for (const index of indexes) {
    if (!(await indexExists("manual_return_items", index.name, databaseName))) {
      try {
        await pool.query(index.sql);
      } catch {
        // Ignore index creation races in startup.
      }
    }
  }
}

async function ensureCarrierLossIncidentsTable(databaseName: string): Promise<void> {
  if (await tableExists("carrier_loss_incidents", databaseName)) return;

  await pool.query(`
    CREATE TABLE carrier_loss_incidents (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      order_id VARCHAR(255) NOT NULL,
      package_id VARCHAR(255) NOT NULL DEFAULT '',
      order_number INT NULL,
      carrier_key VARCHAR(128) NOT NULL,
      carrier_label VARCHAR(128) NOT NULL,
      city_key VARCHAR(128) NOT NULL,
      city_label VARCHAR(128) NOT NULL,
      state VARCHAR(2) NOT NULL,
      neighborhood VARCHAR(255) NULL,
      neighborhood_key VARCHAR(255) NULL,
      cep VARCHAR(8) NULL,
      region_key VARCHAR(64) NOT NULL,
      region_label VARCHAR(128) NOT NULL,
      scope VARCHAR(16) NOT NULL,
      kind VARCHAR(16) NOT NULL,
      source VARCHAR(16) NOT NULL,
      status_text VARCHAR(255) NULL,
      occurred_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      removed_at TIMESTAMP NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY carrier_loss_order_package_uq (order_id, package_id),
      KEY carrier_loss_city_idx (city_key, state, occurred_at)
    )
  `);
}

async function ensureOrderShipmentsTable(databaseName: string): Promise<void> {
  if (await tableExists("order_shipments", databaseName)) return;

  await pool.query(`
    CREATE TABLE order_shipments (
      id VARCHAR(255) NOT NULL PRIMARY KEY,
      order_id VARCHAR(255) NOT NULL,
      package_index INT NOT NULL DEFAULT 1,
      inventory_pool VARCHAR(16) NOT NULL,
      items JSON NOT NULL,
      enviado TINYINT(1) NOT NULL DEFAULT 0,
      shipping_forecast_date VARCHAR(10) NULL,
      enviado_at TIMESTAMP NULL,
      inventory_reserved TINYINT(1) NOT NULL DEFAULT 0,
      label_debit_waived TINYINT(1) NOT NULL DEFAULT 0,
      envioecom_shipment_id VARCHAR(64) NULL,
      envioecom_barcode VARCHAR(64) NULL,
      envioecom_tracking_key VARCHAR(128) NULL,
      envioecom_delivery_mode VARCHAR(128) NULL,
      envioecom_status VARCHAR(255) NULL,
      envioecom_status_updated_at TIMESTAMP NULL,
      envioecom_status_history JSON NULL,
      envioecom_label_url MEDIUMTEXT NULL,
      envioecom_freight_cost DECIMAL(10,2) NULL,
      envioecom_external_order_number VARCHAR(64) NULL,
      envioecom_account_id VARCHAR(64) NULL,
      superfrete_order_id VARCHAR(64) NULL,
      superfrete_status VARCHAR(32) NULL,
      superfrete_tracking VARCHAR(64) NULL,
      superfrete_label_url MEDIUMTEXT NULL,
      superfrete_freight_cost DECIMAL(10,2) NULL,
      superfrete_service_id INT NULL,
      superfrete_account_id VARCHAR(64) NULL,
      manual_tracking_code VARCHAR(64) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY order_shipments_order_id_idx (order_id),
      KEY order_shipments_barcode_idx (envioecom_barcode),
      KEY order_shipments_shipment_id_idx (envioecom_shipment_id),
      KEY order_shipments_external_order_idx (envioecom_external_order_number)
    )
  `);
}

async function ensureOrderShipmentSuperfreteColumns(databaseName: string): Promise<void> {
  if (!(await tableExists("order_shipments", databaseName))) return;
  const definitions = [
    { name: "superfrete_order_id", sql: "ALTER TABLE order_shipments ADD COLUMN superfrete_order_id VARCHAR(64) NULL" },
    { name: "superfrete_status", sql: "ALTER TABLE order_shipments ADD COLUMN superfrete_status VARCHAR(32) NULL" },
    { name: "superfrete_tracking", sql: "ALTER TABLE order_shipments ADD COLUMN superfrete_tracking VARCHAR(64) NULL" },
    { name: "superfrete_label_url", sql: "ALTER TABLE order_shipments ADD COLUMN superfrete_label_url MEDIUMTEXT NULL" },
    { name: "superfrete_freight_cost", sql: "ALTER TABLE order_shipments ADD COLUMN superfrete_freight_cost DECIMAL(10,2) NULL" },
    { name: "superfrete_service_id", sql: "ALTER TABLE order_shipments ADD COLUMN superfrete_service_id INT NULL" },
    { name: "superfrete_account_id", sql: "ALTER TABLE order_shipments ADD COLUMN superfrete_account_id VARCHAR(64) NULL" },
    { name: "shipping_forecast_date", sql: "ALTER TABLE order_shipments ADD COLUMN shipping_forecast_date VARCHAR(10) NULL" },
    { name: "manual_tracking_code", sql: "ALTER TABLE order_shipments ADD COLUMN manual_tracking_code VARCHAR(64) NULL" },
    { name: "label_debit_waived", sql: "ALTER TABLE order_shipments ADD COLUMN label_debit_waived TINYINT(1) NOT NULL DEFAULT 0" },
    { name: "shopee_route_sent_at", sql: "ALTER TABLE order_shipments ADD COLUMN shopee_route_sent_at TIMESTAMP NULL" },
  ];
  for (const definition of definitions) {
    if (!(await columnExists("order_shipments", definition.name, databaseName))) {
      await pool.query(definition.sql);
    }
  }
}

async function ensureOrderActivityTable(databaseName: string): Promise<void> {
  if (!(await tableExists("order_activity", databaseName))) {
    await pool.query(`
      CREATE TABLE order_activity (
        id INT NOT NULL PRIMARY KEY AUTO_INCREMENT,
        order_id VARCHAR(255) NOT NULL,
        type VARCHAR(64) NOT NULL,
        label VARCHAR(255) NOT NULL,
        actor_type VARCHAR(32) NOT NULL DEFAULT 'system',
        actor_name VARCHAR(255) NULL,
        detail TEXT NULL,
        meta JSON NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY order_activity_order_id_created_idx (order_id, created_at)
      )
    `);
    return;
  }

  if (!(await columnExists("order_activity", "meta", databaseName))) {
    await pool.query("ALTER TABLE order_activity ADD COLUMN meta JSON NULL");
  }
}

async function ensureSupplierPurchaseTables(databaseName: string): Promise<void> {
  if (!(await tableExists("suppliers", databaseName))) {
    await pool.query(`
      CREATE TABLE suppliers (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        note TEXT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY suppliers_name_idx (name)
      )
    `);
  }
  if (!(await tableExists("supplier_purchases", databaseName))) {
    await pool.query(`
      CREATE TABLE supplier_purchases (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        supplier_id VARCHAR(255) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'draft',
        inventory_pool VARCHAR(16) NULL,
        expense_id VARCHAR(255) NULL,
        total_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
        note TEXT NULL,
        ordered_at TIMESTAMP NULL,
        completed_at TIMESTAMP NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY supplier_purchases_supplier_id_idx (supplier_id),
        KEY supplier_purchases_status_idx (status)
      )
    `);
  }
  if (!(await tableExists("supplier_purchase_items", databaseName))) {
    await pool.query(`
      CREATE TABLE supplier_purchase_items (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        purchase_id VARCHAR(255) NOT NULL,
        product_id VARCHAR(255) NOT NULL,
        product_name VARCHAR(255) NOT NULL,
        quantity INT NOT NULL,
        cost_price DECIMAL(10,2) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY supplier_purchase_items_purchase_id_idx (purchase_id),
        KEY supplier_purchase_items_product_id_idx (product_id)
      )
    `);
  }
}

async function ensureProductCostHistoryTable(databaseName: string): Promise<void> {
  if (await tableExists("product_cost_history", databaseName)) return;

  await pool.query(`
    CREATE TABLE product_cost_history (
      id INT NOT NULL PRIMARY KEY AUTO_INCREMENT,
      product_id VARCHAR(255) NOT NULL,
      cost_price DECIMAL(10,2) NOT NULL,
      changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY product_cost_history_product_id_idx (product_id)
    )
  `);
}

async function ensureMarketingExpensesTable(databaseName: string): Promise<void> {
  if (await tableExists("marketing_expenses", databaseName)) return;

  await pool.query(`
    CREATE TABLE marketing_expenses (
      id VARCHAR(255) NOT NULL PRIMARY KEY,
      seller_code VARCHAR(255) NULL,
      expense_type VARCHAR(64) NOT NULL DEFAULT 'marketing',
      status VARCHAR(32) NOT NULL DEFAULT 'open',
      reference_order_id VARCHAR(255) NULL,
      reference_reshipment_id VARCHAR(255) NULL,
      expense_date TIMESTAMP NOT NULL,
      expense_start_date TIMESTAMP NULL,
      expense_end_date TIMESTAMP NULL,
      channel VARCHAR(255) NOT NULL,
      amount DECIMAL(10,2) NOT NULL,
      note TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY marketing_expenses_expense_date_idx (expense_date),
      KEY marketing_expenses_expense_start_date_idx (expense_start_date),
      KEY marketing_expenses_expense_end_date_idx (expense_end_date),
      KEY marketing_expenses_seller_code_idx (seller_code),
      KEY marketing_expenses_expense_type_idx (expense_type),
      KEY marketing_expenses_status_idx (status),
      KEY marketing_expenses_reference_order_id_idx (reference_order_id),
      KEY marketing_expenses_reference_reshipment_id_idx (reference_reshipment_id)
    )
  `);

  return;
}

async function ensureMarketingExpensesColumns(databaseName: string): Promise<void> {
  if (!(await tableExists("marketing_expenses", databaseName))) return;

  const definitions = [
    { name: "expense_start_date", sql: "ALTER TABLE marketing_expenses ADD COLUMN expense_start_date TIMESTAMP NULL AFTER expense_date" },
    { name: "expense_end_date", sql: "ALTER TABLE marketing_expenses ADD COLUMN expense_end_date TIMESTAMP NULL AFTER expense_start_date" },
    { name: "expense_type", sql: "ALTER TABLE marketing_expenses ADD COLUMN expense_type VARCHAR(64) NOT NULL DEFAULT 'marketing' AFTER seller_code" },
    { name: "status", sql: "ALTER TABLE marketing_expenses ADD COLUMN status VARCHAR(32) NOT NULL DEFAULT 'open' AFTER expense_type" },
    { name: "reference_order_id", sql: "ALTER TABLE marketing_expenses ADD COLUMN reference_order_id VARCHAR(255) NULL AFTER status" },
    { name: "reference_reshipment_id", sql: "ALTER TABLE marketing_expenses ADD COLUMN reference_reshipment_id VARCHAR(255) NULL AFTER reference_order_id" },
    { name: "updated_at", sql: "ALTER TABLE marketing_expenses ADD COLUMN updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP AFTER created_at" },
  ];

  for (const definition of definitions) {
    if (!(await columnExists("marketing_expenses", definition.name, databaseName))) {
      await pool.query(definition.sql);
    }
  }

  const indexes = [
    { name: "marketing_expenses_expense_type_idx", sql: "ALTER TABLE marketing_expenses ADD KEY marketing_expenses_expense_type_idx (expense_type)" },
    { name: "marketing_expenses_status_idx", sql: "ALTER TABLE marketing_expenses ADD KEY marketing_expenses_status_idx (status)" },
    { name: "marketing_expenses_reference_order_id_idx", sql: "ALTER TABLE marketing_expenses ADD KEY marketing_expenses_reference_order_id_idx (reference_order_id)" },
    { name: "marketing_expenses_reference_reshipment_id_idx", sql: "ALTER TABLE marketing_expenses ADD KEY marketing_expenses_reference_reshipment_id_idx (reference_reshipment_id)" },
  ];

  for (const index of indexes) {
    if (!(await indexExists("marketing_expenses", index.name, databaseName))) {
      try {
        await pool.query(index.sql);
      } catch {
        // Ignore index creation races in startup.
      }
    }
  }
}

async function ensureStoreCreditTables(databaseName: string): Promise<void> {
  if (!(await tableExists("customer_store_credits", databaseName))) {
    await pool.query(`
      CREATE TABLE customer_store_credits (
        user_id VARCHAR(255) NOT NULL PRIMARY KEY,
        balance DECIMAL(10,2) NOT NULL DEFAULT 0.00,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);
    console.log("[RuntimeSchema] Created table customer_store_credits");
  }
  if (!(await tableExists("customer_store_credit_ledger", databaseName))) {
    await pool.query(`
      CREATE TABLE customer_store_credit_ledger (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL,
        amount DECIMAL(10,2) NOT NULL,
        type VARCHAR(32) NOT NULL,
        order_id VARCHAR(255) NULL,
        note VARCHAR(255) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY store_credit_ledger_type_order_unique (type, order_id),
        KEY store_credit_ledger_user_id_idx (user_id)
      )
    `);
    console.log("[RuntimeSchema] Created table customer_store_credit_ledger");
  }
}

async function ensureCustomerSubscriptionsTable(databaseName: string): Promise<void> {
  if (await tableExists("customer_subscriptions", databaseName)) return;
  await pool.query(`
    CREATE TABLE customer_subscriptions (
      id VARCHAR(255) NOT NULL PRIMARY KEY,
      user_id VARCHAR(255) NOT NULL,
      amount DECIMAL(10,2) NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'pending',
      transaction_id VARCHAR(255) NULL,
      pix_code TEXT NULL,
      pix_base64 MEDIUMTEXT NULL,
      expires_at TIMESTAMP NULL,
      period_end TIMESTAMP NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY customer_subscriptions_user_id_idx (user_id),
      KEY customer_subscriptions_transaction_id_idx (transaction_id)
    )
  `);
  console.log("[RuntimeSchema] Created table customer_subscriptions");
}

async function ensureMotoboyPriceProposalsTable(databaseName: string): Promise<void> {
  if (await tableExists(databaseName, "motoboy_price_proposals")) return;
  try {
    await pool.execute(`
    CREATE TABLE IF NOT EXISTS \`motoboy_price_proposals\` (
      \`id\` VARCHAR(255) NOT NULL PRIMARY KEY,
      \`kind\` VARCHAR(64) NOT NULL,
      \`target_id\` VARCHAR(255) NULL,
      \`payload\` TEXT NOT NULL,
      \`status\` VARCHAR(32) NOT NULL DEFAULT 'pending',
      \`note\` TEXT NULL,
      \`review_note\` TEXT NULL,
      \`created_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      \`reviewed_at\` TIMESTAMP NULL,
      \`reviewed_by\` VARCHAR(255) NULL,
      INDEX \`idx_motoboy_proposals_status\` (\`status\`),
      INDEX \`idx_motoboy_proposals_created\` (\`created_at\`)
    )
  `);
    console.log("[RuntimeSchema] Created table motoboy_price_proposals");
  } catch (err) {
    const code = String((err as { code?: string })?.code || "");
    if (code === "ER_TABLE_EXISTS_ERROR") return;
    throw err;
  }
}

async function ensureWhatsappSupportSessionsTable(databaseName: string): Promise<void> {
  if (!(await tableExists("whatsapp_support_sessions", databaseName))) {
    await pool.query(`
      CREATE TABLE whatsapp_support_sessions (
        phone VARCHAR(20) NOT NULL PRIMARY KEY,
        step VARCHAR(32) NOT NULL,
        problem VARCHAR(32) NULL,
        pending_order INT NULL,
        nudge_count INT NOT NULL DEFAULT 0,
        last_nudge_at TIMESTAMP NULL,
        last_cpf_prompt_at TIMESTAMP NULL,
        last_unknown_prompt_at TIMESTAMP NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }
  if (!(await columnExists("whatsapp_support_sessions", "pending_order", databaseName))) {
    await pool.query(`ALTER TABLE whatsapp_support_sessions ADD COLUMN pending_order INT NULL`);
  }
  if (!(await columnExists("whatsapp_support_sessions", "nudge_count", databaseName))) {
    await pool.query(`ALTER TABLE whatsapp_support_sessions ADD COLUMN nudge_count INT NOT NULL DEFAULT 0`);
  }
  if (!(await columnExists("whatsapp_support_sessions", "last_nudge_at", databaseName))) {
    await pool.query(`ALTER TABLE whatsapp_support_sessions ADD COLUMN last_nudge_at TIMESTAMP NULL`);
  }
  if (!(await columnExists("whatsapp_support_sessions", "last_cpf_prompt_at", databaseName))) {
    await pool.query(`ALTER TABLE whatsapp_support_sessions ADD COLUMN last_cpf_prompt_at TIMESTAMP NULL`);
  }
  if (!(await columnExists("whatsapp_support_sessions", "last_unknown_prompt_at", databaseName))) {
    await pool.query(`ALTER TABLE whatsapp_support_sessions ADD COLUMN last_unknown_prompt_at TIMESTAMP NULL`);
  }
}

async function ensureWhatsappSupportExamplesTable(databaseName: string): Promise<void> {
  if (await tableExists("whatsapp_support_examples", databaseName)) return;
  await pool.query(`
    CREATE TABLE whatsapp_support_examples (
      source_message_id VARCHAR(128) NOT NULL PRIMARY KEY,
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

async function ensureWhatsappGroupModerationTable(databaseName: string): Promise<void> {
  if (await tableExists("whatsapp_group_moderation_log", databaseName)) return;
  await pool.query(`
    CREATE TABLE whatsapp_group_moderation_log (
      message_id VARCHAR(160) NOT NULL PRIMARY KEY,
      group_id VARCHAR(64) NOT NULL,
      group_name VARCHAR(128) NULL,
      participant_phone VARCHAR(32) NOT NULL,
      reason VARCHAR(32) NOT NULL,
      snippet VARCHAR(280) NOT NULL,
      action VARCHAR(64) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

async function ensureWhatsappGroupCampaignTables(databaseName: string): Promise<void> {
  if (!(await tableExists("whatsapp_group_custom_posts", databaseName))) {
    await pool.query(`
      CREATE TABLE whatsapp_group_custom_posts (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        image_url TEXT NOT NULL,
        caption TEXT NULL,
        link_url VARCHAR(500) NOT NULL,
        scheduled_at VARCHAR(16) NOT NULL,
        schedule_mode VARCHAR(16) NOT NULL DEFAULT 'once',
        schedule_times TEXT NULL,
        interval_hours INT NULL,
        duration_days INT NULL,
        active TINYINT(1) NOT NULL DEFAULT 1,
        target_chats TEXT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }
  if (await tableExists("whatsapp_group_custom_posts", databaseName) && !(await columnExists("whatsapp_group_custom_posts", "caption", databaseName))) {
    await pool.query("ALTER TABLE whatsapp_group_custom_posts ADD COLUMN caption TEXT NULL");
  }
  if (await tableExists("whatsapp_group_custom_posts", databaseName) && !(await columnExists("whatsapp_group_custom_posts", "schedule_mode", databaseName))) {
    await pool.query("ALTER TABLE whatsapp_group_custom_posts ADD COLUMN schedule_mode VARCHAR(16) NOT NULL DEFAULT 'once'");
  }
  if (await tableExists("whatsapp_group_custom_posts", databaseName) && !(await columnExists("whatsapp_group_custom_posts", "schedule_times", databaseName))) {
    await pool.query("ALTER TABLE whatsapp_group_custom_posts ADD COLUMN schedule_times TEXT NULL");
  }
  if (await tableExists("whatsapp_group_custom_posts", databaseName) && !(await columnExists("whatsapp_group_custom_posts", "interval_hours", databaseName))) {
    await pool.query("ALTER TABLE whatsapp_group_custom_posts ADD COLUMN interval_hours INT NULL");
  }
  if (await tableExists("whatsapp_group_custom_posts", databaseName) && !(await columnExists("whatsapp_group_custom_posts", "duration_days", databaseName))) {
    await pool.query("ALTER TABLE whatsapp_group_custom_posts ADD COLUMN duration_days INT NULL");
  }
  if (await tableExists("whatsapp_group_custom_posts", databaseName) && !(await columnExists("whatsapp_group_custom_posts", "active", databaseName))) {
    await pool.query("ALTER TABLE whatsapp_group_custom_posts ADD COLUMN active TINYINT(1) NOT NULL DEFAULT 1");
  }
  if (await tableExists("whatsapp_group_custom_posts", databaseName) && !(await columnExists("whatsapp_group_custom_posts", "target_chats", databaseName))) {
    await pool.query("ALTER TABLE whatsapp_group_custom_posts ADD COLUMN target_chats TEXT NULL");
  }
  const { ensureCustomGroupReminder } = await import("./lib/custom-group-reminder");
  await ensureCustomGroupReminder();
  if (!(await tableExists("whatsapp_group_send_log", databaseName))) {
    await pool.query(`
      CREATE TABLE whatsapp_group_send_log (
        id VARCHAR(191) NOT NULL PRIMARY KEY,
        sent_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }
}

async function ensureFlashOfferTables(databaseName: string): Promise<void> {
  if (!(await tableExists("flash_campaigns", databaseName))) {
    await pool.query(`
      CREATE TABLE flash_campaigns (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 0,
        slot_limit INT NOT NULL DEFAULT 5,
        chance INT NOT NULL DEFAULT 25,
        repeat_after_hours INT NOT NULL DEFAULT 0,
        start_hour INT NULL,
        end_hour INT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }
  if (
    await tableExists("flash_campaigns", databaseName)
    && !(await columnExists("flash_campaigns", "repeat_after_hours", databaseName))
  ) {
    await pool.query(`ALTER TABLE flash_campaigns ADD COLUMN repeat_after_hours INT NOT NULL DEFAULT 0`);
  }
  if (
    await tableExists("flash_campaigns", databaseName)
    && !(await columnExists("flash_campaigns", "sort_order", databaseName))
  ) {
    await pool.query(`ALTER TABLE flash_campaigns ADD COLUMN sort_order INT NOT NULL DEFAULT 0`);
  }
  if (!(await tableExists("flash_campaign_items", databaseName))) {
    await pool.query(`
      CREATE TABLE flash_campaign_items (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        campaign_id VARCHAR(64) NOT NULL,
        product_id VARCHAR(255) NOT NULL,
        flash_price DECIMAL(10,2) NOT NULL,
        always_show TINYINT(1) NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY flash_campaign_items_product_uq (campaign_id, product_id)
      )
    `);
  }
  if (
    await tableExists("flash_campaign_items", databaseName)
    && !(await columnExists("flash_campaign_items", "always_show", databaseName))
  ) {
    await pool.query(`ALTER TABLE flash_campaign_items ADD COLUMN always_show TINYINT(1) NOT NULL DEFAULT 0`);
  }
  if (!(await tableExists("flash_visits", databaseName))) {
    await pool.query(`
      CREATE TABLE flash_visits (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        campaign_id VARCHAR(64) NOT NULL,
        visitor_id VARCHAR(80) NOT NULL,
        user_id VARCHAR(255) NULL,
        ip_hash VARCHAR(64) NOT NULL,
        result VARCHAR(16) NOT NULL,
        visited_on VARCHAR(10) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY flash_visits_campaign_visitor_uq (campaign_id, visitor_id),
        KEY flash_visits_campaign_day_ip_idx (campaign_id, visited_on, ip_hash)
      )
    `);
  }
  if (!(await tableExists("flash_reservations", databaseName))) {
    await pool.query(`
      CREATE TABLE flash_reservations (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        campaign_id VARCHAR(64) NOT NULL,
        visitor_id VARCHAR(80) NOT NULL,
        user_id VARCHAR(255) NULL,
        product_id VARCHAR(255) NOT NULL,
        flash_price DECIMAL(10,2) NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'active',
        order_id VARCHAR(255) NULL,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY flash_reservations_campaign_status_idx (campaign_id, status)
      )
    `);
  }
}

async function ensureAdminImagesTable(databaseName: string): Promise<void> {
  if (await tableExists("admin_images", databaseName)) return;
  await pool.query(`
    CREATE TABLE admin_images (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      image_url TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

async function ensureWhatsappOutboundQueueTable(databaseName: string): Promise<void> {
  if (await tableExists("whatsapp_outbound_queue", databaseName)) return;
  await pool.query(`
    CREATE TABLE whatsapp_outbound_queue (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      instance VARCHAR(16) NOT NULL,
      phone VARCHAR(64) NOT NULL,
      kind VARCHAR(16) NOT NULL,
      message TEXT NULL,
      caption TEXT NULL,
      image TEXT NULL,
      option_list TEXT NULL,
      origin VARCHAR(40) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'pending',
      attempts INT NOT NULL DEFAULT 0,
      last_error VARCHAR(400) NULL,
      next_attempt_at TIMESTAMP NULL DEFAULT NULL,
      sent_at TIMESTAMP NULL DEFAULT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY whatsapp_outbound_queue_instance_status (instance, status, created_at),
      KEY whatsapp_outbound_queue_instance_sent (instance, sent_at)
    )
  `);
  console.log("[RuntimeSchema] Created table whatsapp_outbound_queue");
}

async function ensureCellTechAlertsTable(databaseName: string): Promise<void> {
  if (await tableExists("cell_tech_alerts", databaseName)) return;
  await pool.query(`
    CREATE TABLE cell_tech_alerts (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      kind VARCHAR(16) NOT NULL,
      os_id VARCHAR(64) NOT NULL DEFAULT '',
      period_key VARCHAR(16) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY cell_tech_alerts_kind_os_period (kind, os_id, period_key)
    )
  `);
  console.log("[RuntimeSchema] Created table cell_tech_alerts");
}

async function ensureCellTechSituationStateTable(databaseName: string): Promise<void> {
  if (await tableExists("cell_tech_situation_state", databaseName)) return;
  await pool.query(`
    CREATE TABLE cell_tech_situation_state (
      os_id VARCHAR(64) NOT NULL PRIMARY KEY,
      situation_key VARCHAR(120) NOT NULL,
      since_day VARCHAR(10) NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  console.log("[RuntimeSchema] Created table cell_tech_situation_state");
}

async function ensureCheckoutDraftsTable(databaseName: string): Promise<void> {
  if (await tableExists("checkout_drafts", databaseName)) return;
  await pool.query(`
    CREATE TABLE checkout_drafts (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      client_name VARCHAR(255) NOT NULL,
      client_email VARCHAR(255) NOT NULL,
      client_phone VARCHAR(255) NOT NULL,
      address_cep VARCHAR(32) NULL,
      address_street VARCHAR(255) NULL,
      address_number VARCHAR(64) NULL,
      address_complement VARCHAR(255) NULL,
      address_neighborhood VARCHAR(255) NULL,
      address_city VARCHAR(255) NULL,
      address_state VARCHAR(8) NULL,
      products JSON NOT NULL,
      subtotal DECIMAL(10,2) NOT NULL,
      total DECIMAL(10,2) NOT NULL,
      completed_order_id VARCHAR(255) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY checkout_drafts_email_idx (client_email),
      KEY checkout_drafts_completed_idx (completed_order_id)
    )
  `);
}

async function ensureSupplierPriceTables(databaseName: string): Promise<void> {
  if (!(await tableExists("supplier_sites", databaseName))) {
    await pool.query(`
      CREATE TABLE supplier_sites (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        base_url VARCHAR(255) NOT NULL,
        parser_type VARCHAR(40) NOT NULL,
        active TINYINT(1) NOT NULL DEFAULT 1,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }
  if (!(await tableExists("supplier_product_maps", databaseName))) {
    await pool.query(`
      CREATE TABLE supplier_product_maps (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        product_id VARCHAR(255) NULL,
        display_name VARCHAR(255) NOT NULL,
        image_url VARCHAR(512) NULL,
        supplier_site_id VARCHAR(64) NOT NULL,
        external_url VARCHAR(512) NULL,
        external_sku VARCHAR(120) NULL,
        units_per_pack INT NOT NULL DEFAULT 1,
        active TINYINT(1) NOT NULL DEFAULT 1,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY supplier_product_maps_site_idx (supplier_site_id)
      )
    `);
  }
  if (!(await tableExists("supplier_price_snapshots", databaseName))) {
    await pool.query(`
      CREATE TABLE supplier_price_snapshots (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        map_id VARCHAR(64) NOT NULL,
        price_usd DECIMAL(12,2) NULL,
        local_price DECIMAL(12,2) NULL,
        local_currency VARCHAR(8) NULL,
        quantity_tiers JSON NULL,
        stock_qty INT NULL,
        availability VARCHAR(32) NULL,
        read_name VARCHAR(255) NULL,
        read_image VARCHAR(512) NULL,
        ok TINYINT(1) NOT NULL DEFAULT 0,
        error_message VARCHAR(255) NULL,
        collected_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY supplier_price_snapshots_map_idx (map_id)
      )
    `);
  }
  if (!(await tableExists("supplier_catalog_items", databaseName))) {
    await pool.query(`
      CREATE TABLE supplier_catalog_items (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        site_id VARCHAR(64) NOT NULL,
        external_url VARCHAR(512) NULL,
        sku VARCHAR(120) NULL,
        raw_name VARCHAR(255) NOT NULL,
        image_url VARCHAR(512) NULL,
        price_usd DECIMAL(12,2) NULL,
        local_price DECIMAL(12,2) NULL,
        local_currency VARCHAR(8) NULL,
        stock_qty INT NULL,
        in_stock TINYINT(1) NOT NULL DEFAULT 0,
        fingerprint VARCHAR(80) NULL,
        exclusion_reason VARCHAR(255) NULL,
        query_name VARCHAR(255) NULL,
        reject_reason VARCHAR(255) NULL,
        collected_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY supplier_catalog_items_site_idx (site_id),
        KEY supplier_catalog_items_fp_idx (fingerprint)
      )
    `);
  }
  if (!(await tableExists("supplier_equivalence_groups", databaseName))) {
    await pool.query(`
      CREATE TABLE supplier_equivalence_groups (
        fingerprint VARCHAR(80) NOT NULL PRIMARY KEY,
        display_name VARCHAR(255) NOT NULL,
        confidence DECIMAL(4,2) NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'auto',
        pinned TINYINT(1) NOT NULL DEFAULT 0,
        merged_into VARCHAR(80) NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }
  if (await tableExists("supplier_catalog_items", databaseName)) {
    if (!(await columnExists("supplier_catalog_items", "query_name", databaseName))) {
      await pool.query("ALTER TABLE supplier_catalog_items ADD COLUMN query_name VARCHAR(255) NULL");
    }
    if (!(await columnExists("supplier_catalog_items", "reject_reason", databaseName))) {
      await pool.query("ALTER TABLE supplier_catalog_items ADD COLUMN reject_reason VARCHAR(255) NULL");
    }
  }
  const { seedSupplierPrices } = await import("./lib/supplier-price-seed");
  await seedSupplierPrices();
}

async function ensurePixSecretBinding(databaseName: string): Promise<void> {
  if (!(await tableExists("pix_secret_transactions", databaseName))) {
    await pool.query(`
      CREATE TABLE pix_secret_transactions (
        transaction_id VARCHAR(255) NOT NULL PRIMARY KEY,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }
  const columns: Array<{ table: string; sql: string }> = [
    { table: "orders", sql: "ALTER TABLE orders ADD COLUMN pix_secret_bound INT NULL" },
    { table: "custom_charges", sql: "ALTER TABLE custom_charges ADD COLUMN pix_secret_bound INT NULL" },
    { table: "raffle_reservations", sql: "ALTER TABLE raffle_reservations ADD COLUMN pix_secret_bound INT NULL" },
    { table: "customer_subscriptions", sql: "ALTER TABLE customer_subscriptions ADD COLUMN pix_secret_bound INT NULL" },
  ];
  for (const column of columns) {
    if (!(await tableExists(column.table, databaseName))) continue;
    if (!(await columnExists(column.table, "pix_secret_bound", databaseName))) {
      await pool.query(column.sql);
    }
  }
  if (
    await tableExists("custom_charges", databaseName)
    && !(await columnExists("custom_charges", "order_balance_applied", databaseName))
  ) {
    await addColumnIgnoreDuplicate(
      "ALTER TABLE custom_charges ADD COLUMN order_balance_applied TINYINT(1) NOT NULL DEFAULT 0",
    );
  }
}

export async function ensureRuntimeSchema(): Promise<void> {
  try {
    const databaseName = getDatabaseName();
    if (!databaseName) {
      console.warn("[RuntimeSchema] DATABASE_URL has no database name. Skipping runtime schema sync.");
      return;
    }

    await ensureOrdersColumns(databaseName);
    await ensureProductsColumns(databaseName);
    await ensureProductStockReservationsTable(databaseName);
    await ensureSellersColumns(databaseName);
    await ensureSellerLinkAliasesTable(databaseName);
    await ensureSellerShortLinksTable(databaseName);
    await ensureAdminUserPermissionsTable(databaseName);
    await ensureCouponsColumns(databaseName);
    await ensureOrderBumpsColumns(databaseName);
    await ensureCustomerUsersTable(databaseName);
    await ensureCustomerPasswordResetsTable(databaseName);
    await ensureOrderDeliveryCorrectionsTable(databaseName);
    await ensureAffiliatesTables(databaseName);
    await ensureRaffleTables(databaseName);
    await ensureSupportTicketsTable(databaseName);
    await ensureReshipmentsTable(databaseName);
    await ensureInventoryTables(databaseName);
    await ensureManualReshipmentsTable(databaseName);
    await ensureManualReturnItemsTable(databaseName);
    await ensureProductCostHistoryTable(databaseName);
    await ensureOrderActivityTable(databaseName);
    await ensureOrderShipmentsTable(databaseName);
    await ensureCarrierLossIncidentsTable(databaseName);
    await ensureOrderShipmentSuperfreteColumns(databaseName);
    await ensureMarketingExpensesTable(databaseName);
    await ensureMarketingExpensesColumns(databaseName);
    await ensureSupplierPurchaseTables(databaseName);
    await ensureSellerCommissionBatchesTable(databaseName);
    await ensureMotoboyPriceProposalsTable(databaseName);
    await ensureStoreCreditTables(databaseName);
    await ensureCustomerSubscriptionsTable(databaseName);
    await ensureCheckoutDraftsTable(databaseName);
    await ensureWhatsappSupportSessionsTable(databaseName);
    await ensureWhatsappSupportExamplesTable(databaseName);
    await ensureWhatsappGroupCampaignTables(databaseName);
    await ensureWhatsappGroupModerationTable(databaseName);
    await ensureAdminImagesTable(databaseName);
    await ensureFlashOfferTables(databaseName);
    await ensureCellTechAlertsTable(databaseName);
    await ensureWhatsappOutboundQueueTable(databaseName);
    await ensureCellTechSituationStateTable(databaseName);
    await ensurePixSecretBinding(databaseName);
    await ensureSupplierPriceTables(databaseName);
    // Nunca lança: falha só deixa o casamento com extrato desligado.
    await ensureStatementLineClaimsTable({
      query: (sqlText, params) => pool.query(sqlText, params),
      tableExists: (tableName) => tableExists(tableName, databaseName),
    });
    // Nunca lança: sem a tabela, comprovante de pedido da Ka fica só no log.
    await ensureExternalProofOrdersTable({
      query: (sqlText, params) => pool.query(sqlText, params),
      tableExists: (tableName) => tableExists(tableName, databaseName),
    });

    console.log("[RuntimeSchema] Schema sync completed.");
  } catch (error) {
    console.error("[RuntimeSchema] Schema sync failed:", error);
  }
}