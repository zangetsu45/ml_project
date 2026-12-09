import { z } from 'zod';

// ============================================================================
// Core Reference Entities (from Marico_Synthetic_Data.xlsx)
// ============================================================================

export interface Retailer {
  retailer_id: string;
  retailer_name: string;
  city: string;
  state: string;
  preferred_language: string;
  outlet_type: string;
  retailer_segment: string;
  distributor_id: string;
  synthetic_contact_id: string;
  estimated_monthly_sales_inr: number;
}

export interface Product {
  sku_id: string;
  brand: string;
  product_name: string;
  pack_size: string;
  category: string;
  mrp_inr: number;
  distributor_billing_price_inr: number;
  selling_unit: string;
  moq_units: number;
}

export interface PurchaseHistoryItem {
  transaction_id: string;
  retailer_id: string;
  sku_id: string;
  order_date: string;
  last_order_quantity_units: number;
  previous_order_quantity_units: number;
  average_monthly_quantity_units: number;
  days_since_last_order: number;
}

export interface DistributorInventoryItem {
  distributor_id: string;
  sku_id: string;
  available_stock_units: number;
  stock_status: string;
  last_updated: string;
}

export interface RetailerPreferences {
  retailer_id: string;
  preferred_calling_window: string;
  preferred_language: string;
  preferred_brands: string;
  purchase_frequency_days: number;
  typical_order_value_inr: number;
  cross_sell_opportunity: string;
  do_not_call_flag: 'Yes' | 'No';
}

export interface ScenarioFixture {
  scenario_id: string;
  scenario_name: string;
  retailer_statement_or_setup: string;
  expected_agent_behaviour: string;
  pass_criteria: string;
}

// ============================================================================
// Conversation & Order State Machine
// ============================================================================

export const CONVERSATION_STATES = [
  'CALL_CHECK',
  'INTRODUCTION',
  'DISCOVERY',
  'PRODUCT_RESOLUTION',
  'QUANTITY_CAPTURE',
  'VALIDATION',
  'ORDER_REVIEW',
  'AWAITING_CONFIRMATION',
  'ORDER_CREATED',
  'CALLBACK',
  'ESCALATION',
  'DECLINED',
  'BLOCKED',
  'CLOSED',
] as const;

export type ConversationState = (typeof CONVERSATION_STATES)[number];

export const ALLOWED_STATE_TRANSITIONS: Record<ConversationState, readonly ConversationState[]> = {
  CALL_CHECK: ['INTRODUCTION', 'BLOCKED', 'CALLBACK'],
  INTRODUCTION: [
    'DISCOVERY',
    'PRODUCT_RESOLUTION',
    'QUANTITY_CAPTURE',
    'VALIDATION',
    'ORDER_REVIEW',
    'CALLBACK',
    'DECLINED',
    'ESCALATION',
    'BLOCKED',
  ],
  DISCOVERY: ['PRODUCT_RESOLUTION', 'ORDER_REVIEW', 'ESCALATION', 'CALLBACK', 'DECLINED'],
  PRODUCT_RESOLUTION: ['QUANTITY_CAPTURE', 'DISCOVERY', 'PRODUCT_RESOLUTION', 'VALIDATION', 'ESCALATION', 'CALLBACK', 'DECLINED'],
  QUANTITY_CAPTURE: ['VALIDATION', 'PRODUCT_RESOLUTION', 'QUANTITY_CAPTURE', 'ESCALATION', 'CALLBACK', 'DECLINED'],
  VALIDATION: ['ORDER_REVIEW', 'PRODUCT_RESOLUTION', 'QUANTITY_CAPTURE', 'DISCOVERY', 'ESCALATION', 'CALLBACK'],
  ORDER_REVIEW: ['AWAITING_CONFIRMATION', 'DISCOVERY', 'PRODUCT_RESOLUTION', 'QUANTITY_CAPTURE', 'VALIDATION', 'DECLINED', 'CALLBACK', 'ESCALATION'],
  AWAITING_CONFIRMATION: ['ORDER_CREATED', 'ORDER_REVIEW', 'DISCOVERY', 'PRODUCT_RESOLUTION', 'QUANTITY_CAPTURE', 'VALIDATION', 'DECLINED', 'CALLBACK', 'ESCALATION'],
  ORDER_CREATED: ['CLOSED', 'DISCOVERY'],
  CALLBACK: ['CLOSED'],
  ESCALATION: ['CLOSED'],
  DECLINED: ['CLOSED'],
  BLOCKED: ['CLOSED'],
  CLOSED: [],
};

// ============================================================================
// Transactional Entities
// ============================================================================

export interface OrderDraftLine {
  sku_id: string;
  brand: string;
  product_name: string;
  pack_size: string;
  selling_unit: string;
  quantity_units: number;
  unit_price_inr: number;
  line_total_inr: number;
  available_stock_units: number;
  moq_units: number;
  stock_last_updated: string;
  valid: boolean;
  validation_error?: string;
}

