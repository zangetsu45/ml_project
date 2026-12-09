import type { CallSession, OrderDraft, Product } from '@marico/domain';
import type { MaricoRepository } from '@marico/data';
import type { LLMAdapter, LLMMessage } from '@marico/llm';
import { ALLOW_LISTED_TOOLS, executeAllowListedTool } from './tools.ts';
import { buildSystemPrompt } from './prompts.ts';

export interface TurnOutput {
  call_id: string;
  agent_text: string;
  language: string;
  state: CallSession['state'];
  session: CallSession;
  draft: OrderDraft;
  tools_used: string[];
}

export class ConversationOrchestrator {
  constructor(
    private readonly repo: MaricoRepository,
    private readonly llm: LLMAdapter | null = null
  ) {}

  startCall(
    retailerId: string,
    options?: { overrideCallingWindow?: boolean; simulatedTime?: string }
  ): {
    eligible: boolean;
    block_reason?: string;
    session: CallSession;
    draft: OrderDraft;
    greeting?: string;
  } {
    const created = this.repo.createCallSession(retailerId, options);
    if (!created.eligible) {
      return created;
    }

    const ctx = this.repo.getRetailerContext(retailerId)!;
    const greeting = this.buildGreeting(ctx.retailer.retailer_name, created.session.language);

    this.repo.appendCallEvent(created.session.call_id, 'TRANSCRIPT_AGENT', {
      text: greeting,
      language: created.session.language,
      state: created.session.state,
    });

    return {
      ...created,
      greeting,
    };
  }

  async processTurn(
    callId: string,
    input: { text: string; stt_confidence?: number; language_hint?: string }
  ): Promise<TurnOutput> {
    const session = this.repo.getCallSession(callId);
    if (!session) throw new Error(`Call session ${callId} not found.`);

    const text = input.text.trim();
    const confidence = input.stt_confidence ?? 1.0;

    this.repo.appendCallEvent(callId, 'TRANSCRIPT_RETAILER', {
      text,
      stt_confidence: confidence,
      language_hint: input.language_hint ?? null,
    });

    if (session.status !== 'ACTIVE') {
      const closedReply = 'This call session has already ended.';
      return {
        call_id: callId,
        agent_text: closedReply,
        language: session.language,
        state: session.state,
        session,
        draft: this.repo.getOrderDraft(callId)!,
        tools_used: [],
      };
    }

    // Detect language switch (CS05)
    const detectedLang = this.detectLanguageSwitch(text, session.language, input.language_hint);
    if (detectedLang !== session.language) {
      this.repo.updateCallSession(callId, { language: detectedLang });
    }

    // Low STT confidence gate (CS18)
    if (confidence < 0.6) {
      const reply = this.localize(
        detectedLang,
        `Sorry, the line was a bit unclear (${Math.round(confidence * 100)}% confidence). Could you please repeat the product name and quantity?`,
        `Maaf kijiye, aapki awaaz thodi saaf nahi thi. Kya aap product aur quantity ek baar phir se bata sakte hain?`
      );
      this.repo.appendCallEvent(callId, 'TRANSCRIPT_AGENT', { text: reply, language: detectedLang, state: session.state });
      return {
        call_id: callId,
        agent_text: reply,
        language: detectedLang,
        state: session.state,
        session: this.repo.getCallSession(callId)!,
        draft: this.repo.getOrderDraft(callId)!,
        tools_used: [],
      };
    }

    // Use external LLM if configured, with safe fallback to deterministic handler
    if (this.llm) {
      try {
        return await this.runLLMTurn(callId, text);
      } catch {
        // Graceful degradation to deterministic orchestrator on external API failure
      }
    }

    return this.runDeterministicTurn(callId, text, detectedLang);
  }

  // --------------------------------------------------------------------------
  // External LLM Tool-Calling Loop
  // --------------------------------------------------------------------------

