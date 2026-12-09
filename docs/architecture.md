# Product & Technology Architecture

## 1. System Architecture
The prototype uses a **modular monolith** with strict separation between conversational intelligence (LLM / NLU) and deterministic business logic (catalogue, distributor-mapped inventory, billing price, unit rules, and order persistence):

- **Voice & Web Client (`apps/web`)**: React + TypeScript call console using browser `SpeechRecognition` and `speechSynthesis` (with optional OpenAI Whisper/TTS via `apps/api`).
- **Conversation Orchestrator (`packages/conversation`)**: Enforces explicit state transitions (`CALL_CHECK` → `INTRODUCTION` → `DISCOVERY` → `PRODUCT_RESOLUTION` → `QUANTITY_CAPTURE` → `VALIDATION` → `ORDER_REVIEW` → `AWAITING_CONFIRMATION` → `ORDER_CREATED` → `CLOSED`).
- **Deterministic Business Core (`packages/data`)**:
  - **Call Eligibility**: Blocks `Do_Not_Call_Flag = Yes` unconditionally; checks `Preferred_Calling_Window`.
  - **Inventory & Pricing**: Queries `distributor_inventory` strictly by `retailers.distributor_id` (snapshot dated `2026-11-20`), rejects quantities above `Available_Stock_Units`, and prices exclusively using `Distributor_Billing_Price_INR` (never `MRP_INR`).
  - **Order Safety**: Any draft edit increments `draft_version` and invalidates prior read-back/confirmation. Orders are persisted in a database transaction only from `AWAITING_CONFIRMATION`.

## 2. Business Logic Summary
- **When to call**: `Do_Not_Call_Flag == 'No'` and current time is within `Preferred_Calling_Window`.
- **What to recommend**: `Purchase_History` joined with `Product_Master` and `Distributor_Inventory`, ranked by `average_monthly_quantity_units * (0.5 + days_since_last_order / purchase_frequency_days)`.
- **When to cross-sell**: Uses `Retailer_Preferences.Cross_Sell_Opportunity`, verifies in-stock availability at the mapped distributor, offers at most once per call, and respects refusal immediately.
- **When to escalate**: Complaints (`CS06`), explicit human requests (`CS10`), or unresolved/stale inventory.

## 3. Scale-Out Roadmap: 5 Lakh (500,000) Outlets/Day
- **Capacity Sizing**: `average_concurrency = (500,000 * 90s) / (8 * 3600s) ≈ 1,563` average concurrent sessions before peak-hour concentration and retry headroom.
- **Architecture Evolution**:
  1. Partitioned campaign scheduler (by region, distributor, calling window, DNC status).
  2. Durable message queue with bounded concurrency, idempotency keys, and dead-letter handling.
  3. Consent-based SIP/telephony gateway with regional edge PoPs.
  4. Stateless voice session workers backed by Redis for active turn state and MySQL/PostgreSQL + event log for durable orders.
  5. Multi-provider LLM/STT/TTS routing with latency budgets, circuit breakers, and fallback providers.

## 4. Business Impact Measurement Framework
Track against baseline human telecalling:
- **Reach / Contact Rate** = Successfully reached ÷ eligible attempts
- **Order Conversion** = Confirmed orders ÷ eligible connected calls
- **Average Order Value (AOV)** = Total confirmed order value ÷ confirmed orders
- **Assortment Penetration** = Distinct SKUs ordered per retailer
- **Cost per Confirmed Order** = (Telephony + AI + Ops cost) ÷ confirmed orders
- **Escalation Rate** & **Order Accuracy**
