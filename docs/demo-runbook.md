# Live Demo Runbook

## Pre-Demo Verification
1. Ensure database is seeded: `npm run import-data` (100 retailers, 20 SKUs, 1,000 purchase history rows, 200 inventory rows, 100 preferences, 19 scenarios).
2. Run automated suite: `npm test` (verifies all 24 unit and `CS01`–`CS19` scenario tests pass).
3. Start API (`npm run dev:api`) and Web UI (`npm run dev:web`), then open `http://localhost:5173`.

## Recommended Live Walkthrough
1. **DNC Gating**: Select `R001` (`Do_Not_Call_Flag = Yes`) and click **Start Simulated Call** → Verify call is blocked.
2. **Eligible Call & Replenishment**: Select `R002` or `R003` (`Do_Not_Call_Flag = No`) → Start call → Hear/see greeting in `Hindi`.
3. **Order Capture & Cross-Sell**: Speak or click `"Haan bataiye, Parachute 500 ml ke 10 pieces bhej dijiye."` → Observe `Order Draft (v1)` at ₹176/unit and single cross-sell suggestion.
4. **Mid-Call Edit & Version Invalidation**: Say `"Actually make it 15 pieces of Parachute 500 ml."` → Observe `Order Draft (v2)` and fresh complete read-back.
5. **Explicit Confirmation**: Say `"Yes, confirm the order."` → Observe `ORDER_CREATED`, Order ID, and structured Order JSON.
6. **Surprise Exception**: Demonstrate `"Send 2 boxes of Parachute"` (box-vs-piece clarification) or `"I am busy, call me after 5 PM"` (callback task).
