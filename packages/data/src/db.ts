import type { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const { DatabaseSync: NodeDatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

export function openDatabase(dbPath?: string): DatabaseSync {
  const resolvedPath = dbPath || process.env.DATABASE_PATH || path.resolve(process.cwd(), 'data/marico.db');
  if (resolvedPath !== ':memory:') {
    const dir = path.dirname(resolvedPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  const db = new NodeDatabaseSync(resolvedPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  initSchema(db);
  return db;
}

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS retailers (
      retailer_id TEXT PRIMARY KEY,
      retailer_name TEXT NOT NULL,
      city TEXT NOT NULL,
      state TEXT NOT NULL,
      preferred_language TEXT NOT NULL,
      outlet_type TEXT NOT NULL,
      retailer_segment TEXT NOT NULL,
      distributor_id TEXT NOT NULL,
      synthetic_contact_id TEXT NOT NULL,
      estimated_monthly_sales_inr REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS products (
      sku_id TEXT PRIMARY KEY,
      brand TEXT NOT NULL,
      product_name TEXT NOT NULL,
      pack_size TEXT NOT NULL,
      category TEXT NOT NULL,
      mrp_inr REAL NOT NULL,
      distributor_billing_price_inr REAL NOT NULL,
      selling_unit TEXT NOT NULL,
      moq_units INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS purchase_history (
      transaction_id TEXT PRIMARY KEY,
      retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
      sku_id TEXT NOT NULL REFERENCES products(sku_id),
      order_date TEXT NOT NULL,
      last_order_quantity_units INTEGER NOT NULL,
      previous_order_quantity_units INTEGER NOT NULL,
      average_monthly_quantity_units REAL NOT NULL,
      days_since_last_order INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS distributor_inventory (
      distributor_id TEXT NOT NULL,
      sku_id TEXT NOT NULL REFERENCES products(sku_id),
      available_stock_units INTEGER NOT NULL,
      stock_status TEXT NOT NULL,
      last_updated TEXT NOT NULL,
      PRIMARY KEY (distributor_id, sku_id)
    );

    CREATE TABLE IF NOT EXISTS retailer_preferences (
      retailer_id TEXT PRIMARY KEY REFERENCES retailers(retailer_id),
      preferred_calling_window TEXT NOT NULL,
      preferred_language TEXT NOT NULL,
      preferred_brands TEXT NOT NULL,
      purchase_frequency_days INTEGER NOT NULL,
      typical_order_value_inr REAL NOT NULL,
      cross_sell_opportunity TEXT NOT NULL,
      do_not_call_flag TEXT NOT NULL CHECK (do_not_call_flag IN ('Yes', 'No'))
    );

    CREATE TABLE IF NOT EXISTS scenario_fixtures (
      scenario_id TEXT PRIMARY KEY,
      scenario_name TEXT NOT NULL,
      retailer_statement_or_setup TEXT NOT NULL,
      expected_agent_behaviour TEXT NOT NULL,
      pass_criteria TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS call_sessions (
      call_id TEXT PRIMARY KEY,
      retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
      distributor_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'COMPLETED', 'BLOCKED')),
      state TEXT NOT NULL,
      language TEXT NOT NULL,
      identity_verified INTEGER NOT NULL DEFAULT 0,
      cross_sell_offered INTEGER NOT NULL DEFAULT 0,
      cross_sell_declined INTEGER NOT NULL DEFAULT 0,
      outcome TEXT,
      draft_version INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS call_events (
      event_id TEXT PRIMARY KEY,
      call_id TEXT NOT NULL REFERENCES call_sessions(call_id),
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS order_drafts (
      call_id TEXT PRIMARY KEY REFERENCES call_sessions(call_id),
      retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
      distributor_id TEXT NOT NULL,
      draft_version INTEGER NOT NULL DEFAULT 0,
      lines_json TEXT NOT NULL DEFAULT '[]',
      total_value_inr REAL NOT NULL DEFAULT 0,
      read_back_completed INTEGER NOT NULL DEFAULT 0,
      confirmation_event_id TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      order_id TEXT PRIMARY KEY,
      call_id TEXT NOT NULL UNIQUE REFERENCES call_sessions(call_id),
      retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
      distributor_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('CONFIRMED')),
      total_value_inr REAL NOT NULL,
      confirmed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS order_items (
      order_item_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(order_id),
      sku_id TEXT NOT NULL REFERENCES products(sku_id),
      product_name TEXT NOT NULL,
      pack_size TEXT NOT NULL,
      quantity_units INTEGER NOT NULL,
      selling_unit TEXT NOT NULL,
      unit_price_inr REAL NOT NULL,
      line_total_inr REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS follow_up_tasks (
      task_id TEXT PRIMARY KEY,
      retailer_id TEXT NOT NULL REFERENCES retailers(retailer_id),
      call_id TEXT NOT NULL REFERENCES call_sessions(call_id),
      task_type TEXT NOT NULL CHECK (task_type IN ('CALLBACK', 'COMPLAINT', 'HUMAN_ESCALATION', 'DNC_UPDATE', 'MARKET_INSIGHT')),
      scheduled_at TEXT,
      status TEXT NOT NULL CHECK (status IN ('OPEN', 'COMPLETED')),
      category TEXT,
      notes TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}
