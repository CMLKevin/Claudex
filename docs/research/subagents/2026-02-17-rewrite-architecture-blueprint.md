# Rewrite Architecture Blueprint: GPT-5.3-Codex High-Reasoning + Claude Code Full-Parity

Date: 2026-02-17  
Owner: Agent K (Rewrite Architecture Designer)  
Scope: design-only blueprint for a maximalist architecture rewrite enabling production-grade GPT-5.3-codex workflows with full Claude Code feature parity objectives.

## 1. Executive Summary

This blueprint defines a full architectural rewrite of Claudex from a "single translation path" bridge into a **versioned, capability-negotiated, contract-tested runtime platform** with:

1. First-class **high-reasoning GPT-5.3-codex orchestration** (reasoning effort controls, robust tool lifecycle, resilient turn state machine, explicit concurrency).
2. **Claude Code parity-aligned semantics** across Anthropic Messages wire behavior, tool loop behavior, approvals, subagent/team routing, streaming event fidelity, and operational UX.
3. **Migration-safe rollout** via dual-path execution, progressive feature gates, deep observability, and reversible rollback at every major phase.

The design intentionally separates concerns into strict module boundaries and protocol contracts so protocol drift in either Anthropic or Codex surfaces can be absorbed by compatibility adapters rather than destabilizing the whole system.

## 2. Design Goals

### 2.1 Primary goals

1. **Wire-faithful Anthropic compatibility**
   1. Preserve request/response and streaming semantics without lossy prompt flattening as the primary pathway.
2. **Codex protocol resilience**
   1. Tolerate app-server method/event drift using capability negotiation, versioned decoders, and fallback adapters.
3. **High-reasoning runtime quality**
   1. Ensure GPT-5.3-codex high-effort flows remain deterministic under tool-heavy, approval-heavy, and subagent-heavy workloads.
4. **Operational reliability**
   1. Add retry/backoff/idempotency, state durability, and incident-grade diagnostics.
5. **Safe migration**
   1. Ship without breaking current users through phased shadowing and rollback switches.

### 2.2 Non-goals (for this rewrite wave)

1. Re-implementing Claude Code UI/UX surfaces that do not pass through this bridge.
2. Forking official Claude Code binaries or mutating Claude installation files.
3. Introducing provider lock-in beyond the Codex path already required by project scope.

## 3. Current Architecture Snapshot (Baseline)

Current package layout:

- `packages/claudex-cli`
- `packages/claudex-gateway`
- `packages/codex-adapter`
- `packages/protocol-anthropic`
- `packages/protocol-codex`
- `packages/e2e`

Current systemic constraints to eliminate:

1. **Lossy conversation flattening** from Anthropic blocks into prompt text.
2. **Synthetic streaming** generated post-hoc instead of live relay.
3. **Approval and user-input hardcoded deny/empty behavior**.
4. **Partial tool semantics** (server tools mainly web_search, client tools captured with placeholder feedback).
5. **Minimal state/config schemas** lacking versioning, history, and health-aware orchestration.
6. **No formal compatibility profiles** and weak protocol drift handling.

## 4. Target Capability Envelope

The rewritten architecture MUST support all of the following as first-class contracts:

1. **Anthropic Messages parity envelope**
   1. Full `tool_choice` object variants and parallel controls.
   2. Structured content block retention (known + unknown forward-compatible blocks).
   3. Streaming event sequence fidelity with deterministic ordering and error semantics.
2. **Tool lifecycle parity envelope**
   1. Proper `tool_use` -> external execution -> `tool_result` continuation, without semantic placeholder corruption.
   2. Mixed server/client tools with typed execution engines.
   3. Concurrency controls that reflect real parallelism, not just capture limits.
3. **Approval and interaction parity envelope**
   1. Configurable approval policies (`never`, `on-failure`, `on-request`, `always-ask`, etc. mapped to provider capability).
   2. Real `requestUserInput` mediation and round-trip handling.
4. **Subagent/team orchestration parity envelope**
   1. Subagent descriptor registry.
   2. Routed tool dispatch per subagent.
   3. Correlated events and bounded parallel execution.
5. **High-reasoning GPT-5.3-codex envelope**
   1. Reasoning effort policy and overrides.
   2. Long-context turn management with budget controls.
   3. Deterministic turn state machine with retries and resumability.