export interface OrderDraft {
  call_id: string;
  retailer_id: string;
  distributor_id: string;
  draft_version: number;
  lines: OrderDraftLine[];
  total_value_inr: number;
  read_back_completed: boolean;
  confirmation_event_id: string | null;
  updated_at: string;
}

export interface CallSession {
  call_id: string;
  retailer_id: string;
  distributor_id: string;
  started_at: string;
  ended_at: string | null;
  status: 'ACTIVE' | 'COMPLETED' | 'BLOCKED';
  state: ConversationState;
  language: string;
  identity_verified: boolean;
  cross_sell_offered: boolean;
  cross_sell_declined: boolean;
  outcome: string | null;
  draft_version: number;
}

export type CallEventType =
  | 'CALL_STARTED'
  | 'CALL_BLOCKED'
  | 'TRANSCRIPT_RETAILER'
  | 'TRANSCRIPT_AGENT'
  | 'TOOL_CALL'
  | 'STATE_TRANSITION'
  | 'DRAFT_UPDATED'
  | 'READ_BACK'
  | 'ORDER_CONFIRMED'
  | 'CALLBACK_CREATED'
  | 'COMPLAINT_RECORDED'
  | 'ESCALATED'
  | 'DNC_SET'
  | 'MARKET_INSIGHT'
  | 'CALL_ENDED';

export interface CallEvent {
  event_id: string;
  call_id: string;
  event_type: CallEventType;
  payload_json: string;
  created_at: string;
}

export interface OrderItem {
  order_item_id: string;
  order_id: string;
  sku_id: string;
  product_name: string;
  pack_size: string;
  quantity_units: number;
  selling_unit: string;
  unit_price_inr: number;
  line_total_inr: number;
}

export interface Order {
  order_id: string;
  call_id: string;
  retailer_id: string;
  distributor_id: string;
  status: 'CONFIRMED';
  total_value_inr: number;
  confirmed_at: string;
  items: OrderItem[];
}

export interface FollowUpTask {
  task_id: string;
  retailer_id: string;
  call_id: string;
  task_type: 'CALLBACK' | 'COMPLAINT' | 'HUMAN_ESCALATION' | 'DNC_UPDATE' | 'MARKET_INSIGHT';
  scheduled_at: string | null;
  status: 'OPEN' | 'COMPLETED';
  category: string | null;
  notes: string;
  created_at: string;
}

// ============================================================================
// Tool Input Schemas (Zod) — Allow-listed Backend Tools
// ============================================================================

export const GetRetailerContextSchema = z.object({
  retailer_id: z.string().min(1),
});

export const GetReplenishmentCandidatesSchema = z.object({
  retailer_id: z.string().min(1),
  limit: z.number().int().min(1).max(10).optional().default(4),
});

export const SearchProductsSchema = z.object({
  query: z.string().min(1),
  brand: z.string().optional(),
  pack_size: z.string().optional(),
});

export const CheckInventorySchema = z.object({
  retailer_id: z.string().min(1),
  sku_id: z.string().min(1),
});

export const ValidateOrderLineSchema = z.object({
  retailer_id: z.string().min(1),
  sku_id: z.string().min(1),
  quantity_units: z.number().int().positive(),
});

export const DraftLineChangeSchema = z.object({
  sku_id: z.string().min(1),
  quantity_units: z.number().int().nonnegative(), // 0 removes the line
});

export const UpdateOrderDraftSchema = z.object({
  call_id: z.string().min(1),
  draft_version: z.number().int().nonnegative(),
  changes: z.array(DraftLineChangeSchema).min(1),
});

export const GetOrderSummarySchema = z.object({
  call_id: z.string().min(1),
  draft_version: z.number().int().nonnegative().optional(),
});

export const ConfirmOrderSchema = z.object({
  call_id: z.string().min(1),
  draft_version: z.number().int().positive(),
  confirmation_event_id: z.string().min(1),
});

export const CreateCallbackSchema = z.object({
  retailer_id: z.string().min(1),
  call_id: z.string().min(1),
  requested_time: z.string().min(1),
  notes: z.string().optional().default(''),
});

export const RecordComplaintSchema = z.object({
  retailer_id: z.string().min(1),
  call_id: z.string().min(1),
  category: z.string().min(1),
  notes: z.string().min(1),
});

export const EscalateToHumanSchema = z.object({
  retailer_id: z.string().min(1),
  call_id: z.string().min(1),
  reason: z.string().min(1),
});

export const SetDoNotCallSchema = z.object({
  retailer_id: z.string().min(1),
  call_id: z.string().min(1),
  reason: z.string().optional().default('Retailer requested Do Not Call'),
});

export const CreateCallRequestSchema = z.object({
  retailer_id: z.string().min(1),
  override_calling_window: z.boolean().optional().default(false),
  simulated_time: z.string().optional(), // HH:MM format for testing calling window
  scenario_id: z.string().optional(),
});

export const SubmitTurnRequestSchema = z.object({
  text: z.string().min(1),
  stt_confidence: z.number().min(0).max(1).optional().default(1.0),
  language_hint: z.string().optional(),
});
