# Marico AI General Trade Telecalling Agent

Functional prototype of an AI-powered General Trade telecalling agent built from `Marico_Candidate_Challenge (002).docx`, `Marico_AI_Telecalling_Implementation_Design.docx`, and `Marico_Synthetic_Data.xlsx`.

## Architecture Overview

- **`apps/api`**: Express + TypeScript backend API, Zod-validated allow-listed tool executor, and conversation orchestrator.
- **`apps/web`**: React + TypeScript + Vite operator/evaluator call console with two-way voice (Web Speech API) and text simulation, live order draft, tool audit log, and structured Order JSON.
- **`packages/domain`**: Shared TypeScript entities, Zod schemas, and conversation state machine (`CALL_CHECK` → `INTRODUCTION` → `DISCOVERY` → `PRODUCT_RESOLUTION` → `QUANTITY_CAPTURE` → `VALIDATION` → `ORDER_REVIEW` → `AWAITING_CONFIRMATION` → `ORDER_CREATED` → `CLOSED`).
- **`packages/data`**: SQLite (`node:sqlite`) schema, workbook importer, and deterministic business services (DNC gating, distributor-mapped inventory, billing price calculation, replenishment ranking, versioned order drafts, transactional order confirmation).
- **`packages/conversation`**: Turn orchestrator with deterministic rule-based NLU/dialogue policy and optional external LLM tool-calling loop.
- **`packages/llm`**: Pluggable LLM adapter supporting Google Gemini, OpenAI, or deterministic fallback (`LLM_PROVIDER=auto|gemini|openai|mock`).
- **`packages/voice`**: Pluggable STT/TTS adapter supporting OpenAI Whisper/TTS or browser Web Speech API fallback.
- **`scripts/import-workbook`**: Imports `Marico_Synthetic_Data.xlsx` into SQLite and outputs a data-quality report.

## Quick Start

1. **Install dependencies**:
   ```bash
   npm install
   ```
2. **Import synthetic workbook**:
   ```bash
   npm run import-data
   ```
3. **Configure environment (optional)**:
   Copy `.env.example` to `.env`. Without API keys, the prototype runs in deterministic mode with browser Web Speech API voice support.
4. **Run tests (unit + all 19 `Call_Scenarios` CS01–CS19)**:
   ```bash
   npm test
   ```
5. **Start Backend & Frontend**:
   ```bash
   npm run dev:api
   ```
   In a second terminal:
   ```bash
   npm run dev:web
   ```
   Open `http://localhost:5173`.
