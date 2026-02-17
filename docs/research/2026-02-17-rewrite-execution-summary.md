# 2026-02-17 Maximal Compatibility Rewrite Execution Summary

## Scope

This execution implemented a maximal compatibility rewrite across protocol, adapter, gateway, and CLI layers using findings from 12 subagent research reports in `docs/research/subagents/`.

## Subagent Research Inputs Consumed

1. `docs/research/subagents/2026-02-17-compatibility-failure-modes.md`
2. `docs/research/subagents/2026-02-17-codex-tooling-routes.md`
3. `docs/research/subagents/2026-02-17-claude-tooling-routes.md`
4. `docs/research/subagents/2026-02-17-protocol-translation-gaps.md`
5. `docs/research/subagents/2026-02-17-gateway-route-tool-invocation-audit.md`
6. `docs/research/subagents/2026-02-17-cli-runtime-failure-scenarios.md`
7. `docs/research/subagents/2026-02-17-test-coverage-blindspots.md`
8. `docs/research/subagents/2026-02-17-streaming-concurrency-failures.md`
9. `docs/research/subagents/2026-02-17-error-taxonomy-recovery.md`
10. `docs/research/subagents/2026-02-17-external-behavior-parity.md`
11. `docs/research/subagents/2026-02-17-rewrite-architecture-blueprint.md`
12. `docs/research/subagents/2026-02-17-implementation-sequencing-validation.md`

## Implemented Rewrite Changes

### 1) Protocol surface expansion (`@claudex/protocol-anthropic`)

- Added object-form `tool_choice` compatibility:
  - `{ type: "auto" | "any" | "none" | "tool", disable_parallel_tool_use? }`
- Added structured output compatibility fields:
  - `output_config`, `response_format`, `output_schema`
- Added helper: `extractOutputSchema(...)` with precedence handling.
- Expanded stop reason union for richer compatibility states.
- Improved conversation rendering to preserve structured block semantics (`tool_use`, `tool_result`) with explicit markers.

### 2) Protocol transport hardening (`@claudex/protocol-codex`)

- Added bounded parser buffer guard in `ContentLengthMessageParser` to prevent unbounded growth from malformed streams.

### 3) Adapter runtime rewrite (`@claudex/codex-adapter`)

- Replaced single-active-turn assumptions with map-based turn tracking.
- Added bounded concurrency scheduling for turns.
- Added robust timeout behavior with `turn/interrupt` cleanup.
- Added caller-abort propagation via `AbortSignal`.
- Added retry-on-timeout behavior for selected RPC flows.
- Added policy-driven approvals and user-input handling:
  - `approvalMode`: `never` | `ask` | `always`
  - per-turn callbacks for approval and user-input requests
- Added output schema passthrough to `turn/start`.
- Hardened parser/error path to fail all active turns on fatal parse faults.

### 4) Gateway orchestration rewrite (`@claudex/claudex-gateway`)

- Reworked tool-choice handling to support string + object forms.
- Added approval mode plumb-through from request metadata / gateway defaults.
- Added output schema extraction and passthrough into adapter turn execution.
- Added server tool execution registry (`tools/server-tools.ts`) with:
  - `web_search*`
  - `web_fetch*`
- Added server-tool usage tracking and `max_uses` enforcement.
- Implemented live SSE streaming relay with:
  - incremental text deltas
  - ping keepalive events
  - backpressure-safe write queue
  - client disconnect -> abort propagation

### 5) Web-search hardening (`tools/web-search.ts`)

- Added strict input validation:
  - missing query rejection
  - mutual exclusion for `allowed_domains` vs `blocked_domains`
- Added fetch timeout, bounded retries, and jitter backoff.
- Added retry classification for transient network failures.

### 6) CLI/doctor/config hardening (`@claudex/claudex-cli`)

- Extended config schema to persist `approval_mode`.
- Added `config --approval-mode never|ask|always` support.
- Added safer env parsing for `CLAUDEX_ENGINE` / `CLAUDEX_APPROVAL_MODE`.
- Fixed invalid engine env behavior to avoid crashes (`status` now reports invalid env safely).
- Added doctor `--engine` targeting and silent console logger mode for clean JSON output.
- Added timeout/retry behavior for GitHub latest-release checks in doctor.

## Test Coverage Additions

- `packages/protocol-anthropic/src/index.test.ts`
  - object tool-choice parsing
  - structured output schema extraction precedence
  - block-preserving prompt rendering
- `packages/protocol-codex/src/index.test.ts`
  - parser buffer overflow guard
- `packages/claudex-gateway/src/web-search.test.ts`
  - web-search validation and normalization hardening