## 5. Target Architecture (Macro)

```mermaid
flowchart LR
  CLI["cldx CLI v2"] --> CP["Control Plane"]
  CLI --> DP["Gateway Data Plane"]

  CP --> CFG["Config + Policy Service"]
  CP --> OBS["Observability + State Store"]
  CP --> CAP["Capability Negotiator"]

  DP --> AIN["Anthropic Ingress Adapter"]
  AIN --> IR["Conversation IR + Tool IR"]
  IR --> ORCH["Turn Orchestrator"]
  ORCH --> TE["Tool Engine"]
  ORCH --> APP["Approval Broker"]
  ORCH --> SUB["Subagent Router"]
  ORCH --> COUT["Codex Egress Adapter"]

  COUT --> CODX["codex app-server"]

  ORCH --> SREL["Streaming Relay"]
  SREL --> AOUT["Anthropic Egress Adapter"]
  AOUT --> Clients["Claude Code / clients"]

  OBS --> CLI
  OBS --> DP
```

Core rewrite principle: **all external protocols are adapters around a stable internal IR and orchestrator state machine**.

## 6. Module Boundaries and Responsibilities

### 6.1 Proposed package topology

1. `packages/runtime-kernel`
   1. Turn state machine, queueing/concurrency, retries, idempotency keys, cancellation, timeout policy.
2. `packages/ir-core`
   1. Canonical internal representations for messages, blocks, tool calls/results, approvals, stream events.
3. `packages/adapter-anthropic`
   1. Anthropic request parser, strict/lenient modes, egress response and SSE event builder from IR.
4. `packages/adapter-codex`
   1. Codex RPC client, capability probe/negotiation, versioned event decoders, request encoder profiles.
5. `packages/tool-runtime`
   1. Server-tool registry, client-tool bridge contracts, tool execution scheduler, timeout/retry wrappers.
6. `packages/approval-runtime`
   1. Approval policy engine, interactive prompts, user input collection, policy audit log.
7. `packages/subagent-runtime`
   1. Subagent manifest discovery, validation, routing, team orchestration policy.
8. `packages/stream-relay`
   1. Deterministic event sequencing, buffering policy, keepalive, backpressure.
9. `packages/state-store`
   1. Versioned config/state schemas, migration engine, persisted health history, telemetry snapshots.
10. `packages/observability`
   1. Structured logs, traces, metrics, compatibility counters, failure taxonomies.
11. `packages/claudex-gateway-v2`
   1. Thin composition boundary that wires adapters + kernel + runtime modules.
12. `packages/claudex-cli-v2`
   1. Control-plane CLI, doctor v2, status v2, policy/config commands, fallback controls.

### 6.2 Anti-corruption boundaries

1. `adapter-anthropic` is the only layer aware of Anthropic wire details.
2. `adapter-codex` is the only layer aware of Codex method/event names.
3. `runtime-kernel` never directly parses external JSON payloads.
4. `tool-runtime` executes tools only via declared contracts; no direct dependency on HTTP route objects.
5. `state-store` owns all schema migrations; no direct raw file writes outside store APIs.

## 7. Canonical Contracts (Detailed)

### 7.1 IR contracts (`packages/ir-core`)

```ts
export type IRRole = "system" | "user" | "assistant" | "tool";

export type IRContentBlock =
  | { kind: "text"; text: string }
  | { kind: "tool_use"; id: string; name: string; input: unknown }
  | { kind: "tool_result"; toolUseId: string; content: unknown; isError?: boolean }
  | { kind: "image"; source: unknown }
  | { kind: "document"; source: unknown }
  | { kind: "thinking"; payload: unknown }
  | { kind: "unknown"; originalType: string; payload: unknown };

export type IRMessage = {
  role: IRRole;
  blocks: IRContentBlock[];
  metadata?: Record<string, unknown>;
};

export type IRConversation = {
  system: IRMessage[];
  messages: IRMessage[];
  context: {
    requestId: string;
    sessionId?: string;
    correlationId?: string;
    compatibilityProfile: "strict" | "balanced" | "legacy";
  };
};
```

Contract guarantees:

1. Unknown blocks are retained, not discarded.
2. Block ordering is stable and index-addressable.
3. Tool linkage uses explicit IDs; no string interpolation coupling.

