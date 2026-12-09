import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import type {
  CallEvent,
  CallEventType,
  CallSession,
  ConversationState,
  DistributorInventoryItem,
  FollowUpTask,
  Order,
  OrderDraft,
  OrderDraftLine,
  OrderItem,
  Product,
  PurchaseHistoryItem,
  Retailer,
  RetailerPreferences,
  ScenarioFixture,
} from '@marico/domain';
import { ALLOWED_STATE_TRANSITIONS } from '@marico/domain';

function nowIso(): string {
  return new Date().toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}

function parseTimeToMinutes(hhmm: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

export function isWithinCallingWindow(windowStr: string, timeHHMM?: string): boolean {
  const parts = windowStr.split('-');
  if (parts.length !== 2) return true;
  const start = parseTimeToMinutes(parts[0]);
  const end = parseTimeToMinutes(parts[1]);
  if (start === null || end === null) return true;

  let currentMinutes: number;
  if (timeHHMM) {
    const parsed = parseTimeToMinutes(timeHHMM);
    if (parsed === null) return true;
    currentMinutes = parsed;
  } else {
    const now = new Date();
    currentMinutes = now.getHours() * 60 + now.getMinutes();
  }
  return currentMinutes >= start && currentMinutes <= end;
}

export class MaricoRepository {
  constructor(private readonly db: DatabaseSync) {}

  // --------------------------------------------------------------------------
  // Reference Queries
  // --------------------------------------------------------------------------

  listRetailers(search?: string, limit = 100): Array<Retailer & { do_not_call_flag: 'Yes' | 'No'; preferred_calling_window: string }> {
    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      return this.db
        .prepare(
          `SELECT r.*, p.do_not_call_flag, p.preferred_calling_window
           FROM retailers r
           JOIN retailer_preferences p ON p.retailer_id = r.retailer_id
           WHERE r.retailer_id LIKE ? OR r.retailer_name LIKE ? OR r.city LIKE ? OR r.preferred_language LIKE ?
           ORDER BY r.retailer_id
           LIMIT ?`
        )
        .all(q, q, q, q, limit) as unknown as Array<Retailer & { do_not_call_flag: 'Yes' | 'No'; preferred_calling_window: string }>;
    }
    return this.db
      .prepare(
        `SELECT r.*, p.do_not_call_flag, p.preferred_calling_window
         FROM retailers r
         JOIN retailer_preferences p ON p.retailer_id = r.retailer_id
         ORDER BY r.retailer_id
         LIMIT ?`
      )
      .all(limit) as unknown as Array<Retailer & { do_not_call_flag: 'Yes' | 'No'; preferred_calling_window: string }>;
  }

  getRetailer(retailerId: string): Retailer | null {
    const row = this.db.prepare('SELECT * FROM retailers WHERE retailer_id = ?').get(retailerId);
    return (row as unknown as Retailer) ?? null;
  }

  getRetailerPreferences(retailerId: string): RetailerPreferences | null {
    const row = this.db.prepare('SELECT * FROM retailer_preferences WHERE retailer_id = ?').get(retailerId);
    return (row as unknown as RetailerPreferences) ?? null;
  }

  getRetailerContext(retailerId: string): {
    retailer: Retailer;
    preferences: RetailerPreferences;
    inventory_snapshot_date: string | null;
  } | null {
    const retailer = this.getRetailer(retailerId);
    const preferences = this.getRetailerPreferences(retailerId);
    if (!retailer || !preferences) return null;

    const invRow = this.db
      .prepare('SELECT MAX(last_updated) as snapshot_date FROM distributor_inventory WHERE distributor_id = ?')
      .get(retailer.distributor_id) as { snapshot_date?: string } | undefined;

    return {
      retailer,
      preferences,
      inventory_snapshot_date: invRow?.snapshot_date ?? null,
    };
  }

  listProducts(): Product[] {
    return this.db.prepare('SELECT * FROM products ORDER BY sku_id').all() as unknown as Product[];
  }

  getProduct(skuId: string): Product | null {
    const row = this.db.prepare('SELECT * FROM products WHERE sku_id = ?').get(skuId);
    return (row as unknown as Product) ?? null;
  }

  listScenarios(): ScenarioFixture[] {
    return this.db.prepare('SELECT * FROM scenario_fixtures ORDER BY scenario_id').all() as unknown as ScenarioFixture[];
  }

  // --------------------------------------------------------------------------
  // Business Rules: Call Eligibility
  // --------------------------------------------------------------------------

  canStartCall(
    retailerId: string,
    options?: { overrideCallingWindow?: boolean; simulatedTime?: string }
  ): {
    allowed: boolean;
    reason?: 'RETAILER_NOT_FOUND' | 'DO_NOT_CALL' | 'OUTSIDE_CALLING_WINDOW';
    message: string;
    context?: NonNullable<ReturnType<MaricoRepository['getRetailerContext']>>;
  } {
    const ctx = this.getRetailerContext(retailerId);
    if (!ctx) {
      return {
        allowed: false,
        reason: 'RETAILER_NOT_FOUND',
        message: `Retailer ${retailerId} not found.`,
      };
    }

    if (ctx.preferences.do_not_call_flag === 'Yes') {
      return {
        allowed: false,
        reason: 'DO_NOT_CALL',
        message: `Call blocked: ${ctx.retailer.retailer_name} (${retailerId}) has Do_Not_Call_Flag = Yes.`,
        context: ctx,
      };
    }

    if (!options?.overrideCallingWindow) {
      const inWindow = isWithinCallingWindow(ctx.preferences.preferred_calling_window, options?.simulatedTime);
      if (!inWindow) {
        return {
          allowed: false,
          reason: 'OUTSIDE_CALLING_WINDOW',
          message: `Outside preferred calling window (${ctx.preferences.preferred_calling_window}). Defer or schedule callback.`,
          context: ctx,
        };
      }
    }

    return {
      allowed: true,
      message: 'Eligible for call.',
      context: ctx,
    };
  }

  // --------------------------------------------------------------------------
  // Business Rules: Replenishment & Cross-Sell
  // --------------------------------------------------------------------------

  getReplenishmentCandidates(
    retailerId: string,
    limit = 4
  ): Array<{
    sku_id: string;
    brand: string;
    product_name: string;
    pack_size: string;
    selling_unit: string;
    distributor_billing_price_inr: number;
    last_order_quantity_units: number;
    previous_order_quantity_units: number;
    average_monthly_quantity_units: number;
    days_since_last_order: number;
    available_stock_units: number;
    stock_status: string;
    priority_score: number;
  }> {
    const ctx = this.getRetailerContext(retailerId);
    if (!ctx) return [];

    const freq = Math.max(1, ctx.preferences.purchase_frequency_days || 30);
    const rows = this.db
      .prepare(
        `SELECT
           ph.sku_id,
           p.brand,
           p.product_name,
           p.pack_size,
           p.selling_unit,
           p.distributor_billing_price_inr,
           ph.last_order_quantity_units,
           ph.previous_order_quantity_units,
           ph.average_monthly_quantity_units,
           ph.days_since_last_order,
           COALESCE(di.available_stock_units, 0) as available_stock_units,
           COALESCE(di.stock_status, 'Unknown') as stock_status
         FROM purchase_history ph
         JOIN products p ON p.sku_id = ph.sku_id
         LEFT JOIN distributor_inventory di
           ON di.sku_id = ph.sku_id AND di.distributor_id = ?
         WHERE ph.retailer_id = ?`
      )
      .all(ctx.retailer.distributor_id, retailerId) as unknown as Array<
        PurchaseHistoryItem &
          Product & {
            available_stock_units: number;
            stock_status: string;
          }
      >;

    return rows
      .map((r) => {
        const recencyRatio = r.days_since_last_order / freq;
        const stockFactor = r.available_stock_units > 0 ? 1 : 0.1;
        const priority_score = Number((r.average_monthly_quantity_units * (0.5 + recencyRatio) * stockFactor).toFixed(2));
        return {
          sku_id: r.sku_id,
          brand: r.brand,
          product_name: r.product_name,
          pack_size: r.pack_size,
          selling_unit: r.selling_unit,
          distributor_billing_price_inr: r.distributor_billing_price_inr,
          last_order_quantity_units: r.last_order_quantity_units,
          previous_order_quantity_units: r.previous_order_quantity_units,
          average_monthly_quantity_units: r.average_monthly_quantity_units,
          days_since_last_order: r.days_since_last_order,
          available_stock_units: r.available_stock_units,
          stock_status: r.stock_status,
          priority_score,
        };
      })
      .sort((a, b) => b.priority_score - a.priority_score)
      .slice(0, limit);
  }

  getCrossSellCandidate(
    retailerId: string,
    excludeSkuIds: string[] = []
  ): {
    sku_id: string;
    brand: string;
    product_name: string;
    pack_size: string;
    selling_unit: string;
    distributor_billing_price_inr: number;
    available_stock_units: number;
    reason: string;
  } | null {
    const ctx = this.getRetailerContext(retailerId);
    if (!ctx) return null;
    const opp = ctx.preferences.cross_sell_opportunity.toLowerCase();
    if (!opp || opp.includes('no clear opportunity')) {
      return null;
    }

    const candidates = this.db
      .prepare(
        `SELECT p.*, di.available_stock_units
         FROM products p
         JOIN distributor_inventory di
           ON di.sku_id = p.sku_id AND di.distributor_id = ?
         WHERE di.available_stock_units > 0
         ORDER BY p.sku_id`
      )
      .all(ctx.retailer.distributor_id) as unknown as Array<Product & { available_stock_units: number }>;

    const excluded = new Set(excludeSkuIds);
    const matching = candidates.find((p) => {
      if (excluded.has(p.sku_id)) return false;
      const brandLower = p.brand.toLowerCase();
      const nameLower = p.product_name.toLowerCase();
      return (
        opp.includes(brandLower) ||
        opp.includes(nameLower) ||
        (opp.includes('personal care') && p.category.toLowerCase() === 'personal care') ||
        (opp.includes('foods') && p.category.toLowerCase() === 'foods') ||
        (opp.includes('edible oil') && p.category.toLowerCase() === 'edible oil')
      );
    });

    if (!matching) return null;

    return {
      sku_id: matching.sku_id,
      brand: matching.brand,
      product_name: matching.product_name,
      pack_size: matching.pack_size,
      selling_unit: matching.selling_unit,
      distributor_billing_price_inr: matching.distributor_billing_price_inr,
      available_stock_units: matching.available_stock_units,
      reason: ctx.preferences.cross_sell_opportunity,
    };
  }

  // --------------------------------------------------------------------------
  // Business Rules: Product Search, Inventory & Line Validation
  // --------------------------------------------------------------------------

  searchProducts(query: string, brand?: string, packSize?: string): Product[] {
    const all = this.listProducts();
    const q = query.trim().toLowerCase();
    const stopWords = new Set(['small', 'large', 'big', 'medium', 'bottle', 'pack', 'oil', 'the', 'a', 'an', 'of', 'for', 'marico', 'send', 'give', 'want']);
    const tokens = q
      .split(/\s+/)
      .map((t) => t.replace(/[^a-z0-9]/g, ''))
      .filter((t) => t.length > 0);

    const exactSku = all.find((p) => p.sku_id.toLowerCase() === q);
    if (exactSku) return [exactSku];

    const meaningfulTokens = tokens.filter((t) => !stopWords.has(t));
    const searchTokens = meaningfulTokens.length > 0 ? meaningfulTokens : tokens;

    const scored = all
      .filter((p) => {
        if (brand && !p.brand.toLowerCase().includes(brand.toLowerCase())) return false;
        if (packSize && !p.pack_size.toLowerCase().includes(packSize.toLowerCase())) return false;
        return true;
      })
      .map((p) => {
        const hay = `${p.sku_id} ${p.brand} ${p.product_name} ${p.pack_size} ${p.category}`.toLowerCase();
        let score = 0;
        for (const tok of searchTokens) {
          if (hay.includes(tok)) score += 1;
        }
        // Small bottle hint boosts <= 200 ml / <= 100 g packs slightly only if user also asked for brand
        if (q.includes('small') && (p.pack_size.includes('200') || p.pack_size.includes('100') || p.pack_size.includes('50'))) {
          score += 0.25;
        }
        return { product: p, score };
      })
      .filter((item) => item.score >= Math.min(1, searchTokens.length))
      .sort((a, b) => b.score - a.score);

    if (scored.length === 0) return [];
    const topScore = scored[0].score;
    // Return all tied or close matches so caller can detect ambiguity
    return scored.filter((s) => s.score >= topScore - 0.5).map((s) => s.product);
  }

  checkInventory(
    retailerId: string,
    skuId: string
  ): {
    found: boolean;
    retailer_id: string;
    distributor_id?: string;
    sku_id: string;
    available_stock_units: number;
    stock_status: string;
    last_updated?: string;
    is_snapshot: true;
  } {
    const retailer = this.getRetailer(retailerId);
    if (!retailer) {
      return {
        found: false,
        retailer_id: retailerId,
        sku_id: skuId,
        available_stock_units: 0,
        stock_status: 'Retailer Not Found',
        is_snapshot: true,
      };
    }

    const row = this.db
      .prepare('SELECT * FROM distributor_inventory WHERE distributor_id = ? AND sku_id = ?')
      .get(retailer.distributor_id, skuId) as unknown as DistributorInventoryItem | undefined;

    if (!row) {
      return {
        found: false,
        retailer_id: retailerId,
        distributor_id: retailer.distributor_id,
        sku_id: skuId,
        available_stock_units: 0,
        stock_status: 'Missing Snapshot',
        is_snapshot: true,
      };
    }

    return {
      found: true,
      retailer_id: retailerId,
      distributor_id: retailer.distributor_id,
      sku_id: skuId,
      available_stock_units: row.available_stock_units,
      stock_status: row.stock_status,
      last_updated: row.last_updated,
      is_snapshot: true,
    };
  }

  validateOrderLine(
    retailerId: string,
    skuId: string,
    quantityUnits: number
  ): {
    valid: boolean;
    error_code?: 'RETAILER_NOT_FOUND' | 'SKU_NOT_FOUND' | 'BELOW_MOQ' | 'OUT_OF_STOCK' | 'EXCEEDS_STOCK' | 'INVALID_QUANTITY';
    message: string;
    line?: OrderDraftLine;
  } {
    const retailer = this.getRetailer(retailerId);
    if (!retailer) {
      return { valid: false, error_code: 'RETAILER_NOT_FOUND', message: `Retailer ${retailerId} not found.` };
    }
    const product = this.getProduct(skuId);
    if (!product) {
      return { valid: false, error_code: 'SKU_NOT_FOUND', message: `SKU ${skuId} not found.` };
    }
    if (!Number.isInteger(quantityUnits) || quantityUnits <= 0) {
      return { valid: false, error_code: 'INVALID_QUANTITY', message: 'Quantity must be a positive whole number.' };
    }

    const inv = this.checkInventory(retailerId, skuId);
    const unitPrice = product.distributor_billing_price_inr;
    const lineTotal = Number((quantityUnits * unitPrice).toFixed(2));

    const baseLine: OrderDraftLine = {
      sku_id: product.sku_id,
      brand: product.brand,
      product_name: product.product_name,
      pack_size: product.pack_size,
      selling_unit: product.selling_unit,
      quantity_units: quantityUnits,
      unit_price_inr: unitPrice,
      line_total_inr: lineTotal,
      available_stock_units: inv.available_stock_units,
      moq_units: product.moq_units,
      stock_last_updated: inv.last_updated ?? 'Unknown',
      valid: false,
    };

    if (quantityUnits < product.moq_units) {
      baseLine.validation_error = `Minimum order quantity is ${product.moq_units} ${product.selling_unit}(s).`;
      return {
        valid: false,
        error_code: 'BELOW_MOQ',
        message: baseLine.validation_error,
        line: baseLine,
      };
    }

    if (!inv.found || inv.available_stock_units <= 0) {
      baseLine.validation_error = `${product.product_name} (${product.pack_size}) is currently out of stock at distributor ${retailer.distributor_id}.`;
      return {
        valid: false,
        error_code: 'OUT_OF_STOCK',
        message: baseLine.validation_error,
        line: baseLine,
      };
    }

    if (quantityUnits > inv.available_stock_units) {
      baseLine.validation_error = `Requested ${quantityUnits} ${product.selling_unit}(s), but distributor ${retailer.distributor_id} only has ${inv.available_stock_units} available (snapshot ${inv.last_updated}).`;
      return {
        valid: false,
        error_code: 'EXCEEDS_STOCK',
        message: baseLine.validation_error,
        line: baseLine,
      };
    }

    baseLine.valid = true;
    return {
      valid: true,
      message: 'Line validated.',
      line: baseLine,
    };
  }

  // --------------------------------------------------------------------------
  // Call Session & Events
  // --------------------------------------------------------------------------

  createCallSession(
    retailerId: string,
    options?: { overrideCallingWindow?: boolean; simulatedTime?: string }
  ): {
    eligible: boolean;
    block_reason?: string;
    session: CallSession;
    draft: OrderDraft;
  } {
    const check = this.canStartCall(retailerId, options);
    if (!check.context) {
      throw new Error(check.message);
    }

    const callId = makeId('CALL');
    const startedAt = nowIso();
    const isBlocked = !check.allowed;
    const initialState: ConversationState = isBlocked
      ? check.reason === 'OUTSIDE_CALLING_WINDOW'
        ? 'CALLBACK'
        : 'BLOCKED'
      : 'INTRODUCTION';
    const status: CallSession['status'] = isBlocked ? 'BLOCKED' : 'ACTIVE';

    this.db
      .prepare(
        `INSERT INTO call_sessions (
           call_id, retailer_id, distributor_id, started_at, ended_at,
           status, state, language, identity_verified, cross_sell_offered, cross_sell_declined, outcome, draft_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, 0)`
      )
      .run(
        callId,
        check.context.retailer.retailer_id,
        check.context.retailer.distributor_id,
        startedAt,
        isBlocked ? startedAt : null,
        status,
        initialState,
        check.context.preferences.preferred_language || check.context.retailer.preferred_language,
        isBlocked ? check.reason ?? 'BLOCKED' : null
      );

    this.db
      .prepare(
        `INSERT INTO order_drafts (
           call_id, retailer_id, distributor_id, draft_version, lines_json, total_value_inr, read_back_completed, confirmation_event_id, updated_at
         ) VALUES (?, ?, ?, 0, '[]', 0, 0, NULL, ?)`
      )
      .run(callId, check.context.retailer.retailer_id, check.context.retailer.distributor_id, startedAt);

    this.appendCallEvent(callId, isBlocked ? 'CALL_BLOCKED' : 'CALL_STARTED', {
      retailer_id: retailerId,
      distributor_id: check.context.retailer.distributor_id,
      reason: check.message,
      state: initialState,
    });

    const session = this.getCallSession(callId)!;
    const draft = this.getOrderDraft(callId)!;

    return {
      eligible: !isBlocked,
      block_reason: isBlocked ? check.message : undefined,
      session,
      draft,
    };
  }

  getCallSession(callId: string): CallSession | null {
    const row = this.db.prepare('SELECT * FROM call_sessions WHERE call_id = ?').get(callId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      ...(row as unknown as CallSession),
      identity_verified: Boolean(row.identity_verified),
      cross_sell_offered: Boolean(row.cross_sell_offered),
      cross_sell_declined: Boolean(row.cross_sell_declined),
    };
  }

  updateCallSession(
    callId: string,
    patch: Partial<Pick<CallSession, 'state' | 'status' | 'language' | 'identity_verified' | 'cross_sell_offered' | 'cross_sell_declined' | 'outcome' | 'ended_at' | 'draft_version'>>
  ): CallSession {
    const existing = this.getCallSession(callId);
    if (!existing) throw new Error(`Call session ${callId} not found.`);

    if (patch.state && patch.state !== existing.state) {
      const allowed = ALLOWED_STATE_TRANSITIONS[existing.state] ?? [];
      if (!allowed.includes(patch.state)) {
        throw new Error(`Invalid state transition: ${existing.state} -> ${patch.state}`);
      }
      this.appendCallEvent(callId, 'STATE_TRANSITION', {
        from: existing.state,
        to: patch.state,
      });
    }

    const next = {
      state: patch.state ?? existing.state,
      status: patch.status ?? existing.status,
      language: patch.language ?? existing.language,
      identity_verified: patch.identity_verified !== undefined ? (patch.identity_verified ? 1 : 0) : existing.identity_verified ? 1 : 0,
      cross_sell_offered: patch.cross_sell_offered !== undefined ? (patch.cross_sell_offered ? 1 : 0) : existing.cross_sell_offered ? 1 : 0,
      cross_sell_declined: patch.cross_sell_declined !== undefined ? (patch.cross_sell_declined ? 1 : 0) : existing.cross_sell_declined ? 1 : 0,
      outcome: patch.outcome !== undefined ? patch.outcome : existing.outcome,
      ended_at: patch.ended_at !== undefined ? patch.ended_at : existing.ended_at,
      draft_version: patch.draft_version !== undefined ? patch.draft_version : existing.draft_version,
    };

    this.db
      .prepare(
        `UPDATE call_sessions
         SET state = ?, status = ?, language = ?, identity_verified = ?,
             cross_sell_offered = ?, cross_sell_declined = ?, outcome = ?, ended_at = ?, draft_version = ?
         WHERE call_id = ?`
      )
      .run(
        next.state,
        next.status,
        next.language,
        next.identity_verified,
        next.cross_sell_offered,
        next.cross_sell_declined,
        next.outcome,
        next.ended_at,
        next.draft_version,
        callId
      );

    return this.getCallSession(callId)!;
  }

  appendCallEvent(callId: string, eventType: CallEventType, payload: Record<string, unknown>): CallEvent {
    const eventId = makeId('EVT');
    const createdAt = nowIso();
    const payloadJson = JSON.stringify(payload);
    this.db
      .prepare('INSERT INTO call_events (event_id, call_id, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(eventId, callId, eventType, payloadJson, createdAt);
    return {
      event_id: eventId,
      call_id: callId,
      event_type: eventType,
      payload_json: payloadJson,
      created_at: createdAt,
    };
  }

  getCallEvents(callId: string): CallEvent[] {
    return this.db
      .prepare('SELECT * FROM call_events WHERE call_id = ? ORDER BY rowid ASC')
      .all(callId) as unknown as CallEvent[];
  }

  // --------------------------------------------------------------------------
  // Order Draft & Confirmation
  // --------------------------------------------------------------------------

  getOrderDraft(callId: string): OrderDraft | null {
    const row = this.db.prepare('SELECT * FROM order_drafts WHERE call_id = ?').get(callId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      call_id: row.call_id as string,
      retailer_id: row.retailer_id as string,
      distributor_id: row.distributor_id as string,
      draft_version: row.draft_version as number,
      lines: JSON.parse(row.lines_json as string) as OrderDraftLine[],
      total_value_inr: row.total_value_inr as number,
      read_back_completed: Boolean(row.read_back_completed),
      confirmation_event_id: (row.confirmation_event_id as string | null) ?? null,
      updated_at: row.updated_at as string,
    };
  }

  updateOrderDraft(
    callId: string,
    expectedDraftVersion: number,
    changes: Array<{ sku_id: string; quantity_units: number }>
  ): {
    success: boolean;
    error?: string;
    draft: OrderDraft;
    validation_errors: string[];
  } {
    const current = this.getOrderDraft(callId);
    if (!current) throw new Error(`Order draft for call ${callId} not found.`);

    if (current.draft_version !== expectedDraftVersion) {
      return {
        success: false,
        error: `Draft version mismatch: expected ${expectedDraftVersion}, current is ${current.draft_version}.`,
        draft: current,
        validation_errors: [],
      };
    }

    const lineMap = new Map<string, OrderDraftLine>();
    for (const line of current.lines) {
      lineMap.set(line.sku_id, line);
    }

    const validationErrors: string[] = [];

    for (const change of changes) {
      if (change.quantity_units === 0) {
        lineMap.delete(change.sku_id);
        continue;
      }
      const res = this.validateOrderLine(current.retailer_id, change.sku_id, change.quantity_units);
      if (!res.valid || !res.line) {
        validationErrors.push(res.message);
      } else {
        lineMap.set(change.sku_id, res.line);
      }
    }

    if (validationErrors.length > 0) {
      return {
        success: false,
        error: validationErrors.join(' '),
        draft: current,
        validation_errors: validationErrors,
      };
    }

    // Revalidate all lines in draft
    const nextLines: OrderDraftLine[] = [];
    for (const [skuId, line] of lineMap.entries()) {
      const recheck = this.validateOrderLine(current.retailer_id, skuId, line.quantity_units);
      if (recheck.line) {
        nextLines.push(recheck.line);
      }
    }

    const nextVersion = current.draft_version + 1;
    const totalValue = Number(nextLines.reduce((sum, l) => sum + l.line_total_inr, 0).toFixed(2));
    const updatedAt = nowIso();

    this.db
      .prepare(
        `UPDATE order_drafts
         SET draft_version = ?, lines_json = ?, total_value_inr = ?,
             read_back_completed = 0, confirmation_event_id = NULL, updated_at = ?
         WHERE call_id = ?`
      )
      .run(nextVersion, JSON.stringify(nextLines), totalValue, updatedAt, callId);

    this.db.prepare('UPDATE call_sessions SET draft_version = ? WHERE call_id = ?').run(nextVersion, callId);

    const updatedDraft = this.getOrderDraft(callId)!;
    this.appendCallEvent(callId, 'DRAFT_UPDATED', {
      draft_version: nextVersion,
      lines: nextLines.map((l) => ({ sku_id: l.sku_id, qty: l.quantity_units, line_total_inr: l.line_total_inr })),
      total_value_inr: totalValue,
    });

    return {
      success: true,
      draft: updatedDraft,
      validation_errors: [],
    };
  }

  markReadBackCompleted(callId: string, draftVersion: number): OrderDraft {
    const draft = this.getOrderDraft(callId);
    if (!draft) throw new Error(`Draft not found for ${callId}`);
    if (draft.draft_version !== draftVersion) {
      throw new Error(`Cannot mark read-back for stale draft version ${draftVersion} (current ${draft.draft_version}).`);
    }
    this.db.prepare('UPDATE order_drafts SET read_back_completed = 1 WHERE call_id = ?').run(callId);
    this.appendCallEvent(callId, 'READ_BACK', {
      draft_version: draftVersion,
      total_value_inr: draft.total_value_inr,
      item_count: draft.lines.length,
    });
    return this.getOrderDraft(callId)!;
  }

  confirmOrder(
    callId: string,
    draftVersion: number,
    confirmationEventId: string
  ): {
    success: boolean;
    error?: string;
    order?: Order;
  } {
    const session = this.getCallSession(callId);
    const draft = this.getOrderDraft(callId);
    if (!session || !draft) {
      return { success: false, error: 'Call session or draft not found.' };
    }

    if (session.state !== 'AWAITING_CONFIRMATION') {
      return {
        success: false,
        error: `Order cannot be confirmed from state ${session.state}. Must be in AWAITING_CONFIRMATION after read-back.`,
      };
    }

    if (draft.draft_version !== draftVersion || draft.draft_version <= 0) {
      return {
        success: false,
        error: `Draft version mismatch: requested ${draftVersion}, active is ${draft.draft_version}.`,
      };
    }

    if (!draft.read_back_completed) {
      return {
        success: false,
        error: 'Complete order summary must be read back before confirmation.',
      };
    }

    if (draft.lines.length === 0) {
      return { success: false, error: 'Cannot confirm an empty order.' };
    }

    // Recheck inventory immediately before persistence
    for (const line of draft.lines) {
      const check = this.validateOrderLine(draft.retailer_id, line.sku_id, line.quantity_units);
      if (!check.valid) {
        return { success: false, error: check.message };
      }
    }

    const orderId = makeId('ORD');
    const confirmedAt = nowIso();

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(
          `INSERT INTO orders (order_id, call_id, retailer_id, distributor_id, status, total_value_inr, confirmed_at)
           VALUES (?, ?, ?, ?, 'CONFIRMED', ?, ?)`
        )
        .run(orderId, callId, draft.retailer_id, draft.distributor_id, draft.total_value_inr, confirmedAt);

      const insertItem = this.db.prepare(
        `INSERT INTO order_items (
           order_item_id, order_id, sku_id, product_name, pack_size, quantity_units, selling_unit, unit_price_inr, line_total_inr
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      for (const line of draft.lines) {
        insertItem.run(
          makeId('ITEM'),
          orderId,
          line.sku_id,
          line.product_name,
          line.pack_size,
          line.quantity_units,
          line.selling_unit,
          line.unit_price_inr,
          line.line_total_inr
        );
      }

      this.db
        .prepare('UPDATE order_drafts SET confirmation_event_id = ? WHERE call_id = ?')
        .run(confirmationEventId, callId);

      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }

    this.appendCallEvent(callId, 'ORDER_CONFIRMED', {
      order_id: orderId,
      draft_version: draftVersion,
      confirmation_event_id: confirmationEventId,
      total_value_inr: draft.total_value_inr,
    });

    this.updateCallSession(callId, {
      state: 'ORDER_CREATED',
      outcome: 'ORDER_CONFIRMED',
    });

    return {
      success: true,
      order: this.getOrder(orderId)!,
    };
  }

  getOrder(orderId: string): Order | null {
    const orderRow = this.db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId) as Record<string, unknown> | undefined;
    if (!orderRow) return null;
    const items = this.db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId) as unknown as OrderItem[];
    return {
      ...(orderRow as unknown as Omit<Order, 'items'>),
      items,
    };
  }

  getOrderByCallId(callId: string): Order | null {
    const orderRow = this.db.prepare('SELECT * FROM orders WHERE call_id = ?').get(callId) as Record<string, unknown> | undefined;
    if (!orderRow) return null;
    return this.getOrder(orderRow.order_id as string);
  }

  // --------------------------------------------------------------------------
  // Follow-up Tasks (Callbacks, Complaints, Escalations, DNC, Market Insights)
  // --------------------------------------------------------------------------

  createCallback(retailerId: string, callId: string, requestedTime: string, notes = ''): FollowUpTask {
    const taskId = makeId('TSK');
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO follow_up_tasks (task_id, retailer_id, call_id, task_type, scheduled_at, status, category, notes, created_at)
         VALUES (?, ?, ?, 'CALLBACK', ?, 'OPEN', 'Callback', ?, ?)`
      )
      .run(taskId, retailerId, callId, requestedTime, notes || `Callback requested for ${requestedTime}`, createdAt);

    this.appendCallEvent(callId, 'CALLBACK_CREATED', { task_id: taskId, requested_time: requestedTime, notes });
    return this.getFollowUpTask(taskId)!;
  }

  recordComplaint(retailerId: string, callId: string, category: string, notes: string): FollowUpTask {
    const taskId = makeId('TSK');
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO follow_up_tasks (task_id, retailer_id, call_id, task_type, scheduled_at, status, category, notes, created_at)
         VALUES (?, ?, ?, 'COMPLAINT', NULL, 'OPEN', ?, ?, ?)`
      )
      .run(taskId, retailerId, callId, category, notes, createdAt);

    this.appendCallEvent(callId, 'COMPLAINT_RECORDED', { task_id: taskId, category, notes });
    return this.getFollowUpTask(taskId)!;
  }

  escalateToHuman(retailerId: string, callId: string, reason: string): FollowUpTask {
    const taskId = makeId('TSK');
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO follow_up_tasks (task_id, retailer_id, call_id, task_type, scheduled_at, status, category, notes, created_at)
         VALUES (?, ?, ?, 'HUMAN_ESCALATION', NULL, 'OPEN', 'Human Escalation', ?, ?)`
      )
      .run(taskId, retailerId, callId, reason, createdAt);

    this.appendCallEvent(callId, 'ESCALATED', { task_id: taskId, reason });
    return this.getFollowUpTask(taskId)!;
  }

  recordMarketInsight(retailerId: string, callId: string, notes: string): FollowUpTask {
    const taskId = makeId('TSK');
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO follow_up_tasks (task_id, retailer_id, call_id, task_type, scheduled_at, status, category, notes, created_at)
         VALUES (?, ?, ?, 'MARKET_INSIGHT', NULL, 'OPEN', 'Competitor / Demand Signal', ?, ?)`
      )
      .run(taskId, retailerId, callId, notes, createdAt);

    this.appendCallEvent(callId, 'MARKET_INSIGHT', { task_id: taskId, notes });
    return this.getFollowUpTask(taskId)!;
  }

  setDoNotCall(retailerId: string, callId: string, reason = 'Retailer requested Do Not Call'): FollowUpTask {
    const taskId = makeId('TSK');
    const createdAt = nowIso();
    this.db.prepare("UPDATE retailer_preferences SET do_not_call_flag = 'Yes' WHERE retailer_id = ?").run(retailerId);
    this.db
      .prepare(
        `INSERT INTO follow_up_tasks (task_id, retailer_id, call_id, task_type, scheduled_at, status, category, notes, created_at)
         VALUES (?, ?, ?, 'DNC_UPDATE', NULL, 'COMPLETED', 'Do Not Call', ?, ?)`
      )
      .run(taskId, retailerId, callId, reason, createdAt);

    this.appendCallEvent(callId, 'DNC_SET', { task_id: taskId, retailer_id: retailerId, reason });
    return this.getFollowUpTask(taskId)!;
  }

  getFollowUpTask(taskId: string): FollowUpTask | null {
    const row = this.db.prepare('SELECT * FROM follow_up_tasks WHERE task_id = ?').get(taskId);
    return (row as unknown as FollowUpTask) ?? null;
  }

  getFollowUpTasksByCall(callId: string): FollowUpTask[] {
    return this.db
      .prepare('SELECT * FROM follow_up_tasks WHERE call_id = ? ORDER BY created_at ASC')
      .all(callId) as unknown as FollowUpTask[];
  }
}