- `packages/e2e/src/smoke.test.ts`
  - invalid `CLAUDEX_ENGINE` tolerance
  - approval mode config persistence and status reflection

## Verification Evidence

Executed successfully:

```bash
npm run build
npm test
```

Both commands completed with full pass across workspace packages.

## Remaining Parity Work (Post-Rewrite)

The rewrite significantly closes P0/P1 compatibility gaps, but full 1:1 parity with every Claude Code behavior still requires additional milestone work:

1. richer subagent/team orchestration semantics mapped to Codex-native primitives
2. broader server-tool family support beyond current registry entries
3. deeper Anthropic-native citation/result-block fidelity for web tools
4. expanded end-to-end integration tests with real codex/claude binaries under fault injection

## Second Hardening Pass (Post-Initial Rewrite)

A second implementation pass was completed to directly address additional reliability and operability findings from the research set.

### Additional improvements shipped

1. **Atomic persistence for CLI state/config**
   - `packages/claudex-cli/src/state.ts`
   - `packages/claudex-cli/src/config.ts`
   - Writes now use temp-file + rename semantics to prevent torn writes.

2. **Parse diagnostics instead of silent collapse**
   - Added `readStateWithMeta` and `readConfigWithMeta`.
   - `claudex status` now reports parse errors in a dedicated `parse_diagnostics` object.

3. **Reliable logger flush on fast exits**
   - `packages/claudex-cli/src/logger.ts`
   - Logger switched to synchronous append path with safe fallback warnings; avoids dropped fatal logs.

4. **Native `logs --tail` follower**
   - `packages/claudex-cli/src/index.ts`
   - Replaced external `tail -f` dependency with internal log-follow implementation.

5. **Safer command routing with global flags**
   - `packages/claudex-cli/src/index.ts`
   - Builtin command detection now tolerates leading global flags and still dispatches correctly.

6. **Adapter turn lifecycle reliability**
   - `packages/codex-adapter/src/adapter.ts`
   - Added recoverable-error restart-once behavior for run turns.
   - Fixed listener cleanup in `finishTurn` to prevent notification-listener accumulation/leaks.

7. **Typed gateway error envelope**
   - `packages/claudex-gateway/src/errors.ts`
   - `packages/claudex-gateway/src/index.ts`
   - Error responses now include optional typed code and request id for better diagnostics.

8. **Protocol parser edge-case coverage**
   - `packages/protocol-codex/src/index.test.ts`
   - Added tests for invalid `Content-Length` and incremental content-length frame parsing.

9. **Additional e2e runtime diagnostics coverage**
   - `packages/e2e/src/smoke.test.ts`
   - Added corruption test to ensure config/state parse diagnostics surface in `status`.

### Verification after second pass

Re-ran full workspace checks:

```bash
npm run build
npm test
```

Result: full pass across all packages.

## Third Systematic Upgrade Pass (User-requested “do ALL upgrades”)

This pass implemented the remaining high-impact upgrades called out in the research backlog.

### 1) Client-tool handoff state machine (no synthetic success default)

- File: `packages/claudex-gateway/src/index.ts`
- Change:
  - Client-bridge tool calls now default to **handoff_error** behavior instead of synthetic success placeholders.
  - Added bridge mode control (`claudex_client_tool_bridge_mode`) with optional `legacy_success` fallback.
  - For client-bridge handoff mode, capture interrupt cap is forced to 1 to end turns quickly and return `tool_use` to caller.

### 2) Broader server-tool parity pack

- Files:
  - `packages/claudex-gateway/src/tools/server-tools.ts`
  - `packages/claudex-gateway/src/index.ts`
- Added server tool execution support for:
  - `bash*` tool types
  - `text_editor*` / `str_replace_editor*` tool types
  - existing `web_search*` and `web_fetch*` retained
- Added policy-aware gating for mutating server tools using approval mode.
- Added cwd-scoped path safety for text editor operations.

### 3) Adapter runtime unit tests for recovery behavior

- Files:
  - `packages/codex-adapter/src/adapter.test.ts`
  - `packages/codex-adapter/package.json`
  - root `package.json`
- Added deterministic fake app-server tests covering:
  - restart-once recovery when app-server exits mid-turn
  - timeout path when turn never completes
- Added adapter package test script and included adapter tests in root test pipeline.

### 4) Additional compatibility/test updates

- File: `packages/claudex-gateway/src/server-tools.test.ts`
  - verifies approval gating for bash
  - verifies allowed bash execution behavior
  - verifies text editor create/view flow

### Verification after third pass

Executed and passed:

```bash
npm run build
npm test
```

All workspace packages passed with adapter tests now included in the root test matrix.
