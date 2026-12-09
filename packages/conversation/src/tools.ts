import {
  CheckInventorySchema,
  ConfirmOrderSchema,
  CreateCallbackSchema,
  EscalateToHumanSchema,
  GetOrderSummarySchema,
  GetReplenishmentCandidatesSchema,
  GetRetailerContextSchema,
  RecordComplaintSchema,
  SearchProductsSchema,
  SetDoNotCallSchema,
  UpdateOrderDraftSchema,
  ValidateOrderLineSchema,
} from '@marico/domain';
import type { MaricoRepository } from '@marico/data';
import type { LLMToolDefinition } from '@marico/llm';

export const ALLOW_LISTED_TOOLS: LLMToolDefinition[] = [
  {
    name: 'get_retailer_context',
    description: 'Fetch retailer profile, preferred language, mapped distributor, preferences, DNC status, and inventory snapshot date.',
    parameters: {
      type: 'object',
      properties: { retailer_id: { type: 'string' } },
      required: ['retailer_id'],
    },
  },
  {
    name: 'get_replenishment_candidates',
    description: 'Get ranked historical SKUs and suggested quantities for replenishment. Suggestions only, not proof of shelf stock.',
    parameters: {
      type: 'object',
      properties: {
        retailer_id: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['retailer_id'],
    },
  },
  {
    name: 'search_products',
    description: 'Search Marico product catalogue by query, optional brand, or pack_size. Returns multiple matches if ambiguous.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        brand: { type: 'string' },
        pack_size: { type: 'string' },
      },
      required: ['query'],
    },
  },
  {
    name: 'check_inventory',
    description: "Check stock snapshot for a SKU at the retailer's mapped distributor.",
    parameters: {
      type: 'object',
      properties: {
        retailer_id: { type: 'string' },
        sku_id: { type: 'string' },
      },
      required: ['retailer_id', 'sku_id'],
    },
  },
  {
    name: 'validate_order_line',
    description: 'Validate MOQ, mapped distributor stock, and distributor billing price for a SKU and quantity.',
    parameters: {
      type: 'object',
      properties: {
        retailer_id: { type: 'string' },
        sku_id: { type: 'string' },
        quantity_units: { type: 'integer' },
      },
      required: ['retailer_id', 'sku_id', 'quantity_units'],
    },
  },
  {
    name: 'update_order_draft',
    description: 'Update order draft lines (quantity_units=0 removes a line). Increments draft_version and invalidates prior confirmation.',
    parameters: {
      type: 'object',
      properties: {
        call_id: { type: 'string' },
        draft_version: { type: 'integer' },
        changes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              sku_id: { type: 'string' },
              quantity_units: { type: 'integer' },
            },
            required: ['sku_id', 'quantity_units'],
          },
        },
      },
      required: ['call_id', 'draft_version', 'changes'],
    },
  },
  {
    name: 'get_order_summary',
    description: 'Get authoritative order draft lines and total in INR using distributor billing price.',
    parameters: {
      type: 'object',
      properties: {
        call_id: { type: 'string' },
        draft_version: { type: 'integer' },
      },
      required: ['call_id'],
    },
  },
  {
    name: 'confirm_order',
    description: 'Persist final order ONLY after complete read-back and explicit retailer confirmation.',
    parameters: {
      type: 'object',
      properties: {
        call_id: { type: 'string' },
        draft_version: { type: 'integer' },
        confirmation_event_id: { type: 'string' },
      },
      required: ['call_id', 'draft_version', 'confirmation_event_id'],
    },
  },
  {
    name: 'create_callback',
    description: 'Schedule a callback task when retailer is busy or requests a later call.',
    parameters: {
      type: 'object',
      properties: {
        retailer_id: { type: 'string' },
        call_id: { type: 'string' },
        requested_time: { type: 'string' },
        notes: { type: 'string' },
      },
      required: ['retailer_id', 'call_id', 'requested_time'],
    },
  },
  {
    name: 'record_complaint',
    description: 'Record a retailer complaint about a previous order or service.',
    parameters: {
      type: 'object',
      properties: {
        retailer_id: { type: 'string' },
        call_id: { type: 'string' },
        category: { type: 'string' },
        notes: { type: 'string' },
      },
      required: ['retailer_id', 'call_id', 'category', 'notes'],
    },
  },
  {
    name: 'escalate_to_human',
    description: 'Create a human sales representative follow-up task.',
    parameters: {
      type: 'object',
      properties: {
        retailer_id: { type: 'string' },
        call_id: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['retailer_id', 'call_id', 'reason'],
    },
  },
  {
    name: 'set_do_not_call',
    description: 'Persist Do-Not-Call preference and block future calls.',
    parameters: {
      type: 'object',
      properties: {
        retailer_id: { type: 'string' },
        call_id: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['retailer_id', 'call_id'],
    },
  },
];

export function executeAllowListedTool(
  repo: MaricoRepository,
  callId: string,
  toolName: string,
  rawArgs: Record<string, unknown>
): { ok: boolean; result: unknown } {
  try {
    let result: unknown;

    switch (toolName) {
      case 'get_retailer_context': {
        const args = GetRetailerContextSchema.parse(rawArgs);
        result = repo.getRetailerContext(args.retailer_id);
        break;
      }
      case 'get_replenishment_candidates': {
        const args = GetReplenishmentCandidatesSchema.parse(rawArgs);
        result = repo.getReplenishmentCandidates(args.retailer_id, args.limit);
        break;
      }
      case 'search_products': {
        const args = SearchProductsSchema.parse(rawArgs);
        result = repo.searchProducts(args.query, args.brand, args.pack_size);
        break;
      }
      case 'check_inventory': {
        const args = CheckInventorySchema.parse(rawArgs);
        result = repo.checkInventory(args.retailer_id, args.sku_id);
        break;
      }
      case 'validate_order_line': {
        const args = ValidateOrderLineSchema.parse(rawArgs);
        result = repo.validateOrderLine(args.retailer_id, args.sku_id, args.quantity_units);
        break;
      }
      case 'update_order_draft': {
        const args = UpdateOrderDraftSchema.parse(rawArgs);
        result = repo.updateOrderDraft(args.call_id, args.draft_version, args.changes);
        break;
      }
      case 'get_order_summary': {
        const args = GetOrderSummarySchema.parse(rawArgs);
        result = repo.getOrderDraft(args.call_id);
        break;
      }
      case 'confirm_order': {
        const args = ConfirmOrderSchema.parse(rawArgs);
        result = repo.confirmOrder(args.call_id, args.draft_version, args.confirmation_event_id);
        break;
      }
      case 'create_callback': {
        const args = CreateCallbackSchema.parse(rawArgs);
        result = repo.createCallback(args.retailer_id, args.call_id, args.requested_time, args.notes);
        break;
      }
      case 'record_complaint': {
        const args = RecordComplaintSchema.parse(rawArgs);
        result = repo.recordComplaint(args.retailer_id, args.call_id, args.category, args.notes);
        break;
      }
      case 'escalate_to_human': {
        const args = EscalateToHumanSchema.parse(rawArgs);
        result = repo.escalateToHuman(args.retailer_id, args.call_id, args.reason);
        break;
      }
      case 'set_do_not_call': {
        const args = SetDoNotCallSchema.parse(rawArgs);
        result = repo.setDoNotCall(args.retailer_id, args.call_id, args.reason);
        break;
      }
      default:
        throw new Error(`Tool "${toolName}" is not in the backend allow-list.`);
    }

    repo.appendCallEvent(callId, 'TOOL_CALL', {
      tool: toolName,
      arguments: rawArgs,
      status: 'OK',
    });

    return { ok: true, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    repo.appendCallEvent(callId, 'TOOL_CALL', {
      tool: toolName,
      arguments: rawArgs,
      status: 'ERROR',
      error: message,
    });
    return { ok: false, result: { error: message } };
  }
}
