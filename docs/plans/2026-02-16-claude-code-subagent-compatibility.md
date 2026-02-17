I'm using the writing-plans skill to create the implementation plan.

# Claude Code Subagent Compatibility Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Enable Claudex to host Claude Code subagents/parallel agents by importing their metadata, exposing them through the gateway/adaptor, and keeping requests resilient when metadata is missing.

**Architecture:** Build a shared `SubagentRegistry` that mirrors Claude Code's manifest folders, use it to decorate the gateway's Anthropic tooling catalog and the Codex adapter's dynamic tool stack, and layer in controlled fallbacks plus optional parallel execution once metadata-driven orchestration becomes available.

**Tech Stack:** TypeScript, Fastify, Codex JSON-RPC, Anthropic schemas (Zod), node:test (node:assert + node:fs), filesystem utilities for ~/.claude/agents.

**Immediate vs Longer-term:**
- Immediate: reliably discover subagent manifests, decorate runtime tooling with that metadata, and ensure every request still functions when the metadata is absent by falling back to the base agent/tool chain.
- Longer-term: materialize parallel-agent semantics (multiple subagent `tool_use`/`tool_result` cycles, diagnostics) once subagent discovery is wired, keeping the core experience cohesive before striving for concurrency.

---

### Task 1: Subagent discovery + manifest cache (Immediate)

**Files:**
- Create: `packages/claudex-gateway/src/subagent-registry.ts`
- Modify: `packages/claudex-gateway/src/index.ts`
- Test: `packages/claudex-gateway/test/subagent-registry.test.ts`

**Step 1: Write the failing test**
Add a node:test file that imports the future `SubagentRegistry`, points it at a temporary directory with a fake manifest (drop-in Markdown/YAML with `name`, `description`, `model`, `tools`), and asserts that the registry loads the manifest and exposes the normalized descriptor. The test should also expect that when no manifests exist, the registry yields an empty descriptor list.

**Step 2: Run test to verify it fails**
Run: `node --test packages/claudex-gateway/test/subagent-registry.test.ts`
Expected: FAIL because the registry module and loader do not exist yet.

**Step 3: Write minimal implementation**
Implement `subagent-registry.ts` to scan `process.env.CLAUDEX_SUBAGENT_PATH` (if set) and fallback to `~/.claude/agents` plus `packages/claudex-gateway/subagents` (to allow repo-vetted fixtures). Normalize discovered files (Markdown frontmatter or JSON) into `{id, name, description, tools, model, system_prompt}` descriptors, cache them per process, and export helpers to list all identifiers plus a lookup by alias. Update `src/index.ts` to instantiate the registry, log discovered subagents, and annotate the request metadata (e.g., add `subagent_id` when the Anthropic request arrives with CID, or default to `main` if no subagent query field is present). Ensure the registry exposes a `hasMetadata` check so fallback semantics can short-circuit when descriptors are missing.

**Step 4: Run test to verify it passes**
Run: `node --test packages/claudex-gateway/test/subagent-registry.test.ts`
Expected: PASS.

**Step 5: Commit**
```
git add packages/claudex-gateway/src/subagent-registry.ts packages/claudex-gateway/src/index.ts packages/claudex-gateway/test/subagent-registry.test.ts
git commit -m "feat(gateway): add subagent registry"
```

### Task 2: Decorate Codex/Anthropic tooling via subagent metadata (Immediate)

**Files:**
- Modify: `packages/codex-adapter/src/types.ts`
- Modify: `packages/codex-adapter/src/adapter.ts`
- Modify: `packages/claudex-gateway/src/index.ts`
- Test: `packages/codex-adapter/test/subagent-tools.test.ts`

**Step 1: Write the failing test**
Add a node:test that instantiates a `CodexAdapter` mock (using the adapter’s `runTurn` helpers) and asserts that when provided with `SubagentDescriptor` metadata, the adapter populates `dynamicTools` with a `subagent_task` tool for each descriptor; the tool’s schema should include the subagent’s `system_prompt`, declared tools, and target model.

**Step 2: Run test to verify it fails**
Run: `node --test packages/codex-adapter/test/subagent-tools.test.ts`
Expected: FAIL because the adapter still only accepts the default tool list.

**Step 3: Write minimal implementation**
Extend `types.ts` with `SubagentDescriptor`/`SubagentToolDef` types and adjust `runTurn` option preparation to merge `SubagentDescriptor` data into `CodexDynamicToolSpec[]`. Update `adapter.ts` to accept a new `subagentRegistry` option or helper (wiring through the gateway) and to set `dynamicTools` before sending `turn_start`. Modify the gateway request handler so that when a request provides `metadata.subagent` (or maps from a new header `x-claudex-subagent`), it passes the matched descriptor and the requested tool choices to the adapter. Ensure the metadata is logged so auditing can show which subagent ran. When the registry has no match but an `subagent` request exists, 
fall back to the base tool list while emitting a warning.