### 7.2 Tool orchestration contracts (`packages/tool-runtime`)

```ts
export type ToolDescriptor = {
  id: string;
  displayName: string;
  transportName: string;
  mode: "client_bridge" | "server_exec";
  serverType?: string;
  inputSchema: unknown;
  timeoutMs: number;
  retryPolicy: { maxAttempts: number; backoffMs: number };
};

export type ToolInvocation = {
  turnId: string;
  callId: string;
  descriptorId: string;
  input: unknown;
  subagentId?: string;
};

export type ToolOutcome =
  | { status: "ok"; contentItems: unknown[]; durationMs: number }
  | { status: "error"; errorType: string; message: string; retryable: boolean; durationMs: number };
```

Contract guarantees:

1. Tool timeout/retry is explicit and per-descriptor.
2. `callId` is globally unique in a turn.
3. Every invocation emits lifecycle telemetry (`started`, `attempted`, `succeeded|failed`).

### 7.3 Approval contracts (`packages/approval-runtime`)

```ts
export type ApprovalPolicy =
  | "never"
  | "on_request"
  | "on_failure"
  | "always"
  | "workspace_guarded";

export type ApprovalRequest = {
  id: string;
  category: "exec" | "patch" | "file_change" | "tool_input";
  summary: string;
  details: Record<string, unknown>;
  urgency: "low" | "medium" | "high";
};

export type ApprovalDecision =
  | { decision: "allow"; approver: "policy" | "user"; ttlMs?: number }
  | { decision: "deny"; approver: "policy" | "user"; reason: string };
```

Contract guarantees:

1. No approval path is hardcoded-deny by default.
2. Decisions are auditable and replayable.
3. Policy fallback behavior is deterministic when UI interaction is unavailable.

### 7.4 Streaming contracts (`packages/stream-relay`)

```ts
export type StreamEventEnvelope = {
  seq: number;
  turnId: string;
  ts: string;
  kind:
    | "message_start"
    | "content_block_start"
    | "content_block_delta"
    | "content_block_stop"
    | "message_delta"
    | "message_stop"
    | "error"
    | "ping";
  payload: unknown;
};
```

Contract guarantees:

1. Monotonic sequence (`seq`) per turn.
2. Exactly one terminal event (`message_stop` or `error`) per stream.
3. Optional keepalive pings for long tool executions.

### 7.5 Capability negotiation contracts (`packages/adapter-codex`)

```ts
export type CapabilityMatrix = {
  protocolVersion: string;
  supports: {
    v2TurnStart: boolean;
    dynamicTools: boolean;
    structuredOutput: boolean;
    approvalCallbacks: boolean;
    parallelToolCalls: boolean;
    eventFamilies: string[];
  };
  limits: {
    maxDynamicTools: number;
    maxConcurrentCalls: number;
    timeoutCeilingMs: number;
  };
};
```

Contract guarantees:

1. Gateway behavior is gated by negotiated capabilities, not assumptions.
2. Unsupported features degrade through compatibility policy, never silent misbehavior.

## 8. Runtime State Machine (Turn Kernel)

### 8.1 States

1. `turn_init`
2. `turn_running`
3. `awaiting_tool_dispatch`
4. `awaiting_tool_result`
5. `awaiting_user_approval`
6. `awaiting_user_input`
7. `turn_resuming`
8. `turn_completed`
9. `turn_failed`
10. `turn_cancelled`

### 8.2 Invariants

1. At most one active terminal transition per turn.
2. Tool calls cannot complete without prior dispatch record.
3. Resume from `awaiting_tool_result` requires matching `callId`.
4. Cancellation preempts retries and marks unresolved calls as cancelled.

### 8.3 Failure semantics

1. Retryable transport failures enter bounded retry loop.
2. Non-retryable protocol mismatches fail fast with typed diagnostics.
3. Timeout paths produce structured error blocks with correlation IDs.

## 9. Compatibility Strategy

### 9.1 Compatibility profiles

1. `strict` profile
   1. Enforces spec-accurate validation and full event ordering checks.
   2. Best for CI, conformance tests, and release gates.
2. `balanced` profile (default production)
   1. Accepts forward fields/unknown blocks while preserving telemetry warnings.
   2. Degrades unsupported surfaces through declared fallbacks.
