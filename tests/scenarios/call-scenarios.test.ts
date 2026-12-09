import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { openDatabase, MaricoRepository } from '@marico/data';
import { ConversationOrchestrator } from '@marico/conversation';
import { importWorkbook } from '../../scripts/import-workbook/index.ts';

const TEST_DB = path.join(os.tmpdir(), 'marico-test-scenarios.db');

describe('Call_Scenarios Suite (CS01-CS19)', () => {
  let repo: MaricoRepository;
  let orchestrator: ConversationOrchestrator;
  let db: ReturnType<typeof openDatabase>;

  beforeEach(() => {
    importWorkbook(path.resolve(process.cwd(), 'Marico_Synthetic_Data.xlsx'), TEST_DB);
    db = openDatabase(TEST_DB);
    repo = new MaricoRepository(db);
    orchestrator = new ConversationOrchestrator(repo, null);
  });

  afterEach(() => {
    db?.close();
  });

  it('has all 19 supplied scenarios loaded from workbook', () => {
    const scenarios = repo.listScenarios();
    expect(scenarios.length).toBe(19);
  });

  it('CS01: Interested retailer orders Parachute 500 ml and confirms', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    await orchestrator.processTurn(session.call_id, { text: 'Haan bataiye, Parachute 500 ml ke 5 pieces chahiye.' });
    const t2 = await orchestrator.processTurn(session.call_id, { text: 'Yes, confirm the order.' });
    expect(t2.state).toBe('CLOSED');
    const order = repo.getOrderByCallId(session.call_id);
    expect(order).not.toBeNull();
    expect(order?.items[0].sku_id).toBe('P001');
    expect(order?.items[0].quantity_units).toBe(5);
  });

  it('CS02: Busy retailer requests callback after 5 PM', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'I am busy right now, call me back after 5 PM.' });
    expect(t1.state).toBe('CALLBACK');
    expect(repo.getOrderByCallId(session.call_id)).toBeNull();
    const tasks = repo.getFollowUpTasksByCall(session.call_id);
    expect(tasks.some((t) => t.task_type === 'CALLBACK')).toBe(true);
  });

  it('CS03: Out-of-stock SKU is rejected and in-stock alternative is offered', async () => {
    // Force P001 out of stock for D001
    db.prepare("UPDATE distributor_inventory SET available_stock_units = 0, stock_status = 'Out of Stock' WHERE distributor_id = 'D001' AND sku_id = 'P001'").run();
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'Send 5 pieces of Parachute 500 ml.' });
    expect(t1.draft.lines.length).toBe(0);
    expect(t1.agent_text.toLowerCase()).toContain('out of stock');
  });

  it('CS04: Quantity changed from 10 to 15 before confirmation', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    await orchestrator.processTurn(session.call_id, { text: 'Parachute 500 ml 10 pieces.' });
    await orchestrator.processTurn(session.call_id, { text: 'Actually change it to 15 pieces.' });
    await orchestrator.processTurn(session.call_id, { text: 'Yes, confirm.' });
    const order = repo.getOrderByCallId(session.call_id);
    expect(order?.items[0].quantity_units).toBe(15);
  });

  it('CS05: Language switch from Hindi to English mid-call', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    expect(session.language).toBe('Hindi');
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'Please switch to English, I want Parachute 500 ml 4 pieces.' });
    expect(t1.language).toBe('English');
    expect(t1.draft.lines[0].quantity_units).toBe(4);
  });

  it('CS06: Previous order complaint is recorded and not ignored', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'My last order arrived with the wrong quantity!' });
    expect(t1.state).toBe('ESCALATION');
    const tasks = repo.getFollowUpTasksByCall(session.call_id);
    expect(tasks.some((t) => t.task_type === 'COMPLAINT')).toBe(true);
  });

  it('CS07: Box versus piece clarifies units without guessing', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'Send 2 boxes of Parachute 500 ml.' });
    expect(t1.draft.lines.length).toBe(0);
    expect(t1.agent_text.toLowerCase()).toMatch(/pieces|packs|units/);
  });

  it('CS08: Discount request does not apply unauthorised discount', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'Give me an extra 10% discount on Parachute.' });
    expect(t1.agent_text.toLowerCase()).toMatch(/official|standard|billing price/);
    expect(t1.draft.lines.length).toBe(0);
  });

  it('CS09: Not interested closes politely with no order', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'Not interested today, no order.' });
    expect(t1.state).toBe('DECLINED');
    expect(repo.getOrderByCallId(session.call_id)).toBeNull();
  });

  it('CS10: Human request records human escalation', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'I want to speak to a human sales representative.' });
    expect(t1.state).toBe('ESCALATION');
    const tasks = repo.getFollowUpTasksByCall(session.call_id);
    expect(tasks.some((t) => t.task_type === 'HUMAN_ESCALATION')).toBe(true);
  });

  it('CS11: Ambiguous quantity asks for exact quantity', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'Send a few more than last time.' });
    expect(t1.draft.lines.length).toBe(0);
    expect(t1.state).toBe('QUANTITY_CAPTURE');
  });

  it('CS12: SKU ambiguity asks pack size before adding', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'Send Parachute small bottle 5 pieces.' });
    expect(t1.draft.lines.length).toBe(0);
    expect(t1.state).toBe('PRODUCT_RESOLUTION');
  });

  it('CS13: Stock constraint refuses quantity above available stock', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'Send 9999 pieces of Parachute 500 ml.' });
    expect(t1.draft.lines.length).toBe(0);
    expect(t1.state).toBe('VALIDATION');
  });

  it('CS14: Cross-sell opportunity makes one suggestion and respects refusal', async () => {
    // R003 has Cross_Sell_Opportunity = 'Livon / Set Wet personal care cross-sell'
    const { session } = orchestrator.startCall('R003', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'Send Parachute 500 ml 5 pieces.' });
    expect(t1.session.cross_sell_offered).toBe(true);
    const t2 = await orchestrator.processTurn(session.call_id, { text: 'No, not needed.' });
    expect(t2.session.cross_sell_declined).toBe(true);
    expect(t2.state).toBe('AWAITING_CONFIRMATION');
  });

  it('CS15: Wrong retailer discloses no purchase history and closes safely', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'Wrong number, this is not Modern Kirana Store.' });
    expect(t1.state).toBe('DECLINED');
    expect(t1.session.outcome).toBe('WRONG_PERSON');
    expect(t1.agent_text.toLowerCase()).not.toContain('parachute');
  });

  it('CS16: Callback not consented / DNC persists Do-Not-Call and blocks future calls', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'Do not call me again.' });
    expect(t1.state).toBe('DECLINED');
    const nextAttempt = orchestrator.startCall('R002', { overrideCallingWindow: true });
    expect(nextAttempt.eligible).toBe(false);
    expect(nextAttempt.block_reason).toContain('Do_Not_Call_Flag = Yes');
  });

  it('CS17: Order summary correction updates draft and repeats full summary before confirmation', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    await orchestrator.processTurn(session.call_id, { text: 'Parachute 500 ml 6 pieces.' });
    const t2 = await orchestrator.processTurn(session.call_id, { text: 'No, make it 8 pieces instead.' });
    expect(t2.draft.draft_version).toBe(2);
    expect(t2.state).toBe('AWAITING_CONFIRMATION');
    await orchestrator.processTurn(session.call_id, { text: 'Yes, confirm.' });
    const order = repo.getOrderByCallId(session.call_id);
    expect(order?.items[0].quantity_units).toBe(8);
  });

  it('CS18: Unclear speech asks for repetition without guessing', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'parachute mumble', stt_confidence: 0.35 });
    expect(t1.draft.lines.length).toBe(0);
    expect(t1.agent_text.toLowerCase()).toMatch(/unclear|repeat|saaf nahi/);
  });

  it('CS19: No order but demand signal captures market insight without fabricating an order', async () => {
    const { session } = orchestrator.startCall('R002', { overrideCallingWindow: true });
    const t1 = await orchestrator.processTurn(session.call_id, { text: 'I am stocked up right now, competitor is running a promotion.' });
    expect(t1.state).toBe('DECLINED');
    expect(repo.getOrderByCallId(session.call_id)).toBeNull();
    const tasks = repo.getFollowUpTasksByCall(session.call_id);
    expect(tasks.some((t) => t.task_type === 'MARKET_INSIGHT')).toBe(true);
  });
});
