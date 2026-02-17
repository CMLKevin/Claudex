# Claude Code Gap Audit Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Eliminate blocking gaps so Claudex truly surfaces Claude Code's agentic tooling (web search, parallel tool use, dynamic tool execution) plus predictable logging and engine defaults.

**Architecture:** Expand the gateway/adaptor chain to treat tool calls as first-class RPCs with a pluggable executor, mirror Claude Code counterparty semantics (tool_result blocks, parallel tool sets, web-search tool), and keep the CLI's engine router resilient via explicit fallbacks and richer diagnostics.

**Tech Stack:** TypeScript, Node.js, Fastify, Zod schemas, native CLI helpers, and Node test runner.

---

### Task 1: Survive multiple dynamic tool calls with real results

**Files:**
- Modify: `packages/codex-adapter/src/adapter.ts`
- Modify: `packages/codex-adapter/src/types.ts`
- Create: `packages/codex-adapter/src/tool-executor.ts`
- Test: `packages/codex-adapter/test/dynamic-tool-execution.test.ts`

**Step 1: Write the failing test**
Add a unit test that instantiates `CodexAdapter` with a fake dynamic tool pool and asserts that `onDynamicToolCall` is invoked for each tool, that tool results are forwarded back as `tool_result` items, and that the adapter interrupts the turn only after the configured `maxCapturedToolCalls`.

**Step 2: Run test to verify it fails**
Run: `npm run -w @claudex/codex-adapter test`
Expected: FAIL because adapter still returns placeholder content and ignores ordered tool responses.

**Step 3: Write minimal implementation**
- Extract tool execution plumbing into a new `tool-executor.ts` that can dispatch to registered implementations (starting with a stub WebSearch executor) and produce typed `DynamicToolResult` content items.
- Update `handleServerRequest` and `DynamicToolCall` handling to await the executor, emit structured `tool_result` metadata, and only interrupt when the executor signals completion or `maxCapturedToolCalls` exceeded.
- Strengthen `types.ts` to capture tool metadata (input schema IDs, executor identifiers) so the gateway can surface the rich tool catalog that Claude Code expects.

**Step 4: Run tests to verify it passes**
Run: `npm run -w @claudex/codex-adapter test`
Expected: PASS and the new unit test confirms multiple tool runs are captured and returned.

**Step 5: Commit**
```
git add packages/codex-adapter/src/adapter.ts packages/codex-adapter/src/types.ts packages/codex-adapter/src/tool-executor.ts packages/codex-adapter/test/dynamic-tool-execution.test.ts
git commit -m "feat(adapter): add structured tool executor"
```

### Task 2: Full Claude Code gateway support (web search + parallel agents)

**Files:**
- Modify: `packages/claudex-gateway/src/index.ts`
- Create: `packages/claudex-gateway/src/tools/web-search.ts`
- Test: `packages/e2e/src/smoke.test.ts` (new scenarios)

**Step 1: Write the failing test**
Extend the e2e suite with two scenarios: (a) a request that allows parallel tool execution and expects multiple `tool_use` blocks plus matching `tool_result` streaming, and (b) a request that triggers the new `WebSearch` tool and verifies citations are injected into the response.

**Step 2: Run test to verify it fails**
Run: `npm run -w @claudex/e2e test`
Expected: FAIL because the gateway currently only emits one generic tool_use block, never exercises WebSearch, and ignores parallel tool semantics described in Anthropic docs (see Claude tool use and parallel tool use references).citeturn0search5turn0search6

**Step 3: Write minimal implementation**
- Wire the gateway to delegate dynamic tools to the new executor so captured `tool_use` blocks include concrete names and encoded args; route to `web-search.ts` for allowed search queries (mirrors Claude Code Web Search tool flow).citeturn0search0
- Respect `disable_parallel_tool_use`, `tool_choice`, and the `parallel` agent request patterns documented for Claude so multiple tools can be returned in one assistant response and the following user message contains the matching `tool_result` sequence. Ensure SSE streaming emits `content_block_start`/`stop` events for each tool in parallel.citeturn0search5
- Log aggregated tool call metadata (names, order, durations) and the resolved `tool_choice` decision so diagnosis mirrors Claude Code tracking described in composio’s Parallel MCP integration notes.citeturn0search4