3. `legacy` profile
   1. Preserves old behavior for emergency rollback windows.

### 9.2 Claude Code parity matrix

| Surface | Current | Target | Strategy |
| --- | --- | --- | --- |
| Tool loop fidelity | Partial/captured placeholder | Full lifecycle parity | Turn kernel + tool runtime state machine |
| `tool_choice` object variants | Incomplete | Complete | Adapter-anthropic schema v2 |
| Streaming fidelity | Synthetic buffered SSE | Live event relay | Stream-relay + onDelta plumbing |
| Approvals and user input | Hardcoded deny/empty | Policy-driven + interactive | Approval runtime |
| Subagents/team routing | Minimal/absent runtime | Registry + routed orchestration | Subagent runtime |
| Server tools breadth | Mostly web_search | Extensible server registry | Tool runtime plugins |
| Drift hardening | Ad hoc | Capability matrix + versioned decoders | Adapter-codex v2 |
| CLI recoverability | Basic | Health-aware fallback and history | State-store + cli-v2 |

### 9.3 Backward compatibility guarantees

1. Existing `--engine claude|codex` semantics preserved.
2. Existing `/v1/messages` endpoint preserved.
3. Existing API key model preserved by default.
4. Legacy behavior available behind `CLAUDEX_COMPAT_PROFILE=legacy` during migration.

## 10. Migration Plan (Maximalist, Phased)

### Phase 0: Foundation scaffolding (Week 1)

Deliverables:

1. Create new packages: `ir-core`, `runtime-kernel`, `state-store`, `observability`.
2. Add shared type exports and lint/test pipelines.
3. Introduce compatibility profile env/config plumbing.

Exit criteria:

1. Monorepo builds with dual runtime scaffolding.
2. No behavioral changes in default route.

Rollback:

1. Disable `gateway_v2_enabled` feature flag.
2. Continue serving via existing gateway path.

### Phase 1: IR-first ingress/egress (Weeks 2-3)

Deliverables:

1. Implement `adapter-anthropic` parser to IR with strict + balanced modes.
2. Implement `adapter-anthropic` IR-to-response mappers.
3. Add contract fixtures for block ordering and unknown block retention.

Exit criteria:

1. Non-stream requests can round-trip via IR with parity snapshots.
2. Unknown fields/blocks telemetry generated under balanced profile.

Rollback:

1. Route parsing path switch back to current `protocol-anthropic` parser.

### Phase 2: Codex capability negotiation + v2 decoder (Weeks 3-4)

Deliverables:

1. Implement `adapter-codex` capability matrix probes.
2. Versioned event decoders (`vCurrent`, `vLegacy` family).
3. Negotiation-driven behavior gates.

Exit criteria:

1. Probe report includes machine-readable capability matrix.
2. Unsupported methods trigger typed compatibility errors, not generic failures.

Rollback:

1. Lock adapter to legacy decoder profile with `codex_decoder=legacy`.

### Phase 3: Turn kernel integration (Weeks 4-6)

Deliverables:

1. Replace ad hoc runTurn queue with explicit state machine in `runtime-kernel`.
2. Wire cancellation, retry, timeout, and idempotency.
3. Add robust terminal/transition invariants and tests.

Exit criteria:

1. Tool-heavy and retry-heavy tests pass under chaos/failure simulation.
2. No race-driven double completion events.

Rollback:

1. Keep dual execution path (`kernel_v1`, `kernel_v2`) behind flag.

### Phase 4: Tool runtime + approval runtime (Weeks 6-8)

Deliverables:

1. Move tool dispatch into `tool-runtime` with plugins and retry policy.
2. Add `approval-runtime` policy engine and interactive response adapters.
3. Replace hardcoded denial logic with policy mediation.

Exit criteria:

1. `item/tool/requestUserInput` and approval request methods produce real flows.
2. Tool call outcomes include structured status and diagnostics.

Rollback:

1. Fallback to "capture-only mode" plus legacy approvals under emergency flag.

### Phase 5: Subagent runtime + team orchestration (Weeks 8-10)

Deliverables:

1. Subagent registry ingestion (configurable paths + schema validation).
2. Subagent routing policy and correlation IDs.
3. Parallel subagent execution controls with bounded concurrency.