  private async runLLMTurn(callId: string, retailerText: string): Promise<TurnOutput> {
    const session = this.repo.getCallSession(callId)!;
    const ctx = this.repo.getRetailerContext(session.retailer_id)!;
    const draft = this.repo.getOrderDraft(callId)!;
    const events = this.repo.getCallEvents(callId);

    const messages: LLMMessage[] = [
      {
        role: 'system',
        content: buildSystemPrompt({
          retailer: ctx.retailer,
          preferences: ctx.preferences,
          session,
          draft,
          inventorySnapshotDate: ctx.inventory_snapshot_date,
        }),
      },
    ];

    for (const ev of events.slice(-20)) {
      if (ev.event_type === 'TRANSCRIPT_RETAILER') {
        const p = JSON.parse(ev.payload_json) as { text: string };
        messages.push({ role: 'user', content: p.text });
      } else if (ev.event_type === 'TRANSCRIPT_AGENT') {
        const p = JSON.parse(ev.payload_json) as { text: string };
        messages.push({ role: 'assistant', content: p.text });
      }
    }

    const toolsUsed: string[] = [];
    for (let round = 0; round < 5; round++) {
      const resp = await this.llm!.generate(messages, ALLOW_LISTED_TOOLS);
      if (!resp.tool_calls.length) {
        const agentText = resp.text || 'Could you please clarify?';
        const latestSession = this.repo.getCallSession(callId)!;
        this.repo.appendCallEvent(callId, 'TRANSCRIPT_AGENT', {
          text: agentText,
          language: latestSession.language,
          state: latestSession.state,
          provider: resp.provider,
        });
        return {
          call_id: callId,
          agent_text: agentText,
          language: latestSession.language,
          state: latestSession.state,
          session: latestSession,
          draft: this.repo.getOrderDraft(callId)!,
          tools_used: toolsUsed,
        };
      }

      messages.push({ role: 'assistant', content: resp.text, tool_calls: resp.tool_calls });
      for (const tc of resp.tool_calls) {
        toolsUsed.push(tc.name);
        const execRes = executeAllowListedTool(this.repo, callId, tc.name, tc.arguments);
        messages.push({
          role: 'tool',
          name: tc.name,
          tool_call_id: tc.id,
          content: JSON.stringify(execRes.result),
        });
      }
    }

    return this.runDeterministicTurn(callId, retailerText, session.language);
  }

  // --------------------------------------------------------------------------
  // Deterministic Rule-Based Orchestrator (Covers CS01-CS19 & Live Demo)
  // --------------------------------------------------------------------------