**Step 4: Run tests to verify it passes**
Run: `npm run -w @claudex/e2e test`
Expected: PASS and both new scenarios confirm the gateway produces multiple tool uses/ results plus the WebSearch citations.

**Step 5: Commit**
```
git add packages/claudex-gateway/src/index.ts packages/claudex-gateway/src/tools/web-search.ts packages/e2e/src/smoke.test.ts
git commit -m "feat(gateway): add parallel agent and web search handling"
```

### Task 3: Improve diagnostics/logging for production-grade Claude Code parity

**Files:**
- Modify: `packages/claudex-cli/src/logger.ts`
- Modify: `packages/claudex-cli/src/index.ts`
- Modify: `packages/claudex-gateway/src/index.ts`

**Step 1: Write the failing test**
Add assertions (unit or smoke) that create a temporary log directory, run `claudex status`/`claudex doctor --engine codex`, and inspect the log entries to confirm request IDs, tool metadata, and injection diagnostics are all emitted.

**Step 2: Run test to verify it fails**
Run: `npm run -w @claudex/e2e test` (the new metadata assertions will fail because logs currently only record basic CLI events). Expected: FAIL.

**Step 3: Write minimal implementation**
- Enrich `createCliLogger` so each entry includes request IDs, associated CLI commands, and the gateway URL plus diag tags; rotate logs per request when `--engine codex` is active.
  - In `index.ts`, log engine resolution steps/ fallbacks (flag precedence, config value) before launching and record any fallback from codex injection to native `claude`. Capture more structured `state` updates (e.g., `last_probe` summary). Do the same inside `startClaudexGateway` for incoming `/v1/messages` to track `tool_choice` decisions and `tool_use` counts.

**Step 4: Run tests to verify it passes**
Run: `npm run -w @claudex/e2e test`
Expected: PASS with new log inspection assertions satisfied.

**Step 5: Commit**
```
git add packages/claudex-cli/src/logger.ts packages/claudex-cli/src/index.ts packages/claudex-gateway/src/index.ts packages/e2e/src/smoke.test.ts
git commit -m "chore(cli): add richer logging and diagnostics"
```

### Task 4: Harden default-engine behavior and failure handling

**Files:**
- Modify: `packages/claudex-cli/src/index.ts`
- Modify: `packages/claudex-cli/src/config.ts`
- Modify: `packages/claudex-cli/src/state.ts`
- Test: `packages/e2e/src/smoke.test.ts`

**Step 1: Write the failing test**
Augment the e2e suite to cover two scenarios: (a) `CLAUDEX_ENGINE` and persisted config default override the CLI flag as expected, (b) when `codex` mode fails (e.g., injection unavailable), `claudex` exits with fallback to `claude` and records the diagnostic in `~/.claudex/state.json`.

**Step 2: Run test to verify it fails**
Run: `npm run -w @claudex/e2e test`
Expected: FAIL because state/config logging currently only records last mode and does not reflexively fallback or store the failure details in a normal `claudex` run.

**Step 3: Write minimal implementation**
- In `resolveEngine`, expose more granular telemetry (flags, env, config) and emit them to the logger; add CLI-time validation that `codex` fallback writes a structured error and optionally offers `--engine claude` fallback.
- Update `config.ts`/`state.ts` so `claudex config` can store metadata around failure counts or last successful codex probe, enabling guided engine switching.
  - Ensure `launchClaude` writes `fast_path` fields (e.g., `last_probe` summary) so the doctor/status commands can detect mismatched default engines before user launches.

**Step 4: Run tests to verify it passes**
Run: `npm run -w @claudex/e2e test`
Expected: PASS and both new edge cases validate the improved defaults/ fallback telemetry.

**Step 5: Commit**
```
git add packages/claudex-cli/src/index.ts packages/claudex-cli/src/config.ts packages/claudex-cli/src/state.ts packages/e2e/src/smoke.test.ts
git commit -m "fix(cli): harden engine resolution and fallback"
```
