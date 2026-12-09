import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import type { Express } from 'express';
import { createApp } from '../../apps/api/src/app.ts';
import { importWorkbook } from '../../scripts/import-workbook/index.ts';

const TEST_DB = path.join(os.tmpdir(), 'marico-test-api.db');

async function requestApp(
  app: Express,
  method: string,
  url: string,
  body?: Record<string, unknown>
): Promise<{ status: number; json: <T = any>() => T }> {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough() as unknown as http.IncomingMessage['socket'];
    (socket as unknown as { remoteAddress: string }).remoteAddress = '127.0.0.1';
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = { host: 'localhost' };

    if (body !== undefined) {
      const raw = Buffer.from(JSON.stringify(body), 'utf8');
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(raw.length);
      req.push(raw);
    }
    req.push(null);

    const res = new http.ServerResponse(req);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: unknown, ...args: unknown[]) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return (origWrite as (...a: unknown[]) => boolean)(chunk, ...args);
    }) as typeof res.write;

    res.end = ((chunk?: unknown, ...args: unknown[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const result = (origEnd as (...a: unknown[]) => http.ServerResponse)(chunk, ...args);
      const rawText = Buffer.concat(chunks).toString('utf8');
      resolve({
        status: res.statusCode,
        json: () => JSON.parse(rawText),
      });
      return result;
    }) as typeof res.end;

    res.on('error', reject);
    app(req, res);
  });
}

describe('Express API Integration Tests', () => {
  let db: ReturnType<typeof createApp>['db'];
  let app: Express;

  beforeEach(() => {
    importWorkbook(path.resolve(process.cwd(), 'Marico_Synthetic_Data.xlsx'), TEST_DB);
    const created = createApp(TEST_DB);
    db = created.db;
    app = created.app;
  });

  afterEach(() => {
    db?.close();
  });

  it('serves health, retailers, products, scenarios, and retailer context', async () => {
    const healthRes = await requestApp(app, 'GET', '/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.json().status).toBe('ok');

    const retailersRes = await requestApp(app, 'GET', '/api/retailers');
    expect(retailersRes.json().retailers.length).toBe(100);

    const productsRes = await requestApp(app, 'GET', '/api/products');
    expect(productsRes.json().products.length).toBe(20);

    const scenariosRes = await requestApp(app, 'GET', '/api/scenarios');
    expect(scenariosRes.json().scenarios.length).toBe(19);

    const ctxRes = await requestApp(app, 'GET', '/api/retailers/R002/context');
    const ctx = ctxRes.json();
    expect(ctx.retailer.retailer_id).toBe('R002');
    expect(ctx.replenishment_candidates.length).toBeGreaterThan(0);
  });

  it('blocks DNC retailer (403) and completes full call -> turn -> edit -> confirm -> order fetch flow', async () => {
    const blockedRes = await requestApp(app, 'POST', '/api/calls', {
      retailer_id: 'R001',
      override_calling_window: true,
    });
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.json().eligible).toBe(false);

    const startRes = await requestApp(app, 'POST', '/api/calls', {
      retailer_id: 'R002',
      override_calling_window: true,
    });
    expect(startRes.status).toBe(201);
    const callId = startRes.json().session.call_id;

    // Turn 1: Add 5 pieces of Parachute 500 ml (P001)
    const t1Res = await requestApp(app, 'POST', `/api/calls/${callId}/turns`, {
      text: 'Parachute 500 ml 5 pieces bhej dijiye.',
    });
    expect(t1Res.status).toBe(200);
    const t1 = t1Res.json();
    expect(t1.draft.draft_version).toBe(1);
    expect(t1.draft.total_value_inr).toBe(5 * 176);

    // Direct draft edit via PUT /api/calls/:id/order-draft (v1 -> v2)
    const putRes = await requestApp(app, 'PUT', `/api/calls/${callId}/order-draft`, {
      draft_version: 1,
      changes: [{ sku_id: 'P001', quantity_units: 7 }],
    });
    expect(putRes.status).toBe(200);
    const putData = putRes.json();
    expect(putData.draft.draft_version).toBe(2);
    expect(putData.draft.read_back_completed).toBe(false);

    // Cannot confirm v2 before fresh read-back
    const prematureConfirm = await requestApp(app, 'POST', `/api/calls/${callId}/order/confirm`, {
      draft_version: 2,
    });
    expect(prematureConfirm.status).toBe(422);

    // Trigger summary read-back via turn, then confirm
    await requestApp(app, 'POST', `/api/calls/${callId}/turns`, {
      text: 'Review order summary please.',
    });

    const t3Res = await requestApp(app, 'POST', `/api/calls/${callId}/turns`, {
      text: 'Yes, confirm the order.',
    });
    const t3 = t3Res.json();
    expect(t3.order).not.toBeNull();
    expect(t3.order.total_value_inr).toBe(7 * 176);

    const fetchedOrder = await requestApp(app, 'GET', `/api/orders/${t3.order.order_id}`);
    expect(fetchedOrder.status).toBe(200);
    expect(fetchedOrder.json().order.order_id).toBe(t3.order.order_id);
  });
});