**Step 4: Run test to verify it passes**
Run: `node --test packages/codex-adapter/test/subagent-tools.test.ts`
Expected: PASS with descriptors emitted.

**Step 5: Commit**
```
git add packages/codex-adapter/src/types.ts packages/codex-adapter/src/adapter.ts packages/claudex-gateway/src/index.ts packages/codex-adapter/test/subagent-tools.test.ts
git commit -m "feat(adapter): wire subagent metadata into dynamic tools"
```

### Task 3: Robust fallback semantics when metadata is unavailable (Immediate)

**Files:**
- Modify: `packages/claudex-gateway/src/index.ts`
- Modify: `packages/claudex-cli/src/index.ts`
- Modify: `packages/claudex-cli/src/state.ts`
- Test: `packages/e2e/src/smoke.test.ts` (extend existing file)

**Step 1: Write the failing test**
Extend `packages/e2e/src/smoke.test.ts` with a scenario that sets `CLAUDEX_SUBAGENT_PATH` to a non-existent directory, launches `claudex` (e.g., `node packages/claudex-cli/dist/index.js status`), and asserts the CLI still returns `effective_default_engine` plus a diagnostics entry indicating fallback to the base agent.

**Step 2: Run test to verify it fails**
Run: `npm run -w @claudex/e2e test -- --test-name PatternNotMatching` (or simply `npm test` if flags are not supported).
Expected: FAIL because the CLI currently drops diagnostics and will error when metadata is requested.

**Step 3: Write minimal implementation**
In `claudex-gateway/src/index.ts`, when `SubagentRegistry` returns no descriptors for a requested ID, default to the main descriptor (which mirrors Claude’s base agent). Add explicit diagnostics to the gateway log context (e.g., `subagent_fallback: true`), and update the CLI (`src/index.ts`) so that `renderStatus` surfaces `last_state.last_probe?.diagnostics` when fallback occurs. In `state.ts`, persist whether fallback happened so future `status`/`doctor` commands know `codex` is still reachable even without metadata. This ensures that requests still succeed and the CLI is honest about the missing metadata.

**Step 4: Run test to verify it passes**
Run: `npm test`
Expected: PASS, with the new scenario confirming fallback logging/state updates.

**Step 5: Commit**
```
git add packages/claudex-gateway/src/index.ts packages/claudex-cli/src/index.ts packages/claudex-cli/src/state.ts packages/e2e/src/smoke.test.ts
git commit -m "feat(cli): surface subagent fallback diagnostics"
```

### Task 4: Parallel agent orchestration (Longer-term)

**Files:**
- Modify: `packages/claudex-gateway/src/index.ts`
- Modify: `packages/codex-adapter/src/adapter.ts`
- Modify: `packages/codex-adapter/src/types.ts`
- Modify: `packages/e2e/src/smoke.test.ts`

**Step 1: Write the failing test**
Add a test in `packages/e2e/src/smoke.test.ts` (or a new e2e fixture) that simulates an Anthropic request with a `parallel_agent` flag/metadata, expects the gateway to emit multiple `tool_use` blocks within the same response, and ensures that corresponding `tool_result` blocks stream back in order. The test should also verify that the gateway tags the response with the subagent correlation ID so the CLI can log it.

**Step 2: Run test to verify it fails**
Run: `npm test`
Expected: FAIL because current gateway only emits single tool (sequential) and lacks parallel bookkeeping.

**Step 3: Write minimal implementation**
- Extend `adapter.ts` to collect multiple `DynamicToolCall` entries per turn (if `metadata.parallel_agents` or `disable_parallel_tool_use` is false) and await all of them before concluding the turn, while streaming each `tool_result` block tagged by `subagent_id`/`callId`. Use the registry metadata to know which instruments should run in parallel (e.g., multiple subagent descriptors). `RunTurnOptions` should now carry `parallelToolLimit` and `subagentCorrelationId` fields.
- Update the gateway to recognize the `parallel_agent` metadata, pass it to the adapter, and emit SSE events that include `content_block_start/stop` for each parallel subagent (matching Claude Code’s SSE spec). Log the correlation IDs and durations to aid debugging.
- Adjust `packages/e2e/src/smoke.test.ts` to expect the parallel behavior.

**Step 4: Run test to verify it passes**
Run: `npm test`
Expected: PASS with the new parallel-agent scenario verifying concurrent tool usage.

**Step 5: Commit**
```
git add packages/codex-adapter/src/adapter.ts packages/codex-adapter/src/types.ts packages/claudex-gateway/src/index.ts packages/e2e/src/smoke.test.ts
git commit -m "feat(adapter): support parallel subagent orchestrations"
```