Exit criteria:

1. End-to-end subagent tool routing with deterministic result association.
2. `disable_parallel_tool_use` respected as concurrency policy, not capture-only heuristic.

Rollback:

1. Disable subagent routing and route all tasks to default agent descriptor.

### Phase 6: True streaming relay (Weeks 10-11)

Deliverables:

1. Replace synthetic SSE with live event relay from kernel/adapter events.
2. Introduce sequence numbers and stream keepalive support.
3. Stream error semantics normalized.

Exit criteria:

1. Stream conformance suite validates event order and terminal event behavior.
2. Long-running tool streams remain alive and recoverable.

Rollback:

1. Fallback to buffered synthetic stream path via feature gate.

### Phase 7: CLI v2 + state migration (Weeks 11-12)

Deliverables:

1. Introduce `config`/`state` schema versions and migration logic.
2. Add health-aware engine fallback policy, richer doctor, and structured status views.
3. Add request correlation filters in logs and status.

Exit criteria:

1. Existing config/state files auto-migrate non-destructively.
2. Doctor includes gateway-level parity probes.

Rollback:

1. Preserve old CLI command behavior under `cli_legacy_mode` gate.

### Phase 8: Shadow, canary, cutover (Weeks 12-14)

Deliverables:

1. Dual-run shadow mode comparing v1 vs v2 outputs (non-user impacting).
2. Canary rollout with weighted traffic on local sessions.
3. Cutover after SLO and parity thresholds hold.

Exit criteria:

1. Error budget within threshold for 7 consecutive days.
2. Compatibility matrix passes defined parity test suite.

Rollback:

1. One-command toggle to force v1 path globally.
2. Preserve migrated data compatibility with v1 readers.

## 11. Rollback Architecture

### 11.1 Feature flags (required)

1. `CLAUDEX_GATEWAY_V2_ENABLED`
2. `CLAUDEX_KERNEL_V2_ENABLED`
3. `CLAUDEX_STREAM_RELAY_V2_ENABLED`
4. `CLAUDEX_APPROVAL_RUNTIME_ENABLED`
5. `CLAUDEX_SUBAGENT_RUNTIME_ENABLED`
6. `CLAUDEX_COMPAT_PROFILE`
7. `CLAUDEX_CODEX_DECODER_PROFILE`

### 11.2 Rollback levels

1. **Level 1 (component rollback)**
   1. Disable a single module (e.g., stream relay v2) while keeping rest of v2 stack.
2. **Level 2 (runtime rollback)**
   1. Switch full turn orchestration to legacy kernel.
3. **Level 3 (gateway rollback)**
   1. Route all traffic through current `claudex-gateway` implementation.
4. **Level 4 (engine fallback)**
   1. Auto-switch runtime to native `claude` mode with diagnostics preserved.

### 11.3 Data rollback guarantees

1. Config/state migrations are additive and reversible (retain unknown fields).
2. Migration writes include backup snapshots (`state.bak.<timestamp>.json`).
3. Log format version tagged per event to allow mixed-reader compatibility.

## 12. Contract Testing and Validation Strategy

### 12.1 Test layers

1. **Unit contract tests**
   1. IR conversion, schema validation, state transitions, retry policies.
2. **Protocol fixture tests**
   1. Anthropic request/response fixtures, Codex event fixtures, malformed fixtures.
3. **Stream conformance tests**
   1. Ordered SSE sequences, mixed text+tool blocks, errors mid-stream.
4. **Integration tests**
   1. End-to-end turn flows including approvals and subagents.
5. **Shadow differential tests**
   1. Compare v1/v2 outputs and stop reasons on identical inputs.
6. **Chaos tests**
   1. Simulate codex process restarts, network failures, malformed events.

### 12.2 Parity gate checklist

Release gate to claim parity-ready:

1. Tool loop conformance suite: pass.
2. Streaming event-order suite: pass.
3. Approval interaction suite: pass.
4. Subagent routing suite: pass.
5. Unknown-field forward-compat suite: pass.
6. Failover/rollback drills: pass.

## 13. Operational Model (SLO + Telemetry)

### 13.1 Metrics