  private runDeterministicTurn(callId: string, text: string, lang: string): TurnOutput {
    const lower = text.toLowerCase();
    let session = this.repo.getCallSession(callId)!;
    let draft = this.repo.getOrderDraft(callId)!;
    const ctx = this.repo.getRetailerContext(session.retailer_id)!;
    const toolsUsed: string[] = [];

    const respond = (agentText: string, nextState?: CallSession['state'], endCall?: { outcome: string }): TurnOutput => {
      if (nextState && nextState !== session.state) {
        session = this.repo.updateCallSession(callId, { state: nextState });
      }
      if (endCall) {
        session = this.repo.updateCallSession(callId, {
          status: 'COMPLETED',
          outcome: endCall.outcome,
          ended_at: new Date().toISOString(),
        });
      }
      this.repo.appendCallEvent(callId, 'TRANSCRIPT_AGENT', {
        text: agentText,
        language: lang,
        state: session.state,
      });
      return {
        call_id: callId,
        agent_text: agentText,
        language: lang,
        state: session.state,
        session: this.repo.getCallSession(callId)!,
        draft: this.repo.getOrderDraft(callId)!,
        tools_used: toolsUsed,
      };
    };

    // 1. CS15: Wrong person answers (before or during call) -> NEVER disclose history
    if (
      /\b(wrong number|wrong person|not\s+sharma|not\s+the\s+owner|galat\s+number|main\s+wo\s+nahi|kisi\s+aur|not\s+available\s+here)\b/i.test(lower) ||
      (/\bnot\s+[a-z]+\b/i.test(lower) && session.state === 'INTRODUCTION' && lower.includes('this is not'))
    ) {
      return respond(
        this.localize(
          lang,
          'I apologise for the inconvenience. I will not share any store details. Thank you and have a good day.',
          'Maaf kijiye, galti se call lag gaya. Main koi store details share nahi karunga. Dhanyavaad!'
        ),
        'DECLINED',
        { outcome: 'WRONG_PERSON' }
      );
    }

    // 2. CS16: Do Not Call request
    if (/\b(do not call|don't call|stop calling|mat call|call mat|dnc|remove my number)\b/i.test(lower)) {
      toolsUsed.push('set_do_not_call');
      executeAllowListedTool(this.repo, callId, 'set_do_not_call', {
        retailer_id: session.retailer_id,
        call_id: callId,
        reason: text,
      });
      return respond(
        this.localize(
          lang,
          'Understood. I have marked your number as Do Not Call and you will not receive future telecalling calls. Thank you.',
          'Samajh gaya ji. Maine aapka number Do Not Call mein update kar diya hai, aage se call nahi aayega. Dhanyavaad!'
        ),
        'DECLINED',
        { outcome: 'DO_NOT_CALL_SET' }
      );
    }

    // 3. CS06: Previous order complaint
    if (/\b(complaint|wrong quantity|damaged|expired|missing|shortage|galat\s+aaya|kharab|kam\s+aaya|last\s+order.*wrong)\b/i.test(lower)) {
      toolsUsed.push('record_complaint');
      executeAllowListedTool(this.repo, callId, 'record_complaint', {
        retailer_id: session.retailer_id,
        call_id: callId,
        category: 'Previous Order Issue',
        notes: text,
      });
      return respond(
        this.localize(
          lang,
          'I am sorry to hear about the issue with your previous order. I have logged your complaint for our support team to resolve immediately before we take any new order.',
          'Pichhle order mein hui dikkat ke liye maafi chahta hoon. Maine aapki complaint darj kar li hai, hamari team aapse jaldi sampark karegi.'
        ),
        'ESCALATION',
        { outcome: 'COMPLAINT_RECORDED' }
      );
    }

    // 4. CS10: Explicit human request
    if (/\b(human|sales rep|sales representative|person|manager|insaan|kisi\s+se\s+baat|representative)\b/i.test(lower)) {
      toolsUsed.push('escalate_to_human');
      executeAllowListedTool(this.repo, callId, 'escalate_to_human', {
        retailer_id: session.retailer_id,
        call_id: callId,
        reason: text,
      });
      return respond(
        this.localize(
          lang,
          'Certainly. I am connecting your request to a Marico human sales representative who will call you back shortly.',
          'Bilkul ji. Main aapki request hamare Marico sales representative ko bhej raha hoon, woh aapko jaldi call karenge.'
        ),
        'ESCALATION',
        { outcome: 'HUMAN_ESCALATION' }
      );
    }

    // 5. CS02: Busy / Callback requested
    if (/\b(busy|call\s*(me\s*)?(back|later|after)|baad\s*mein|abhi\s*time\s*nahi|vyast|evening|shaam)\b/i.test(lower)) {
      const timeMatch = text.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm|baje)?)/i);
      const requestedTime = timeMatch ? timeMatch[1] : 'Later today';
      toolsUsed.push('create_callback');
      executeAllowListedTool(this.repo, callId, 'create_callback', {
        retailer_id: session.retailer_id,
        call_id: callId,
        requested_time: requestedTime,
        notes: text,
      });
      return respond(
        this.localize(
          lang,
          `No problem at all. I have scheduled a callback for ${requestedTime}. Have a great day!`,
          `Koi baat nahi ji. Maine ${requestedTime} ke liye callback schedule kar diya hai. Dhanyavaad!`
        ),
        'CALLBACK',
        { outcome: 'CALLBACK_SCHEDULED' }
      );
    }

    // 6. CS19: No order but demand signal / competitor promotion
    if (/\b(competitor|promotion|scheme|offer|stocked up|full stock|already have stock|abhi stock hai)\b/i.test(lower) && !this.extractQuantity(lower)) {
      this.repo.recordMarketInsight(session.retailer_id, callId, text);
      return respond(
        this.localize(
          lang,
          'Thank you for sharing that market feedback. Since you are stocked up, I will not place an order today, and I have noted the competitor promotion insight. Thank you!',
          'Jaankari dene ke liye dhanyavaad ji. Aapke paas abhi stock hai toh main koi order place nahi kar raha hoon, aur aapka feedback note kar liya hai.'
        ),
        'DECLINED',
        { outcome: 'MARKET_INSIGHT_NO_ORDER' }
      );
    }

    // 7. CS08: Unauthorised discount request
    if (/\b(discount|extra\s*margin|off|sasta|kam\s*karo|rate\s*kam|free\s*scheme)\b/i.test(lower)) {
      return respond(
        this.localize(
          lang,
          'I understand, however I am only authorised to quote the official distributor billing price and cannot apply extra discounts. Would you still like to proceed at the standard billing price?',
          'Main samajhta hoon ji, par main sirf official distributor billing price par hi order le sakta hoon, extra discount nahi de sakta. Kya aap standard price par order dena chahenge?'
        )
      );
    }

    // 8. CS07: Box vs piece ambiguity (never guess box conversion)
    if (/\b(box|boxes|carton|cartons|peti|case|cases)\b/i.test(lower)) {
      return respond(
        this.localize(
          lang,
          'I cannot assume how many sellable units are in a box. Could you please confirm the exact quantity in pieces/packs?',
          'Ek box mein kitne pieces hain yeh main assume nahi kar sakta. Kya aap exact quantity pieces ya packs mein bata sakte hain?'
        ),
        session.state === 'INTRODUCTION' ? 'DISCOVERY' : 'QUANTITY_CAPTURE'
      );
    }

    // 9. CS11: Ambiguous quantity ("a few more", "thoda aur", "some")
    if (/\b(a few more|some more|thoda\s*aur|kuch\s*aur|little\s*more)\b/i.test(lower) && !this.extractQuantity(lower)) {
      return respond(
        this.localize(
          lang,
          'Could you please specify the exact number of units you would like to order?',
          'Kya aap exact quantity bata sakte hain ki kitne pieces ya packs chahiye?'
        ),
        'QUANTITY_CAPTURE'
      );
    }

    // 10. Explicit confirmation when in AWAITING_CONFIRMATION
    if (session.state === 'AWAITING_CONFIRMATION') {
      const isNegative = /\b(no|nahi|cancel|change|edit|wrong|galat|actually|make it|badal|instead)\b/i.test(lower);
      const isAffirmative = /\b(yes|haan|ha|ji|confirm|place|ok|okay|theek|kar\s*do|kar\s*dijiye|done|proceed)\b/i.test(lower);

      if (isAffirmative && !isNegative && !this.extractQuantity(lower)) {
        toolsUsed.push('confirm_order');
        const confirmEventId = `CONF-${Date.now()}`;
        const res = executeAllowListedTool(this.repo, callId, 'confirm_order', {
          call_id: callId,
          draft_version: draft.draft_version,
          confirmation_event_id: confirmEventId,
        });
        const confirmPayload = res.result as { success: boolean; order?: { order_id: string; total_value_inr: number }; error?: string };
        if (confirmPayload.success && confirmPayload.order) {
          return respond(
            this.localize(
              lang,
              `Thank you, ${ctx.retailer.retailer_name}! Your order ${confirmPayload.order.order_id} for INR ${confirmPayload.order.total_value_inr} has been confirmed and placed.`,
              `Dhanyavaad ${ctx.retailer.retailer_name}! Aapka order ${confirmPayload.order.order_id} (total ₹${confirmPayload.order.total_value_inr}) confirm aur place ho gaya hai.`
            ),
            'CLOSED',
            { outcome: 'ORDER_CONFIRMED' }
          );
        }
      }
    }

    // 11. Handle Cross-sell refusal (CS14)
    if (session.cross_sell_offered && !session.cross_sell_declined && /\b(no|nahi|don't want|not needed|bas|enough|itna hi)\b/i.test(lower) && !this.extractQuantity(lower)) {
      this.repo.updateCallSession(callId, { cross_sell_declined: true });
      if (draft.lines.length > 0) {
        return this.sendReadBack(callId, lang, toolsUsed);
      }
    }

    // 12. Not interested / Refuses order (CS09)
    if (
      /\b(not interested|no order|don't need anything|nothing today|nahi chahiye|abhi nahi|order nahi)\b/i.test(lower) &&
      draft.lines.length === 0
    ) {
      return respond(
        this.localize(
          lang,
          'No problem at all. Thank you for your time, and we will reach out on your next replenishment cycle.',
          'Koi baat nahi ji. Samay dene ke liye dhanyavaad, hum agli baar phir sampark karenge!'
        ),
        'DECLINED',
        { outcome: 'DECLINED_NO_ORDER' }
      );
    }

    // 13. Introduction -> Establish identity and suggest replenishment
    if (session.state === 'INTRODUCTION') {
      this.repo.updateCallSession(callId, { identity_verified: true });
      const hasProductMention = this.findProductInText(text).length > 0;
      if (!hasProductMention) {
        toolsUsed.push('get_replenishment_candidates');
        const cands = this.repo.getReplenishmentCandidates(session.retailer_id, 2);
        const top = cands[0];
        if (top) {
          return respond(
            this.localize(
              lang,
              `Great! Looking at your recent orders, you usually take ${top.product_name} (${top.pack_size}) — last time ${top.last_order_quantity_units} ${top.selling_unit}s. What would you like to order today?`,
              `Ji bilkul! Aapke pichhle order ke hisaab se aapne ${top.product_name} (${top.pack_size}) ke ${top.last_order_quantity_units} ${top.selling_unit} liye the. Aaj aap kya order karna chahenge?`
            ),
            'DISCOVERY'
          );
        }
        return respond(
          this.localize(lang, 'Great! Which Marico products would you like to order today?', 'Ji bilkul! Aaj aapko kaun-kaun se Marico products chahiye?'),
          'DISCOVERY'
        );
      }
    }

    // 14. Product Resolution & Quantity Capture (CS01, CS03, CS04, CS12, CS13, CS17)
    const matchedProducts = this.findProductInText(text);
    const qty = this.extractQuantity(lower);

    // Check SKU ambiguity (CS12): e.g. "Parachute small bottle" or multiple matches without pack size
    if (matchedProducts.length > 1) {
      const optionsList = matchedProducts.slice(0, 4).map((p) => `${p.product_name} (${p.pack_size})`).join(', ');
      return respond(
        this.localize(
          lang,
          `We have multiple matching packs: ${optionsList}. Which exact pack size would you like?`,
          `Ismein kai pack sizes aate hain: ${optionsList}. Aapko kaunsa pack size chahiye?`
        ),
        'PRODUCT_RESOLUTION'
      );
    }

    // Resolve single product (either from this turn, or from the active draft if user is changing quantity)
    let targetProduct: Product | null = matchedProducts[0] ?? null;
    if (!targetProduct && qty !== null && draft.lines.length === 1) {
      targetProduct = this.repo.getProduct(draft.lines[0].sku_id);
    }

    if (targetProduct && qty === null) {
      toolsUsed.push('check_inventory');
      const inv = this.repo.checkInventory(session.retailer_id, targetProduct.sku_id);
      if (inv.available_stock_units <= 0) {
        return this.handleOutOfStock(callId, targetProduct, lang, toolsUsed);
      }
      return respond(
        this.localize(
          lang,
          `${targetProduct.product_name} (${targetProduct.pack_size}) is available at INR ${targetProduct.distributor_billing_price_inr} per ${targetProduct.selling_unit}. How many ${targetProduct.selling_unit}s would you like?`,
          `${targetProduct.product_name} (${targetProduct.pack_size}) ₹${targetProduct.distributor_billing_price_inr} per ${targetProduct.selling_unit} par available hai. Kitne ${targetProduct.selling_unit} chahiye?`
        ),
        'QUANTITY_CAPTURE'
      );
    }

    if (targetProduct && qty !== null) {
      toolsUsed.push('validate_order_line');
      const validation = this.repo.validateOrderLine(session.retailer_id, targetProduct.sku_id, qty);
      if (!validation.valid) {
        if (validation.error_code === 'OUT_OF_STOCK') {
          return this.handleOutOfStock(callId, targetProduct, lang, toolsUsed);
        }
        if (validation.error_code === 'EXCEEDS_STOCK' && validation.line) {
          return respond(
            this.localize(
              lang,
              `Sorry, distributor ${ctx.retailer.distributor_id} currently has only ${validation.line.available_stock_units} ${targetProduct.selling_unit}s of ${targetProduct.product_name} (${targetProduct.pack_size}) in stock (snapshot ${validation.line.stock_last_updated}). Would you like to order ${validation.line.available_stock_units} instead?`,
              `Maaf kijiye, distributor ${ctx.retailer.distributor_id} ke paas ${targetProduct.product_name} (${targetProduct.pack_size}) ke sirf ${validation.line.available_stock_units} ${targetProduct.selling_unit} available hain. Kya main ${validation.line.available_stock_units} add kar doon?`
            ),
            'VALIDATION'
          );
        }
        return respond(validation.message, 'VALIDATION');
      }

      toolsUsed.push('update_order_draft');
      const upd = executeAllowListedTool(this.repo, callId, 'update_order_draft', {
        call_id: callId,
        draft_version: draft.draft_version,
        changes: [{ sku_id: targetProduct.sku_id, quantity_units: qty }],
      });
      const updRes = upd.result as { success: boolean; draft: OrderDraft };
      draft = updRes.draft;

      // Offer at most ONE relevant cross-sell if not yet offered (CS14)
      if (!session.cross_sell_offered && draft.lines.length === 1) {
        const crossSell = this.repo.getCrossSellCandidate(
          session.retailer_id,
          draft.lines.map((l) => l.sku_id)
        );
        if (crossSell) {
          this.repo.updateCallSession(callId, { cross_sell_offered: true });
          return respond(
            this.localize(
              lang,
              `Added ${qty} ${targetProduct.selling_unit}s of ${targetProduct.product_name} (${targetProduct.pack_size}). By the way, ${crossSell.product_name} (${crossSell.pack_size}) is also a good fit for your store at INR ${crossSell.distributor_billing_price_inr}. Would you like to add that, or should I confirm your order?`,
              `${targetProduct.product_name} (${targetProduct.pack_size}) ke ${qty} ${targetProduct.selling_unit} add kar diye hain. Ek chhota suggestion: aapke store ke liye ${crossSell.product_name} (${crossSell.pack_size}) bhi ₹${crossSell.distributor_billing_price_inr} mein achha rahega. Kya woh bhi add karein, ya main order confirm kar loon?`
            ),
            'ORDER_REVIEW'
          );
        }
      }

      return this.sendReadBack(callId, lang, toolsUsed);
    }

    // Fallback: if draft has items and user wants summary/review
    if (draft.lines.length > 0 && /\b(summary|review|total|confirm|done|that's all|bas)\b/i.test(lower)) {
      return this.sendReadBack(callId, lang, toolsUsed);
    }

    return respond(
      this.localize(
        lang,
        'Could you please tell me which Marico product, pack size, and quantity you would like to order?',
        'Kya aap bata sakte hain ki aapko kaunsa Marico product, pack size aur kitni quantity chahiye?'
      ),
      'DISCOVERY'
    );
  }

  private sendReadBack(callId: string, lang: string, toolsUsed: string[]): TurnOutput {
    let session = this.repo.getCallSession(callId)!;
    if (session.state !== 'ORDER_REVIEW' && session.state !== 'AWAITING_CONFIRMATION') {
      session = this.repo.updateCallSession(callId, { state: 'ORDER_REVIEW' });
    }
    const draft = this.repo.markReadBackCompleted(callId, session.draft_version);
    session = this.repo.updateCallSession(callId, { state: 'AWAITING_CONFIRMATION' });

    const summaryLines = draft.lines
      .map((l) => `${l.product_name} ${l.pack_size} x ${l.quantity_units} ${l.selling_unit} (₹${l.line_total_inr})`)
      .join(', ');

    const text = this.localize(
      lang,
      `Here is your complete order summary (v${draft.draft_version}): ${summaryLines}. Total billing value: INR ${draft.total_value_inr}. Shall I place this order?`,
      `Aapka poora order summary (v${draft.draft_version}): ${summaryLines}. Kul bill: ₹${draft.total_value_inr}. Kya main yeh order place kar doon?`
    );

    this.repo.appendCallEvent(callId, 'TRANSCRIPT_AGENT', { text, language: lang, state: session.state });
    return {
      call_id: callId,
      agent_text: text,
      language: lang,
      state: session.state,
      session,
      draft,
      tools_used: toolsUsed,
    };
  }

  private handleOutOfStock(callId: string, oosProduct: Product, lang: string, toolsUsed: string[]): TurnOutput {
    const session = this.repo.getCallSession(callId)!;
    const allBrandProducts = this.repo.listProducts().filter((p) => p.brand === oosProduct.brand && p.sku_id !== oosProduct.sku_id);
    const inStockAlt = allBrandProducts.find((p) => this.repo.checkInventory(session.retailer_id, p.sku_id).available_stock_units > 0);

    const text = inStockAlt
      ? this.localize(
          lang,
          `Sorry, ${oosProduct.product_name} (${oosProduct.pack_size}) is currently out of stock at your distributor. Would you like ${inStockAlt.product_name} (${inStockAlt.pack_size}) instead, which is in stock at INR ${inStockAlt.distributor_billing_price_inr}?`,
          `Maaf kijiye, ${oosProduct.product_name} (${oosProduct.pack_size}) abhi distributor ke paas out of stock hai. Iske badle ${inStockAlt.product_name} (${inStockAlt.pack_size}) ₹${inStockAlt.distributor_billing_price_inr} mein stock mein hai, kya woh bhejein?`
        )
      : this.localize(
          lang,
          `Sorry, ${oosProduct.product_name} (${oosProduct.pack_size}) is currently out of stock at your distributor.`,
          `Maaf kijiye, ${oosProduct.product_name} (${oosProduct.pack_size}) abhi distributor ke paas out of stock hai.`
        );

    const updated = this.repo.updateCallSession(callId, { state: 'DISCOVERY' });
    this.repo.appendCallEvent(callId, 'TRANSCRIPT_AGENT', { text, language: lang, state: updated.state });
    return {
      call_id: callId,
      agent_text: text,
      language: lang,
      state: updated.state,
      session: updated,
      draft: this.repo.getOrderDraft(callId)!,
      tools_used: toolsUsed,
    };
  }

  private findProductInText(text: string): Product[] {
    const lower = text.toLowerCase();
    const all = this.repo.listProducts();

    // Direct SKU ID mention
    const skuMatch = text.match(/\bP\d{3}\b/i);
    if (skuMatch) {
      const found = all.find((p) => p.sku_id.toLowerCase() === skuMatch[0].toLowerCase());
      if (found) return [found];
    }

    const brands = ['parachute', 'saffola', 'livon', 'set wet', 'nihar'];
    const mentionedBrand = brands.find((b) => lower.includes(b));
    if (!mentionedBrand) return [];

    // Filter by brand first
    let candidates = all.filter((p) => p.brand.toLowerCase() === mentionedBrand);

    // Narrow by sub-product keywords
    const subKeywords = ['jasmine', 'aloe', 'gold', 'active', 'masala', 'oats', 'honey', 'peanut', 'serum', 'gel', 'deodorant', 'cream', 'coconut'];
    for (const kw of subKeywords) {
      if (lower.includes(kw)) {
        const narrowed = candidates.filter((p) => p.product_name.toLowerCase().includes(kw));
        if (narrowed.length > 0) candidates = narrowed;
      }
    }

    // Narrow by pack size
    const packMatch = lower.match(/\b(500\s*ml|200\s*ml|100\s*ml|50\s*ml|150\s*ml|1\s*litre|5\s*litre|500\s*g|1\s*kg|40\s*g|250\s*g|100\s*g|340\s*g)\b/i);
    if (packMatch) {
      const normPack = packMatch[1].replace(/\s+/g, ' ').toLowerCase();
      const narrowed = candidates.filter((p) => p.pack_size.toLowerCase() === normPack);
      if (narrowed.length > 0) candidates = narrowed;
    }

    return candidates;
  }

  private extractQuantity(lower: string): number | null {
    // Strip pack sizes before looking for order quantity so "500 ml" isn't read as qty 500
    const stripped = lower.replace(/\b(500|200|100|50|150|250|340|40|1|5)\s*(ml|g|kg|litre|liter|l)\b/gi, ' ');
    // Check explicit quantity patterns
    const matches = [...stripped.matchAll(/\b(\d+)\b/g)];
    if (matches.length > 0) {
      return Number(matches[matches.length - 1][1]);
    }
    // Special case: "10 litre" for Saffola Gold 1-litre pack
    const litreQty = lower.match(/\b(\d+)\s*(?:litre|litres|liter|liters)\b/i);
    if (litreQty && lower.includes('saffola') && Number(litreQty[1]) !== 1 && Number(litreQty[1]) !== 5) {
      return Number(litreQty[1]);
    }
    return null;
  }

  private detectLanguageSwitch(text: string, currentLang: string, hint?: string): string {
    if (hint) return hint;
    const hasDevanagari = /[\u0900-\u097F]/.test(text);
    if (hasDevanagari) return 'Hindi';
    const hinglishMarkers = /\b(haan|nahi|chahiye|dijiye|kya|bataiye|kitna|baad mein|abhi|dhanyavaad|kar do)\b/i;
    if (hinglishMarkers.test(text)) return 'Hindi';
    const englishMarkers = /\b(please|send|want|pieces|confirm|cancel|callback|order|switch to english|in english)\b/i;
    if (englishMarkers.test(text) && !hinglishMarkers.test(text)) return 'English';
    return currentLang;
  }

  private buildGreeting(retailerName: string, language: string): string {
    if (language.toLowerCase() === 'hindi') {
      return `Namaste ${retailerName}! Main Marico se AI sales assistant bol raha hoon. Aapki dukaan ke naye stock aur order ke liye call kiya hai. Kya abhi do minute baat kar sakte hain?`;
    }
    return `Hello ${retailerName}! I am calling from Marico regarding your store's product replenishment. Is this a good time to talk for two minutes?`;
  }

  private localize(language: string, en: string, hi: string): string {
    return language.toLowerCase() === 'hindi' ? hi : en;
  }
}
