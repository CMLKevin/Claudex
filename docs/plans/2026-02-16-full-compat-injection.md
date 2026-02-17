# Claudex Full Compatibility + Frictionless Engine Switching Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Improve Anthropic wire-compat behavior and add persistent, frictionless engine selection while keeping native Claude default and codex injection optional.

**Architecture:** Extend the Anthropic protocol schema and gateway mapping to honor key `/v1/messages` controls (`stop_sequences`, tool-choice toggles, and multi-tool responses), add safer stream/error semantics, and add a persistent CLI config layer for engine defaults. Keep no-fork/no-monkeypatch architecture and process-scoped env injection.

**Tech Stack:** TypeScript, Node.js, Fastify, Zod, Node test runner.

---

### Task 1: Add persistent CLI config for frictionless mode switching

**Files:**
- Create: `packages/claudex-cli/src/config.ts`
- Modify: `packages/claudex-cli/src/index.ts`
- Modify: `packages/claudex-cli/src/state.ts`
- Test: `packages/e2e/src/smoke.test.ts`

**Step 1: Write the failing test**
Add an e2e test that writes config default engine to `codex` and asserts resolved engine selection path uses it when `--engine` is omitted.

**Step 2: Run test to verify it fails**
Run: `npm run -w @claudex/e2e test`
Expected: FAIL because config module and resolution logic do not exist.

**Step 3: Write minimal implementation**
- Add config storage at `~/.claudex/config.json`.
- Add `claudex config` command to show/set default engine.
- Resolve launch engine via precedence: CLI flag > env var `CLAUDEX_ENGINE` > config default > `claude`.
- Show configured default in `claudex status`.

**Step 4: Run test to verify it passes**
Run: `npm run -w @claudex/e2e test`
Expected: PASS.

**Step 5: Commit**
```bash
git add packages/claudex-cli/src/config.ts packages/claudex-cli/src/index.ts packages/claudex-cli/src/state.ts packages/e2e/src/smoke.test.ts
git commit -m "feat(cli): add persistent default engine config"
```

### Task 2: Expand Anthropic request schema + compatibility controls

**Files:**
- Modify: `packages/protocol-anthropic/src/index.ts`
- Modify: `packages/protocol-anthropic/src/index.test.ts`

**Step 1: Write the failing test**
Add tests that validate parsing of `stop_sequences`, `tool_choice`, and `disable_parallel_tool_use`.

**Step 2: Run test to verify it fails**
Run: `npm run -w @claudex/protocol-anthropic test`
Expected: FAIL because schema fields are missing.

**Step 3: Write minimal implementation**
- Add compatible Zod fields for Anthropic control knobs.
- Extend prompt rendering to handle non-string system blocks deterministically.

**Step 4: Run test to verify it passes**
Run: `npm run -w @claudex/protocol-anthropic test`
Expected: PASS.

**Step 5: Commit**
```bash
git add packages/protocol-anthropic/src/index.ts packages/protocol-anthropic/src/index.test.ts
git commit -m "feat(protocol): support anthropic stop/tool choice controls"
```

### Task 3: Upgrade adapter tool capture to support multi-tool response mapping

**Files:**
- Modify: `packages/codex-adapter/src/types.ts`
- Modify: `packages/codex-adapter/src/adapter.ts`

**Step 1: Write the failing test**
Add test coverage for tool-call capture list behavior and bounded interruptions after max tool calls.

**Step 2: Run test to verify it fails**
Run: `npm run -w @claudex/protocol-codex test`
Expected: FAIL until adapter call-capture behavior is updated and surfaced.

**Step 3: Write minimal implementation**
- Replace single captured tool call with ordered capture list.
- Support capture policy: enabled + max tool calls.
- Interrupt turn only when max captured tool calls reached.

**Step 4: Run test to verify it passes**
Run: `npm run -w @claudex/protocol-codex test`
Expected: PASS.

**Step 5: Commit**
```bash
git add packages/codex-adapter/src/types.ts packages/codex-adapter/src/adapter.ts
git commit -m "feat(adapter): capture multiple dynamic tool calls"
```

### Task 4: Improve gateway Anthropic mapping behavior

**Files:**
- Modify: `packages/claudex-gateway/src/index.ts`

**Step 1: Write the failing test**
Add integration-style checks for:
- `tool_choice` behavior,
- multiple returned `tool_use` blocks,
- `stop_sequence` stop reason propagation,
- stream `event:error` emission path.

**Step 2: Run test to verify it fails**
Run: `npm test`
Expected: FAIL because current gateway only returns single tool call and ignores stop/tool controls.

**Step 3: Write minimal implementation**
- Apply tool-choice filtering and disable-parallel behavior.
- Map multiple captured tool calls to multiple `tool_use` blocks.
- Emulate stop-sequence truncation with deterministic stop reason/stop sequence in response and stream final delta.
- Add stream-safe error event emission.
- Improve `count_tokens` estimator to include system arrays and tools deterministically.

**Step 4: Run test to verify it passes**
Run: `npm test`
Expected: PASS.

**Step 5: Commit**
```bash
git add packages/claudex-gateway/src/index.ts
git commit -m "feat(gateway): improve anthropic compatibility for tools/stop sequences"
```

### Task 5: Validate full matrix and docs updates

**Files:**
- Modify: `README.md`

**Step 1: Write the failing test**
Run full project checks and live smoke commands as acceptance criteria; record failures.

**Step 2: Run test to verify it fails**
Run:
- `npm run build`
- `npm test`
- `./claudex doctor --engine codex`
- `./claudex --engine codex -p "Reply with exactly: compat-ok"`
Expected: Any mismatches identified before final cleanup.

**Step 3: Write minimal implementation**
- Update README with new `claudex config` command and engine-resolution precedence.
- Document compatibility caveats and improved behavior.

**Step 4: Run test to verify it passes**
Repeat all acceptance commands.
Expected: PASS.

**Step 5: Commit**
```bash
git add README.md docs/plans/2026-02-16-full-compat-injection.md
git commit -m "docs: add compatibility and engine config guidance"
```
