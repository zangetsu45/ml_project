import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { openDatabase, MaricoRepository } from '@marico/data';
import { importWorkbook } from '../../scripts/import-workbook/index.ts';

const TEST_DB = path.join(os.tmpdir(), 'marico-test-unit.db');

describe('Deterministic Business Rules & Data Integrity', () => {
  let repo: MaricoRepository;
  let db: ReturnType<typeof openDatabase>;

  beforeEach(() => {
    importWorkbook(path.resolve(process.cwd(), 'Marico_Synthetic_Data.xlsx'), TEST_DB);
    db = openDatabase(TEST_DB);
    repo = new MaricoRepository(db);
  });

  afterEach(() => {
    db?.close();
  });

  it('blocks retailers with Do_Not_Call_Flag = Yes even when calling window override is true', () => {
    // R001 has Do_Not_Call_Flag = Yes in Marico_Synthetic_Data.xlsx
    const check = repo.canStartCall('R001', { overrideCallingWindow: true });
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe('DO_NOT_CALL');

    const session = repo.createCallSession('R001', { overrideCallingWindow: true });
    expect(session.eligible).toBe(false);
    expect(session.session.status).toBe('BLOCKED');
    expect(session.session.state).toBe('BLOCKED');
  });

  it('checks inventory strictly against the retailer mapped distributor', () => {
    const ctx = repo.getRetailerContext('R002')!;
    const inv = repo.checkInventory('R002', 'P001');
    expect(inv.found).toBe(true);
    expect(inv.distributor_id).toBe(ctx.retailer.distributor_id);
    expect(inv.is_snapshot).toBe(true);
  });

  it('uses Distributor_Billing_Price_INR (not MRP) and rejects quantities exceeding available stock', () => {
    const product = repo.getProduct('P001')!;
    expect(product.distributor_billing_price_inr).toBe(176);
    expect(product.mrp_inr).toBe(220);

    const valid = repo.validateOrderLine('R002', 'P001', 5);
    expect(valid.valid).toBe(true);
    expect(valid.line?.unit_price_inr).toBe(176);
    expect(valid.line?.line_total_inr).toBe(880);

    const inv = repo.checkInventory('R002', 'P001');
    const tooMuch = repo.validateOrderLine('R002', 'P001', inv.available_stock_units + 50);
    expect(tooMuch.valid).toBe(false);
    expect(tooMuch.error_code).toBe('EXCEEDS_STOCK');
  });

  it('enforces order confirmation state invariant and invalidates read-back on draft edit', () => {
    const { session } = repo.createCallSession('R002', { overrideCallingWindow: true });
    const upd1 = repo.updateOrderDraft(session.call_id, 0, [{ sku_id: 'P001', quantity_units: 10 }]);
    expect(upd1.success).toBe(true);
    expect(upd1.draft.draft_version).toBe(1);

    // Cannot confirm without read-back and AWAITING_CONFIRMATION state
    const badConfirm = repo.confirmOrder(session.call_id, 1, 'CONF-1');
    expect(badConfirm.success).toBe(false);

    // Complete read-back and move to AWAITING_CONFIRMATION
    repo.markReadBackCompleted(session.call_id, 1);
    repo.updateCallSession(session.call_id, { state: 'ORDER_REVIEW' });
    repo.updateCallSession(session.call_id, { state: 'AWAITING_CONFIRMATION' });

    // Edit draft -> increments version to 2 and resets read_back_completed
    const upd2 = repo.updateOrderDraft(session.call_id, 1, [{ sku_id: 'P001', quantity_units: 15 }]);
    expect(upd2.success).toBe(true);
    expect(upd2.draft.draft_version).toBe(2);
    expect(upd2.draft.read_back_completed).toBe(false);

    // Old version 1 cannot be confirmed
    const staleConfirm = repo.confirmOrder(session.call_id, 1, 'CONF-OLD');
    expect(staleConfirm.success).toBe(false);

    // Must read back v2 before confirming v2
    repo.markReadBackCompleted(session.call_id, 2);
    const okConfirm = repo.confirmOrder(session.call_id, 2, 'CONF-2');
    expect(okConfirm.success).toBe(true);
    expect(okConfirm.order?.items[0].quantity_units).toBe(15);
    expect(okConfirm.order?.total_value_inr).toBe(15 * 176);
  });
});
