# Claudex Full-Compatibility Implementation Sequencing and Validation Plan (2026-02-17)

## 1) Mission and Success Definition

### Mission
Move the repository from a functional bridge prototype to **full Claude Code compatibility behavior** with deterministic quality gates, explicit dependency order, and measurable parity benchmarks.

### What “full compatibility” means for this plan
Compatibility is considered achieved only when all three dimensions are green:

1. **Wire compatibility**
- Anthropic request/response surfaces accepted and emitted with no lossy dropping of supported fields.
- Codex app-server requests/events handled with version-aware decoders and capability probes.

2. **Behavioral compatibility**
- Tool loop semantics (`tool_use` <-> `tool_result`) remain faithful across multi-tool and parallel-control paths.
- Streaming semantics match expected event ordering and stop-reason behavior.
- Approval/user-input flows are policy-driven, not hardcoded deny stubs.

3. **Operational compatibility**
- Failure handling, retries, cancellation, and diagnostics are production-grade.
- CLI/doctor/status behavior is deterministic and scriptable.
- Benchmark thresholds are met for reliability, latency overhead, and test fidelity.

---

## 2) Current Baseline (Code-Observed)

### Strengths already in place
1. Working monorepo build/test baseline.
2. Functional gateway routes: `/healthz`, `/v1/models`, `/v1/messages`, `/v1/messages/count_tokens`.
3. Adapter can spawn Codex app-server, run turns, and bridge dynamic tool requests.
4. Basic Anthropic schema and SSE helper plumbing exists.
5. Basic CLI runtime mode switching and doctor/status/logs flows exist.

### Critical blockers still present
1. Tool loop semantics rely on capture placeholders and are not a first-class state machine.
2. Conversation transform is lossy (flattened prompt rendering, weak block fidelity).
3. Streaming is synthesized post-hoc rather than relayed from canonical turn events.
4. Approval and user-input callbacks are hardcoded deny/empty paths.
5. Retry/backoff/cancellation/concurrency behaviors are partial and fragile.
6. Test coverage does not yet enforce route-level and end-to-end parity contracts.

### Evidence base used
- `docs/research/subagents/2026-02-17-compatibility-failure-modes.md`
- `docs/research/subagents/2026-02-17-protocol-translation-gaps.md`
- `docs/research/subagents/2026-02-17-gateway-route-tool-invocation-audit.md`
- `docs/research/subagents/2026-02-17-cli-runtime-failure-scenarios.md`
- `docs/research/subagents/2026-02-17-codex-tooling-routes.md`
- `docs/research/subagents/2026-02-17-claude-tooling-routes.md`
- Source files under `packages/claudex-gateway`, `packages/codex-adapter`, `packages/protocol-anthropic`, `packages/protocol-codex`, `packages/claudex-cli`

---

## 3) External Compatibility Constraints (Reference Targets)

These references define expected behavior to match:

