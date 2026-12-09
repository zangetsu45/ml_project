import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { z } from 'zod';
import { MaricoRepository, openDatabase } from '@marico/data';
import { ConversationOrchestrator } from '@marico/conversation';
import { createLLMAdapter } from '@marico/llm';
import { createVoiceAdapter } from '@marico/voice';
import {
  CreateCallRequestSchema,
  DraftLineChangeSchema,
  SubmitTurnRequestSchema,
} from '@marico/domain';

export function createApp(dbPath?: string) {
  const db = openDatabase(dbPath);
  const repo = new MaricoRepository(db);
  const llm = createLLMAdapter();
  const voice = createVoiceAdapter();
  const orchestrator = new ConversationOrchestrator(repo, llm);

  const app = express();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

  app.use(cors());
  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      llm_provider: llm?.providerName ?? 'deterministic-fallback',
      voice_provider: process.env.VOICE_PROVIDER || 'browser',
    });
  });

  app.get('/api/retailers', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    res.json({ retailers: repo.listRetailers(q, 100) });
  });

  app.get('/api/products', (_req, res) => {
    res.json({ products: repo.listProducts() });
  });

  app.get('/api/scenarios', (_req, res) => {
    res.json({ scenarios: repo.listScenarios() });
  });

  app.get('/api/retailers/:id/context', (req, res) => {
    const ctx = repo.getRetailerContext(req.params.id);
    if (!ctx) {
      res.status(404).json({ error: `Retailer ${req.params.id} not found` });
      return;
    }
    const replenishment_candidates = repo.getReplenishmentCandidates(req.params.id, 5);
    const cross_sell_candidate = repo.getCrossSellCandidate(req.params.id);
    res.json({ ...ctx, replenishment_candidates, cross_sell_candidate });
  });

  app.post('/api/calls', (req, res) => {
    const parsed = CreateCallRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten() });
      return;
    }

    try {
      const result = orchestrator.startCall(parsed.data.retailer_id, {
        overrideCallingWindow: parsed.data.override_calling_window,
        simulatedTime: parsed.data.simulated_time,
      });

      const status = result.eligible ? 201 : 403;
      res.status(status).json(result);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Failed to start call' });
    }
  });

  app.post('/api/calls/:id/audio', upload.single('audio'), async (req, res) => {
    const callId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const session = repo.getCallSession(callId);
    if (!session) {
      res.status(404).json({ error: 'Call session not found' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: 'No audio file uploaded' });
      return;
    }
    try {
      const stt = await voice.transcribe(req.file.buffer, req.file.mimetype, session.language);
      res.json(stt);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'STT transcription failed' });
    }
  });

  app.post('/api/calls/:id/turns', async (req, res) => {
    const parsed = SubmitTurnRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid turn payload', details: parsed.error.flatten() });
      return;
    }

    try {
      const turnResult = await orchestrator.processTurn(req.params.id, parsed.data);
      const tts = await voice.synthesize(turnResult.agent_text, turnResult.language);
      const events = repo.getCallEvents(req.params.id);
      const order = repo.getOrderByCallId(req.params.id);
      const tasks = repo.getFollowUpTasksByCall(req.params.id);
      res.json({
        ...turnResult,
        tts,
        events,
        order,
        tasks,
      });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Turn processing failed' });
    }
  });

  app.get('/api/calls/:id', (req, res) => {
    const session = repo.getCallSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'Call session not found' });
      return;
    }
    res.json({
      session,
      draft: repo.getOrderDraft(req.params.id),
      events: repo.getCallEvents(req.params.id),
      order: repo.getOrderByCallId(req.params.id),
      tasks: repo.getFollowUpTasksByCall(req.params.id),
    });
  });

  app.put('/api/calls/:id/order-draft', (req, res) => {
    const bodySchema = z.object({
      draft_version: z.number().int().nonnegative(),
      changes: z.array(DraftLineChangeSchema).min(1),
    });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid draft update', details: parsed.error.flatten() });
      return;
    }
    try {
      const result = repo.updateOrderDraft(req.params.id, parsed.data.draft_version, parsed.data.changes);
      res.status(result.success ? 200 : 422).json(result);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Draft update failed' });
    }
  });

  app.post('/api/calls/:id/order/confirm', (req, res) => {
    const bodySchema = z.object({
      draft_version: z.number().int().positive(),
      confirmation_event_id: z.string().min(1).optional(),
    });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid confirmation payload', details: parsed.error.flatten() });
      return;
    }
    const result = repo.confirmOrder(
      req.params.id,
      parsed.data.draft_version,
      parsed.data.confirmation_event_id ?? `UI-CONF-${Date.now()}`
    );
    if (!result.success) {
      res.status(422).json(result);
      return;
    }
    res.status(201).json(result);
  });

  app.post('/api/calls/:id/callback', (req, res) => {
    const session = repo.getCallSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'Call session not found' });
      return;
    }
    const bodySchema = z.object({ requested_time: z.string().min(1), notes: z.string().optional().default('') });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid callback payload' });
      return;
    }
    const task = repo.createCallback(session.retailer_id, session.call_id, parsed.data.requested_time, parsed.data.notes);
    repo.updateCallSession(session.call_id, { state: 'CALLBACK', status: 'COMPLETED', outcome: 'CALLBACK_SCHEDULED', ended_at: new Date().toISOString() });
    res.status(201).json({ task });
  });

  app.post('/api/calls/:id/escalations', (req, res) => {
    const session = repo.getCallSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'Call session not found' });
      return;
    }
    const bodySchema = z.object({
      type: z.enum(['COMPLAINT', 'HUMAN_ESCALATION']).default('HUMAN_ESCALATION'),
      category: z.string().optional().default('General'),
      notes: z.string().min(1),
    });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid escalation payload' });
      return;
    }
    const task =
      parsed.data.type === 'COMPLAINT'
        ? repo.recordComplaint(session.retailer_id, session.call_id, parsed.data.category, parsed.data.notes)
        : repo.escalateToHuman(session.retailer_id, session.call_id, parsed.data.notes);
    repo.updateCallSession(session.call_id, { state: 'ESCALATION', status: 'COMPLETED', outcome: parsed.data.type, ended_at: new Date().toISOString() });
    res.status(201).json({ task });
  });

  app.post('/api/retailers/:id/do-not-call', (req, res) => {
    const callId = typeof req.body?.call_id === 'string' ? req.body.call_id : null;
    if (!callId) {
      res.status(400).json({ error: 'call_id is required to audit DNC update' });
      return;
    }
    const task = repo.setDoNotCall(req.params.id, callId, req.body?.reason || 'Operator/Retailer DNC request');
    res.json({ task });
  });

  app.get('/api/orders/:id', (req, res) => {
    const order = repo.getOrder(req.params.id);
    if (!order) {
      res.status(404).json({ error: `Order ${req.params.id} not found` });
      return;
    }
    res.json({ order });
  });

  return { app, db, repo };
}