1. `turn_success_rate`
2. `turn_p95_latency_ms`
3. `tool_call_success_rate`
4. `approval_roundtrip_latency_ms`
5. `stream_disconnect_rate`
6. `compat_fallback_rate` (strict->balanced->legacy)
7. `unknown_block_count`
8. `decoder_mismatch_count`

### 13.2 Logs and traces

Required log dimensions:

1. `request_id`
2. `turn_id`
3. `session_id`
4. `engine`
5. `compat_profile`
6. `capability_matrix_hash`
7. `subagent_id`
8. `tool_call_id`

### 13.3 Incident playbooks

1. Protocol drift incident: pin decoder profile, capture fixtures, release adapter patch.
2. Tool storm incident: lower concurrency policy, enforce circuit breaker on tool runtime.
3. Stream instability incident: switch to buffered stream fallback gate.

## 14. Security and Safety-by-Architecture

1. Approval policy is explicit and least-privilege by default.
2. Tool runtime enforces schema validation pre-execution.
3. Sensitive value redaction centralized in observability package.
4. Loopback binding and API key enforcement remain mandatory defaults.
5. Subagent manifests are validated and signed/hashed when loaded from trusted paths.

## 15. Mapping Legacy Modules to Rewrite Modules

| Legacy module | Rewrite destination | Notes |
| --- | --- | --- |
| `protocol-anthropic` | `adapter-anthropic` + `ir-core` | Split parsing from IR contracts |
| `protocol-codex` | `adapter-codex` | Add versioned decoders/capability matrix |
| `codex-adapter` | `adapter-codex` + `runtime-kernel` | Transport vs orchestration separation |
| `claudex-gateway` | `claudex-gateway-v2` + `stream-relay` + `tool-runtime` | Remove monolith handler responsibilities |
| `claudex-cli` | `claudex-cli-v2` + `state-store` + `observability` | Introduce schema migrations + policy surfaces |

## 16. Implementation Risks and Mitigations

1. **Risk:** Protocol behavior ambiguity in undocumented Codex events.
   1. **Mitigation:** fixture capture harness + decoder profile pinning.
2. **Risk:** Increased complexity from module explosion.
   1. **Mitigation:** strict package boundaries and API ownership docs.
3. **Risk:** Migration fatigue with dual paths.
   1. **Mitigation:** time-boxed shadow phase and explicit cutover criteria.
4. **Risk:** Performance regression from IR and telemetry overhead.
   1. **Mitigation:** benchmark budgets and optional sampling for heavy traces.

## 17. Decision Log (Architecture Defaults)

1. Internal IR is mandatory; no direct Anthropic->Codex flattening in v2 core path.
2. Capability-negotiated behavior is mandatory; no unconditional hardcoded Codex assumptions.
3. Approvals are policy-driven and auditable; no global hardcoded deny in production mode.
4. Streaming relay is event-native by default; synthetic buffering kept only as rollback mode.
5. Subagent runtime is first-class, not bolt-on.

## 18. Compatibility Reference Anchors

Parity intent should continuously validate against official references:

1. Anthropic Messages API: [https://docs.anthropic.com/en/api/messages](https://docs.anthropic.com/en/api/messages)
2. Anthropic tool use flow: [https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/implement-tool-use](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/implement-tool-use)
3. Anthropic streaming semantics: [https://docs.anthropic.com/en/api/messages-streaming](https://docs.anthropic.com/en/api/messages-streaming)
4. Claude Code settings and permissions model: [https://docs.anthropic.com/en/docs/claude-code/settings](https://docs.anthropic.com/en/docs/claude-code/settings)
5. Claude Code subagents: [https://docs.anthropic.com/en/docs/claude-code/sub-agents](https://docs.anthropic.com/en/docs/claude-code/sub-agents)
6. Codex app-server/harness contract context: [https://github.com/openai/codex/blob/main/codex-rs/core/src/harness_docs.md](https://github.com/openai/codex/blob/main/codex-rs/core/src/harness_docs.md)

## 19. Final Blueprint Outcome

This rewrite plan shifts Claudex from a best-effort compatibility bridge to a **contract-governed compatibility runtime** that is explicitly designed for:

1. high-reasoning GPT-5.3-codex production workflows,
2. durable Claude Code parity evolution,
3. safe and observable migration without forcing risky big-bang cutovers.