1. Anthropic tool-use loop and ordering rules: [Implement tool use](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/implement-tool-use)
2. Anthropic streaming event lifecycle and ping/error behavior: [Streaming](https://docs.anthropic.com/es/docs/build-with-claude/streaming)
3. Anthropic stop-reason handling: [Handling stop reasons](https://docs.anthropic.com/en/api/handling-stop-reasons)
4. Anthropic web-search tool contract and domain filter constraints: [Web search tool](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool)
5. OpenAI Codex app-server method/event contract: [Codex app-server](https://developers.openai.com/codex/cli/app-server)

---

## 4) Dependency-Ordered Program Structure

## Milestone DAG

```mermaid
flowchart TD
  M0["M0 Baseline & Harness"] --> M1["M1 Codex Protocol Substrate"]
  M0 --> M2["M2 Anthropic Schema Parity"]
  M1 --> M3["M3 Lossless IR Layer"]
  M2 --> M3
  M3 --> M4["M4 Tool Loop State Machine"]
  M1 --> M5["M5 Streaming Relay Parity"]
  M3 --> M5
  M4 --> M5
  M2 --> M6["M6 Server Tool Runtime"]
  M4 --> M6
  M1 --> M7["M7 Approval/User-Input Policy Bridge"]
  M3 --> M8["M8 Session/Resume/Context Continuity"]
  M4 --> M8
  M1 --> M9["M9 Concurrency/Retry/Cancellation Hardening"]
  M4 --> M9
  M5 --> M9
  M7 --> M10["M10 CLI Operational Hardening"]
  M9 --> M10
  M5 --> M11["M11 Certification & Release Gates"]
  M6 --> M11
  M8 --> M11
  M10 --> M11
```

## Why this order is mandatory
1. **M1 + M2 before deep behavior work:** protocol contracts and schema acceptance must stabilize before semantic parity work.
2. **M3 before M4/M5/M8:** without a lossless IR, behavior fixes remain fragile and regress across translation boundaries.
3. **M4 before M6/M8/M9:** tool lifecycle correctness is the highest-risk semantic primitive.
4. **M5 before certification:** streaming parity is a first-class client contract, not optional polish.
5. **M11 last:** certification only makes sense after all parity surfaces are implemented and benchmarked.

---

## 5) Milestone-by-Milestone Sequencing Plan

## M0) Baseline Freeze and Validation Harness Bootstrap

### Objective
Create deterministic baseline artifacts so all later gains/regressions are measurable.

### Scope
1. Establish reproducible benchmark scripts and fixture directories.
2. Capture initial run metrics (before parity changes).
3. Define a single pass/fail dashboard format.

### Primary files
- Create `packages/e2e/src/fixtures/` (request/response/SSE fixtures)
- Create `packages/e2e/src/parity-harness.ts`
- Create `docs/research/parity/` (artifacts snapshots)
- Modify root scripts in `package.json` to include parity test commands

### Implementation sequence
1. Add canonical fixture schema for Anthropic request/response cases.
2. Add replay harness that executes gateway against fixtures and records diffs.
3. Add machine-readable summary output (`json`) for CI gating.
4. Capture baseline report snapshot from current implementation.

### Verification gate G0
1. Harness executes successfully on baseline branch.
2. Baseline artifact generated with failing categories explicitly listed.
3. `npm run build` and current tests remain green.

### Benchmark criteria
1. Harness runtime < 90 seconds for baseline suite.
2. 100% fixture replay determinism (same run twice yields identical summary).

---

## M1) Codex Protocol Substrate and Drift-Hardened Adapter Decoders

### Objective
Stabilize Codex protocol handling to survive app-server evolution and unlock reliable upper-layer parity work.

### Scope
1. Upgrade `@claudex/protocol-codex` from minimal guards to explicit method/event decoding contracts.
2. Add version-aware handling for request and notification names.
3. Replace implicit assumptions with capability-probe negotiation.

### Primary files
- Modify `packages/protocol-codex/src/index.ts`
- Modify `packages/protocol-codex/src/index.test.ts`
- Modify `packages/codex-adapter/src/adapter.ts`
- Modify `packages/codex-adapter/src/types.ts`
- Add `packages/codex-adapter/src/protocol-capabilities.ts`

### Dependency
- Depends on M0.
- Blocks M3, M5, M7, M9.

### Implementation sequence
1. Introduce typed decoder map for core methods/events:
- Requests: `thread/start`, `turn/start`, `turn/interrupt`, auth refresh, approval/user-input, `item/tool/call`.
- Notifications: `item/reasoning`, `item/completed`, `turn/completed`, legacy aliases.
2. Add parser tests for chunk-split framing, mixed framing, malformed payload behavior, unknown-method tolerance.
3. Add adapter capability probe result storing supported methods/events and event family.
4. Route incoming server requests through compatibility layer (modern + legacy method aliases).
5. Emit structured telemetry for unknown methods/fields instead of silent degradation.

### Verification gate G1
1. New protocol parser/decoder tests pass.
2. Adapter startup probe reports negotiated capability set.
3. Unknown methods are logged and counted, not fatal by default.

### Benchmark criteria
1. 0 parser crashes in 10,000 randomized framed-message fuzz inputs.
2. < 1% overhead in protocol message throughput vs baseline parser.
3. 100% method-routing correctness on decoder fixture corpus.

---

## M2) Anthropic Schema Parity Pack (Strict + Lenient Modes)

### Objective
Accept and preserve current Anthropic request variants while maintaining explicit strict-contract validation for tests.

### Scope
1. Expand top-level and block-level schema coverage.
2. Preserve forward fields in lenient mode.
3. Normalize/validate stop reasons and tool controls.

### Primary files
- Modify `packages/protocol-anthropic/src/index.ts`
- Modify `packages/protocol-anthropic/src/index.test.ts`
- Add `packages/protocol-anthropic/src/compat-modes.ts`
- Add `packages/protocol-anthropic/src/fixtures/*.json`

### Dependency
- Depends on M0.
- Blocks M3 and M6.

### Implementation sequence
1. Expand message block support to include richer nested types and unknown passthrough in lenient mode.
2. Expand tool choice handling to object-form variants and parallel-use controls.
3. Add stop-reason normalization for documented states (`end_turn`, `tool_use`, `max_tokens`, `stop_sequence`, `pause_turn`, `refusal`, `model_context_window_exceeded`, plus bridge-level `error`).
4. Add strict mode for contract tests; lenient mode for production forward compatibility with diagnostics.
5. Add table-driven fixtures from official docs examples and known edge cases.

### Verification gate G2
1. Strict-mode fixtures pass for required contracts.
2. Lenient mode preserves unknown fields and records telemetry.
3. No currently-supported request shape regresses.

### Benchmark criteria
1. 100% pass rate on schema fixture suite.
2. 0 silent field drops in lenient-mode preservation tests.
3. Validation throughput remains within 10% of baseline per request.

---

## M3) Lossless Intermediate Representation (IR) for Translation

### Objective
Replace lossy prompt flattening with a typed IR preserving block semantics and linkage.

### Scope
1. Introduce IR models for messages/blocks/tool links.
2. Build converters: Anthropic -> IR, IR -> Codex input, Codex events -> IR updates, IR -> Anthropic.
3. Preserve `tool_result.is_error` and block ordering constraints.

### Primary files
- Add `packages/protocol-anthropic/src/ir.ts`
- Add `packages/protocol-anthropic/src/ir-convert.ts`
- Modify `packages/protocol-anthropic/src/index.ts`
- Modify `packages/codex-adapter/src/adapter.ts`
- Add `packages/codex-adapter/src/ir-bridge.ts`

### Dependency
- Depends on M1 and M2.
- Blocks M4, M5, M8.

### Implementation sequence
1. Define IR types:
- `IRMessage(role, blocks)`
- `IRBlock(text|tool_use|tool_result|image|document|unknown)`
- `IRToolLink(tool_use_id, status, is_error, metadata)`
2. Implement conversion with full metadata retention.
3. Add validation helper enforcing tool-result adjacency/ordering constraints.
4. Replace gateway prompt flatten call path with IR conversion pipeline.
5. Add translation-loss counters and fail-on-loss mode for tests.

### Verification gate G3
1. Round-trip tests preserve block ordering, tool linkage, and error flags.
2. Translation loss counters remain zero on canonical fixture sets.
3. Gateway still handles baseline text-only and tool-use flows.

### Benchmark criteria
1. 100% round-trip fidelity on canonical fixtures.
2. IR conversion adds <= 15ms p95 per request at test fixture scale.

---

## M4) Tool Loop State Machine (Client + Server Tools)

### Objective
Eliminate placeholder semantics and make tool lifecycles explicit, deterministic, and recoverable.

### Scope
1. Implement turn-level tool loop state machine.
2. Correlate every `tool_use` with structured lifecycle state.
3. Handle multi-tool responses and completion/cancellation deadlines.

### Primary files
- Modify `packages/codex-adapter/src/adapter.ts`
- Modify `packages/codex-adapter/src/types.ts`
- Add `packages/codex-adapter/src/tool-loop-state-machine.ts`
- Modify `packages/claudex-gateway/src/index.ts`
- Add/expand tests in `packages/claudex-gateway/src/index.test.ts`

### Dependency
- Depends on M3.
- Blocks M5, M6, M8, M9.

### Implementation sequence
1. Define states:
- `await_model`
- `await_tool_dispatch`
- `await_tool_result`
- `resume_model`
- `completed`
- `timed_out`
- `interrupted`
2. Replace synthetic success placeholders with explicit bridge acknowledgments and pending tool records.
3. Ensure call correlation by `callId` and tool identity; reject orphaned results.
4. Enforce `disable_parallel_tool_use` semantics as behavioral policy, not just capture cap.
5. Add bounded waiting and deterministic interrupt on tool loop deadline.

### Verification gate G4
1. Integration tests confirm no synthetic placeholder content leaks into final assistant outputs.
2. Multi-tool and single-tool constrained flows pass deterministically.
3. Orphan/missing tool-result paths produce typed errors and recoverable diagnostics.

### Benchmark criteria
1. 100% tool-call correlation success across synthetic multi-tool scenarios.
2. 0 unresolved pending tool calls after turn completion.
3. Timeout cleanup leaves listener and state-map counts constant after 100 repeated failures.

---

## M5) Streaming Relay Parity (Event-First, Not Reconstruction-First)

### Objective
Produce Anthropic-compatible SSE streams directly from ordered adapter events with correct lifecycle semantics.

### Scope
1. Add adapter stream callback/event API.
2. Relay message/content block deltas with preserved indices.
3. Add ping events, cumulative usage accounting, and typed stream error mapping.

### Primary files
- Modify `packages/codex-adapter/src/types.ts`
- Modify `packages/codex-adapter/src/adapter.ts`
- Modify `packages/claudex-gateway/src/index.ts`
- Modify `packages/protocol-anthropic/src/index.ts` (SSE helpers)
- Expand `packages/claudex-gateway/src/index.test.ts`

### Dependency
- Depends on M1, M3, M4.
- Blocks M9 and M11.

### Implementation sequence
1. Emit adapter-level structured stream events (text delta, tool delta, turn metadata, errors).
2. Relay to SSE with canonical event sequence:
- `message_start`
- `content_block_start`
- `content_block_delta` (+ tool input partials)
- `content_block_stop`
- `message_delta`
- `message_stop`
3. Add optional keepalive pings for long-running turns.
4. Emit typed SSE `error` payloads with closest compatible error types.
5. Ensure disconnect-triggered cancellation/interrupt path is wired and tested.

### Verification gate G5
1. SSE event-order tests pass for text, tool_use, error, and cancellation paths.
2. Stream usage snapshots are cumulative and monotonic.
3. Client disconnect triggers bounded cleanup and turn interrupt attempt.

### Benchmark criteria
1. 100% match on golden SSE transcripts for canonical fixture cases.
2. p95 stream flush interval <= 250ms between adapter delta and SSE emission under local test conditions.
3. 0 leaked active stream listeners after 200 connect/disconnect cycles.

---

## M6) Server Tool Runtime Registry and Web Search Contract Parity

### Objective
Move server tool execution from ad-hoc branching to a robust runtime with policy, retries, and typed result envelopes.

### Scope
1. Introduce `ToolRegistry` + `ToolExecutor` contracts.
2. Implement web-search executor with strict input policy and resilient fetch pipeline.
3. Add typed server-tool result metadata and error classes.

### Primary files
- Modify `packages/claudex-gateway/src/index.ts`
- Add `packages/claudex-gateway/src/tools/registry.ts`
- Modify `packages/claudex-gateway/src/tools/web-search.ts`
- Add `packages/claudex-gateway/src/tools/types.ts`
- Add/expand tests in `packages/claudex-gateway/src/index.test.ts`

### Dependency
- Depends on M2 and M4.
- Blocks M11.

### Implementation sequence
1. Define executor result envelope:
- `status`: `ok|transient_error|permanent_error|timeout`
- `contentItems`
- `telemetry`: attempts, duration, upstream
2. Enforce web-search domain filter exclusivity and parameter normalization.
3. Add timeout + retry + jitter policy for external fetches.
4. Map server-tool errors to structured tool-result semantics.
5. Add provider abstraction boundary to decouple current upstream implementation from protocol shape.

### Verification gate G6
1. Server-tool lifecycle tests pass for success/timeout/transient/permanent paths.
2. Domain-filter contract tests pass (`allowed_domains` xor `blocked_domains`).
3. Unsupported tool types return typed compatibility-safe errors.

### Benchmark criteria
1. Retry success >= 95% in transient fault injection suite.
2. Search timeout enforced <= configured upper bound + 250ms.
3. p95 server-tool overhead <= 15% over baseline for successful single-call path.

---

## M7) Approval and User-Input Policy Bridge

### Objective
Replace hardcoded denial with configurable policy behavior compatible with interactive and non-interactive operation.

### Scope
1. Add approval-policy model (`deny`, `ask`, `allow`) and map into adapter callbacks.
2. Wire CLI/config/env to runtime policy resolution.
3. Preserve secure defaults while enabling parity behavior.

### Primary files
- Modify `packages/codex-adapter/src/adapter.ts`
- Modify `packages/codex-adapter/src/types.ts`
- Modify `packages/claudex-cli/src/config.ts`
- Modify `packages/claudex-cli/src/index.ts`
- Modify `packages/claudex-cli/src/state.ts`
- Add tests in `packages/e2e/src/smoke.test.ts`

### Dependency
- Depends on M1.
- Blocks M10 and M11.

### Implementation sequence
1. Introduce policy config with precedence: CLI flag > env > persisted config > secure default.
2. Implement request handlers for user-input and approval methods in policy-aware mode.
3. Add non-interactive mode behavior for CI/headless contexts.
4. Log policy decisions with safe redaction.
5. Add end-to-end tests covering all policy modes.

### Verification gate G7
1. `deny` mode blocks operations consistently.
2. `ask` mode exercises interactive callback plumbing and decision persistence.
3. `allow` mode no longer returns hardcoded denial stubs.

### Benchmark criteria
1. 100% pass on approval-path integration tests.
2. 0 unexpected hardcoded deny responses in `allow` mode.

---

## M8) Session Continuity, Resume, and Context Management

### Objective
Provide stable multi-turn continuity and restart-safe resume behavior.

### Scope
1. Add thread/session registry and resume metadata persistence.
2. Support explicit resume flow from CLI and gateway metadata.
3. Improve context accounting and truncation policy beyond char heuristics.

### Primary files
- Modify `packages/codex-adapter/src/adapter.ts`
- Modify `packages/codex-adapter/src/types.ts`
- Modify `packages/claudex-cli/src/state.ts`
- Modify `packages/claudex-gateway/src/index.ts`
- Modify `packages/protocol-anthropic/src/index.ts`

### Dependency
- Depends on M3 and M4.
- Blocks M11.

### Implementation sequence
1. Add optional non-ephemeral thread mode and thread-id reuse strategy.
2. Persist resume pointers in state with validity checks.
3. Add explicit resume request handling path in CLI/gateway inputs.
4. Replace pure char-based truncation with improved token-budget strategy.
5. Add e2e scenarios for multi-turn continuity and process-restart resume.

### Verification gate G8
1. Resume flows succeed across process restart in fixture scenarios.
2. Context continuity remains intact across tool-use turns.
3. Token-limit behavior is predictable and tested at boundary cases.

### Benchmark criteria
1. Resume success rate >= 95% in scripted restart scenarios.
2. Context-boundary false truncation rate < 1% on stress fixtures.

---

## M9) Concurrency, Retry, Timeout, and Cancellation Hardening

### Objective
Make runtime robust under failure and load without cross-turn corruption.

### Scope
1. Replace singleton active-turn model with per-turn state map.
2. Introduce bounded parallelism (configurable in-flight turns).
3. Standardize retry classification and timeout cleanup paths.

### Primary files
- Modify `packages/codex-adapter/src/adapter.ts`
- Add `packages/codex-adapter/src/retry-policy.ts`
- Add `packages/codex-adapter/src/turn-state-store.ts`
- Modify `packages/claudex-gateway/src/index.ts`
- Expand adapter/gateway tests

### Dependency
- Depends on M1, M4, M5.
- Blocks M10 and M11.

### Implementation sequence
1. Move from global queue-only model to bounded parallel scheduler.
2. Route notifications by `(threadId, turnId)` to isolated turn state.
3. Ensure timeout path always performs cleanup + best-effort interrupt.
4. Implement transient/fatal classification with bounded retry budgets.
5. Add concurrency + chaos tests (timeouts, process exits, retry storms).

### Verification gate G9
1. No listener/state leaks after repeated timeout/interrupt stress tests.
2. Concurrent turns do not cross-contaminate outputs.
3. Retry logic respects caps and class-based eligibility.

### Benchmark criteria
1. Throughput >= 2x baseline serialized mode for safe in-flight settings.
2. 0 cross-turn contamination in 1,000-turn concurrency stress suite.
3. Mean recovery time from transient failure <= 2 retry windows.

---

## M10) CLI and Doctor Operational Hardening

### Objective
Make runtime controls and diagnostics deterministic for both humans and automation.

### Scope
1. Resolve known CLI failure scenarios (engine parsing, routing, logging durability, doctor output separation).
2. Improve state/config corruption handling and atomicity.
3. Add network timeout behavior for release checks.

### Primary files
- Modify `packages/claudex-cli/src/index.ts`
- Modify `packages/claudex-cli/src/doctor.ts`
- Modify `packages/claudex-cli/src/state.ts`
- Modify `packages/claudex-cli/src/config.ts`
- Modify `packages/claudex-cli/src/logger.ts`
- Expand `packages/e2e/src/smoke.test.ts`

### Dependency
- Depends on M7 and M9.
- Blocks M11.

### Implementation sequence
1. Fix command parsing precedence and subcommand safety.
2. Ensure fatal-path logs are durable and never silently dropped.
3. Add structured doctor JSON mode with clean stdout contract.
4. Add timeout and severity classification to latest-release checks.
5. Add atomic writes and explicit corruption diagnostics for state/config.

### Verification gate G10
1. All identified CLI runtime failure scenarios have regression tests.
2. `status` and `doctor --json` remain machine-parseable under error conditions.
3. Missing binary and startup-failure paths persist state and diagnostics correctly.

### Benchmark criteria
1. 100% pass on CLI failure-mode regression suite.
2. Doctor output parse failure rate = 0 in 500-run stability loop.

---

## M11) Compatibility Certification, Benchmarks, and Rollout

### Objective
Run final parity matrix and certify readiness using hard benchmarks and signed-off gates.

### Scope
1. Execute full validation matrix across protocol, runtime, streaming, tooling, approvals, and CLI operations.
2. Compare against baseline and acceptance thresholds.
3. Produce release-readiness report and staged rollout plan.

### Primary files
- Create `docs/research/parity/2026-02-17-certification-report.md`
- Update `README.md` compatibility section
- Update package scripts for certification commands

### Dependency
- Depends on M5, M6, M8, M10.

### Implementation sequence
1. Run full matrix (unit + integration + e2e + replay + stress).
2. Execute benchmark suite and summarize deltas vs M0 baseline.
3. Validate no critical open regressions.
4. Publish certification report with pass/fail by category.
5. Roll out in staged mode with rollback guardrails.

### Verification gate G11 (final gate)
1. All prior gates G0-G10 are green.
2. All parity benchmark thresholds met.
3. No open P0/P1 compatibility issues remain.

### Benchmark criteria
1. Overall parity score >= 95% across weighted matrix.
2. Required critical categories at 100%: tool loop correctness, SSE event order, approval policy correctness, schema acceptance.
3. End-to-end failure recovery success >= 99% in transient-fault scenarios.

---

## 6) Verification Gates Summary (Go/No-Go)

| Gate | Required for | Pass criteria |
| --- | --- | --- |
| G0 | Program start | Harness + baseline artifacts stable |
| G1 | Protocol substrate complete | Decoder/parser/probe suites green |
| G2 | Schema parity complete | Strict + lenient schema suites green |
| G3 | Translation layer complete | IR round-trip fidelity green |
| G4 | Tool-loop correctness | Multi-tool correlation + timeout cleanup green |
| G5 | Streaming parity | SSE golden-sequence suite green |
| G6 | Server-tool runtime | Tool registry + retry/timeout suites green |
| G7 | Approval bridge | Policy-path e2e suite green |
| G8 | Session continuity | Resume/context suites green |
| G9 | Runtime hardening | Concurrency + retry chaos suite green |
| G10 | CLI hardening | Failure-scenario regression suite green |
| G11 | Certification | All categories meet benchmark thresholds |

---

## 7) Benchmark Matrix for Parity Success

## Functional parity benchmarks

| Category | Metric | Threshold | Evidence artifact |
| --- | --- | --- | --- |
| Anthropic schema parity | Fixture pass rate | 100% required fixtures | `docs/research/parity/schema-report.json` |
| Tool loop fidelity | `tool_use`/`tool_result` correlation success | 100% | `docs/research/parity/tool-loop-report.json` |
| Streaming lifecycle | SSE order exact-match rate | 100% on golden cases | `docs/research/parity/sse-report.json` |
| Stop reason fidelity | Correct mapping rate | >= 99% | `docs/research/parity/stop-reason-report.json` |
| Approval behavior | Policy correctness rate | 100% | `docs/research/parity/approval-report.json` |
| Server tool behavior | Contract compliance rate | >= 99% | `docs/research/parity/server-tools-report.json` |

## Reliability benchmarks

| Category | Metric | Threshold | Evidence artifact |
| --- | --- | --- | --- |
| Timeout cleanup | Listener/state leak count after stress | 0 | `docs/research/parity/timeout-cleanup-report.json` |
| Retry policy | Transient recovery success | >= 95% | `docs/research/parity/retry-report.json` |
| Cancellation | Successful interrupt on disconnect | >= 99% | `docs/research/parity/cancel-report.json` |
| Concurrency safety | Cross-turn contamination incidence | 0 | `docs/research/parity/concurrency-report.json` |

## Performance benchmarks

| Category | Metric | Threshold | Evidence artifact |
| --- | --- | --- | --- |
| Text-only latency overhead | p95 delta vs M0 baseline | <= +15% | `docs/research/parity/perf-text-report.json` |
| Tool turn overhead | p95 delta vs M0 baseline | <= +20% | `docs/research/parity/perf-tool-report.json` |
| Stream propagation lag | p95 adapter-delta to SSE write | <= 250ms | `docs/research/parity/perf-stream-report.json` |
| Harness runtime | Full parity suite wall clock | <= 12 min local CI class machine | `docs/research/parity/perf-suite-report.json` |

---

## 8) Test Expansion Plan by Package

## `@claudex/protocol-codex`
1. Parser fuzz + framing boundary tests.
2. Decoder contract tests for requests/notifications/responses.
3. Unknown method compatibility behavior tests.

## `@claudex/protocol-anthropic`
1. Strict/lenient schema matrix tests.
2. Block ordering and tool-result validation tests.
3. IR round-trip fidelity tests.

## `@claudex/codex-adapter`
1. Tool-loop state machine tests.
2. Timeout/interrupt/retry path tests.
3. Concurrency isolation tests for per-turn state map.

## `@claudex/claudex-gateway`
1. Route contract tests for auth/validation/errors.
2. Streaming transcript exact-match tests.
3. Server tool runtime tests (web search plus unsupported types).

## `@claudex/e2e`
1. End-to-end tool loop across request boundaries.
2. Approval policy mode scenarios.
3. Resume continuity and restart scenarios.
4. CLI failure mode regression scenarios.

---

## 9) Rollout and Risk Controls

## Release stages
1. **Stage A: Internal parity branch validation**
- Run full matrix on controlled environment.
- Block merge on any Gx failure.

2. **Stage B: Canary mode**
- Enable new behavior under feature flags where appropriate (stream relay mode, parallel scheduler).
- Monitor parity counters and error classes.

3. **Stage C: Default-on**
- Remove or invert flags after sustained benchmark compliance.

## Rollback triggers
1. Any critical benchmark drop below threshold in certification categories.
2. Reproducible cross-turn contamination.
3. Stream event-order mismatch in production-like canary transcript captures.

## Must-have telemetry counters
1. `translation_loss_count`
2. `unknown_codex_method_count`
3. `tool_loop_desync_count`
4. `stream_sequence_violation_count`
5. `approval_policy_override_count`
6. `retry_attempt_count` and `retry_exhaustion_count`

---

## 10) Command Gate Checklist (Execution Order)

Run these commands as milestone gates complete.

```bash
npm run build
npm test

# Protocol-specific gates
npm run -w @claudex/protocol-codex test
npm run -w @claudex/protocol-anthropic test

# Gateway + e2e gates
npm run -w @claudex/claudex-gateway test
npm run -w @claudex/e2e test

# Runtime diagnostics
node packages/claudex-cli/dist/index.js doctor --engine codex
node packages/claudex-cli/dist/index.js status
```

Add parity harness commands once created in M0:

```bash
npm run parity:fixtures
npm run parity:stream
npm run parity:stress
npm run parity:certify
```

---

## 11) Definition of Done (Program-Level)

The implementation program is complete only if all statements below are true:

1. All gates G0-G11 are green.
2. All benchmark thresholds in Section 7 are satisfied.
3. No open P0/P1 compatibility issues remain from tracked failure-mode audits.
4. Certification report is published with reproducible artifact links.
5. README compatibility notes reflect actual supported semantics and known limitations.

If any criterion is unmet, compatibility status remains **partial** and rollout remains blocked.

---

## 12) Immediate Next 3 Actions (Execution Kickoff)

1. Execute M0 and commit harness scaffolding plus baseline artifact capture.
2. Start M1 decoder/probe hardening and land parser/decoder regression tests before any schema/runtime feature work.
3. Start M2 schema parity pack in parallel with M1 only where no adapter coupling exists, then merge behind strict fixture tests.

