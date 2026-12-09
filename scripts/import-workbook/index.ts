import path from 'node:path';
import fs from 'node:fs';
import XLSX from 'xlsx';
import { openDatabase } from '../../packages/data/src/db.ts';

export interface ImportReport {
  workbookPath: string;
  counts: {
    retailers: number;
    products: number;
    purchase_history: number;
    distributor_inventory: number;
    retailer_preferences: number;
    scenario_fixtures: number;
    dnc_retailers: number;
    out_of_stock_rows: number;
  };
  warnings: string[];
}

export function importWorkbook(
  workbookPath = path.resolve(process.cwd(), 'Marico_Synthetic_Data.xlsx'),
  dbPath?: string
): ImportReport {
  if (!fs.existsSync(workbookPath)) {
    throw new Error(`Workbook not found at ${workbookPath}`);
  }

  const wb = XLSX.readFile(workbookPath);
  const db = openDatabase(dbPath);
  const warnings: string[] = [];

  const getSheetRows = <T extends Record<string, unknown>>(name: string): T[] => {
    const ws = wb.Sheets[name];
    if (!ws) throw new Error(`Missing sheet: ${name}`);
    return XLSX.utils.sheet_to_json<T>(ws, { defval: '' });
  };

  const retailers = getSheetRows<Record<string, unknown>>('Retailer_Master');
  const products = getSheetRows<Record<string, unknown>>('Product_Master');
  const history = getSheetRows<Record<string, unknown>>('Purchase_History');
  const inventory = getSheetRows<Record<string, unknown>>('Distributor_Inventory');
  const preferences = getSheetRows<Record<string, unknown>>('Retailer_Preferences');
  const scenarios = getSheetRows<Record<string, unknown>>('Call_Scenarios');

  db.exec('BEGIN IMMEDIATE;');
  try {
    // Clear reference tables in FK-safe order
    db.exec('DELETE FROM order_items;');
    db.exec('DELETE FROM orders;');
    db.exec('DELETE FROM follow_up_tasks;');
    db.exec('DELETE FROM order_drafts;');
    db.exec('DELETE FROM call_events;');
    db.exec('DELETE FROM call_sessions;');
    db.exec('DELETE FROM purchase_history;');
    db.exec('DELETE FROM distributor_inventory;');
    db.exec('DELETE FROM retailer_preferences;');
    db.exec('DELETE FROM scenario_fixtures;');
    db.exec('DELETE FROM products;');
    db.exec('DELETE FROM retailers;');

    const insertRetailer = db.prepare(
      `INSERT INTO retailers (
         retailer_id, retailer_name, city, state, preferred_language,
         outlet_type, retailer_segment, distributor_id, synthetic_contact_id, estimated_monthly_sales_inr
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const r of retailers) {
      if (!r.Retailer_ID) continue;
      insertRetailer.run(
        String(r.Retailer_ID).trim(),
        String(r.Retailer_Name).trim(),
        String(r.City).trim(),
        String(r.State).trim(),
        String(r.Preferred_Language).trim(),
        String(r.Outlet_Type).trim(),
        String(r.Retailer_Segment).trim(),
        String(r.Distributor_ID).trim(),
        String(r.Synthetic_Contact_ID).trim(),
        Number(r.Estimated_Monthly_Sales_INR) || 0
      );
    }

    const insertProduct = db.prepare(
      `INSERT INTO products (
         sku_id, brand, product_name, pack_size, category,
         mrp_inr, distributor_billing_price_inr, selling_unit, moq_units
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const p of products) {
      if (!p.SKU_ID) continue;
      insertProduct.run(
        String(p.SKU_ID).trim(),
        String(p.Brand).trim(),
        String(p.Product_Name).trim(),
        String(p.Pack_Size).trim(),
        String(p.Category).trim(),
        Number(p.MRP_INR) || 0,
        Number(p.Distributor_Billing_Price_INR) || 0,
        String(p.Selling_Unit).trim(),
        Math.max(1, Number(p.MOQ_Units) || 1)
      );
    }

    const insertHistory = db.prepare(
      `INSERT INTO purchase_history (
         transaction_id, retailer_id, sku_id, order_date,
         last_order_quantity_units, previous_order_quantity_units, average_monthly_quantity_units, days_since_last_order
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const h of history) {
      if (!h.Transaction_ID) continue;
      insertHistory.run(
        String(h.Transaction_ID).trim(),
        String(h.Retailer_ID).trim(),
        String(h.SKU_ID).trim(),
        String(h.Order_Date).trim(),
        Number(h.Last_Order_Quantity_Units) || 0,
        Number(h.Previous_Order_Quantity_Units) || 0,
        Number(h.Average_Monthly_Quantity_Units) || 0,
        Number(h.Days_Since_Last_Order) || 0
      );
    }

    const insertInventory = db.prepare(
      `INSERT INTO distributor_inventory (
         distributor_id, sku_id, available_stock_units, stock_status, last_updated
       ) VALUES (?, ?, ?, ?, ?)`
    );
    for (const inv of inventory) {
      if (!inv.Distributor_ID || !inv.SKU_ID) continue;
      insertInventory.run(
        String(inv.Distributor_ID).trim(),
        String(inv.SKU_ID).trim(),
        Number(inv.Available_Stock_Units) || 0,
        String(inv.Stock_Status).trim(),
        String(inv.Last_Updated).trim()
      );
    }

    const insertPref = db.prepare(
      `INSERT INTO retailer_preferences (
         retailer_id, preferred_calling_window, preferred_language, preferred_brands,
         purchase_frequency_days, typical_order_value_inr, cross_sell_opportunity, do_not_call_flag
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const pref of preferences) {
      if (!pref.Retailer_ID) continue;
      const dnc = String(pref.Do_Not_Call_Flag).trim() === 'Yes' ? 'Yes' : 'No';
      insertPref.run(
        String(pref.Retailer_ID).trim(),
        String(pref.Preferred_Calling_Window).trim(),
        String(pref.Preferred_Language).trim(),
        String(pref.Preferred_Brands).trim(),
        Number(pref.Purchase_Frequency_Days) || 30,
        Number(pref.Typical_Order_Value_INR) || 0,
        String(pref.Cross_Sell_Opportunity).trim(),
        dnc
      );
    }

    const insertScenario = db.prepare(
      `INSERT INTO scenario_fixtures (
         scenario_id, scenario_name, retailer_statement_or_setup, expected_agent_behaviour, pass_criteria
       ) VALUES (?, ?, ?, ?, ?)`
    );
    for (const sc of scenarios) {
      if (!sc.Scenario_ID) continue;
      insertScenario.run(
        String(sc.Scenario_ID).trim(),
        String(sc.Scenario_Name).trim(),
        String(sc.Retailer_Statement_or_Setup).trim(),
        String(sc.Expected_Agent_Behaviour).trim(),
        String(sc.Pass_Criteria).trim()
      );
    }

    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  const count = (table: string) => (db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number }).c;
  const dncCount = (db.prepare("SELECT COUNT(*) as c FROM retailer_preferences WHERE do_not_call_flag = 'Yes'").get() as { c: number }).c;
  const oosCount = (db.prepare('SELECT COUNT(*) as c FROM distributor_inventory WHERE available_stock_units <= 0').get() as { c: number }).c;

  if (count('scenario_fixtures') === 19) {
    warnings.push('Workbook contains 19 populated Call_Scenarios (CS01-CS19); README notes 20. Using all 19 supplied rows.');
  }

  const report: ImportReport = {
    workbookPath,
    counts: {
      retailers: count('retailers'),
      products: count('products'),
      purchase_history: count('purchase_history'),
      distributor_inventory: count('distributor_inventory'),
      retailer_preferences: count('retailer_preferences'),
      scenario_fixtures: count('scenario_fixtures'),
      dnc_retailers: dncCount,
      out_of_stock_rows: oosCount,
    },
    warnings,
  };

  db.close();
  return report;
}

const entryArg = process.argv[1] ?? '';
if (
  import.meta.url === `file:///${entryArg.replace(/\\/g, '/')}` ||
  import.meta.url === `file://${entryArg.replace(/\\/g, '/')}` ||
  entryArg.endsWith('import-workbook\\index.ts') ||
  entryArg.endsWith('import-workbook/index.ts')
) {
  const report = importWorkbook();
  console.log('=== Marico Workbook Import Report ===');
  console.log(JSON.stringify(report, null, 2));
}
