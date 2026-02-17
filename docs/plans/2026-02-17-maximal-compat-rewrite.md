# Maximal Claude-Code Compatibility Rewrite Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Rewrite the bridge so GPT-5.3-codex (high reasoning) can support full Claude Code style workflows: robust tool calls, web search, approval/elicitation handling, better streaming, richer protocol mapping, and higher reliability under concurrency.

**Architecture:** Expand protocol contracts first, then harden adapter runtime (typed options, approvals, concurrency, timeout/cancellation handling), then upgrade gateway orchestration (server tool registry, streaming/backpressure, output schema passthrough), then extend CLI config/doctor and comprehensive tests. Changes are staged to keep each layer compiling independently.

**Tech Stack:** TypeScript, Node.js, Fastify, Zod, native fetch, Node test runner.

---

### Task 1: Expand Anthropic protocol surface and structured mappings

**Files:**
- Modify: `packages/protocol-anthropic/src/index.ts`
- Modify: `packages/protocol-anthropic/src/index.test.ts`

**Step 1: Write failing tests**
Add schema tests for object-form `tool_choice`, richer stop reasons, and structured output config passthrough fields.

**Step 2: Run tests to verify failure**
Run: `npm run -w @claudex/protocol-anthropic test`
Expected: FAIL until new schema fields/types exist.

**Step 3: Implement**
- Add object and string tool-choice compatibility parsing.
- Add structured output schema field support in request schema.
- Improve conversation-to-prompt rendering to preserve block structure markers.

**Step 4: Re-run tests**
Run: `npm run -w @claudex/protocol-anthropic test`
Expected: PASS.

**Step 5: Commit**
```bash
git add packages/protocol-anthropic/src/index.ts packages/protocol-anthropic/src/index.test.ts
git commit -m "feat(protocol): expand anthropic compatibility surface"
```

### Task 2: Add parser/resource hardening utilities

**Files:**
- Modify: `packages/protocol-codex/src/index.ts`
- Modify: `packages/protocol-codex/src/index.test.ts`

**Step 1: Write failing tests**
Add parser guard tests for oversized buffered input.

**Step 2: Run tests to verify failure**
Run: `npm run -w @claudex/protocol-codex test`
Expected: FAIL until parser guard exists.

**Step 3: Implement**
- Add bounded parser buffer size with explicit error.
- Keep existing content-length/newline parsing behavior unchanged.

**Step 4: Re-run tests**
Run: `npm run -w @claudex/protocol-codex test`
Expected: PASS.

**Step 5: Commit**
```bash
git add packages/protocol-codex/src/index.ts packages/protocol-codex/src/index.test.ts
git commit -m "feat(protocol-codex): add parser buffer safeguards"
```

### Task 3: Rewrite adapter runtime for approvals, concurrency, cancellation, and output schema

**Files:**
- Modify: `packages/codex-adapter/src/types.ts`
- Modify: `packages/codex-adapter/src/adapter.ts`

**Step 1: Write failing tests**
Add adapter-facing contract tests (or compile-level assertions) for new run-turn options and approval handling.

**Step 2: Run tests to verify failure**
Run: `npm run build`
Expected: FAIL until adapter and callers are updated.

**Step 3: Implement**
- Extend `RunTurnOptions` with output schema, approval policy, sandbox policy, abort/cancel hooks, and user-input/approval callbacks.
- Replace single active-turn assumptions with map-based turn tracking and bounded concurrency scheduling.
- Ensure timeout and client abort trigger `turn/interrupt` and listener cleanup.
- Replace hardcoded approval-deny responses with policy/callback-driven responses.

**Step 4: Re-run build/tests**
Run: `npm run build`
Expected: PASS for adapter layer.

**Step 5: Commit**
```bash
git add packages/codex-adapter/src/types.ts packages/codex-adapter/src/adapter.ts
git commit -m "feat(adapter): approvals concurrency cancellation and output-schema support"
```

### Task 4: Upgrade gateway tool/runtime orchestration and streaming

**Files:**
- Modify: `packages/claudex-gateway/src/index.ts`
- Modify: `packages/claudex-gateway/src/tools/web-search.ts`
- Create: `packages/claudex-gateway/src/tools/server-tools.ts`
- Modify: `packages/claudex-gateway/src/index.test.ts`

**Step 1: Write failing tests**
Add tests for tool-choice object handling, domain-filter validation, and server-tool registry resolution.

**Step 2: Run tests to verify failure**
Run: `npm run -w @claudex/claudex-gateway test`
Expected: FAIL until new tool/runtime code exists.

**Step 3: Implement**
- Add robust tool-choice resolver for object/string forms.
- Add server-tool registry abstraction; keep web search and extensible fallbacks.
- Add timeout/retry hardening for web search and deterministic normalization.
- Pass structured output schema and policies from request into adapter.
- Improve streaming to support live deltas, heartbeat ping, and safe write/backpressure handling.

**Step 4: Re-run tests**
Run: `npm run -w @claudex/claudex-gateway test`
Expected: PASS.

**Step 5: Commit**
```bash
git add packages/claudex-gateway/src/index.ts packages/claudex-gateway/src/tools/web-search.ts packages/claudex-gateway/src/tools/server-tools.ts packages/claudex-gateway/src/index.test.ts
git commit -m "feat(gateway): rewrite tool orchestration and streaming reliability"
```

### Task 5: CLI config/doctor hardening and runtime policy plumb-through

**Files:**
- Modify: `packages/claudex-cli/src/config.ts`
- Modify: `packages/claudex-cli/src/index.ts`
- Modify: `packages/claudex-cli/src/doctor.ts`
- Modify: `packages/e2e/src/smoke.test.ts`

**Step 1: Write failing tests**
Add e2e/command tests for approval policy config + deterministic doctor output behavior.

**Step 2: Run tests to verify failure**
Run: `npm run -w @claudex/e2e test`
Expected: FAIL until CLI flow updates are in place.

**Step 3: Implement**
- Extend config with approval defaults and safe parsing.
- Harden engine parsing and doctor release checks with timeout/retry.
- Pass configured approval policy into gateway startup.

**Step 4: Re-run tests**
Run: `npm run -w @claudex/e2e test`
Expected: PASS.

**Step 5: Commit**
```bash
git add packages/claudex-cli/src/config.ts packages/claudex-cli/src/index.ts packages/claudex-cli/src/doctor.ts packages/e2e/src/smoke.test.ts
git commit -m "feat(cli): plumb approval policy and harden doctor/runtime behavior"
```

### Task 6: Full verification and documentation updates

**Files:**
- Modify: `README.md`
- Create: `docs/research/2026-02-17-rewrite-execution-summary.md`

**Step 1: Run full verification suite**
Run:
- `npm run build`
- `npm test`

Expected: PASS with expanded compatibility coverage.

**Step 2: Implement docs updates**
- Document new compatibility capabilities and known constraints.
- Summarize completed rewrite milestones and test evidence.

**Step 3: Re-run verification**
Run full build and tests again.
Expected: PASS.

**Step 4: Commit**
```bash
git add README.md docs/research/2026-02-17-rewrite-execution-summary.md
git commit -m "docs: publish maximal compatibility rewrite summary"
```
