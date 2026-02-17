# Protocol Translation Gap Analysis: Anthropic <-> Codex

Date: 2026-02-17  
Owner: Agent D (Protocol Translation Gap Analyst)  
Scope: deep analysis of request/response translation, schema fidelity, streaming semantics, tool loop compatibility, and protocol-drift risk between:

- `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts`

## 1. Executive Summary

The current bridge works for a narrow “text + simple tool_use capture” happy path, but it is **not wire-faithful** to modern Anthropic Messages semantics and is fragile against Codex protocol evolution.

Most severe issues:

1. **Tool loop semantic break (Critical):** client tools are “captured” with placeholder success content fed back to Codex before real tool execution, then interrupted (`turn/interrupt`) as a side-channel. This is lossy and can desynchronize model state from the Anthropic tool loop.
2. **Schema mismatch against current Anthropic tool_choice shape (Critical):** parser expects string literals (`"auto"|"any"|"none"`) or `{type:"tool",name}`, while current Anthropic API shape is object-based tool choices (`{type:"auto"}`, `{type:"any"}`, `{type:"none"}`, `{type:"tool",name}`), each with optional `disable_parallel_tool_use`.
3. **Conversation flattening is highly lossy (High):** structured content blocks are flattened to plain prompt lines; block typing, ordering guarantees, and error metadata are mostly discarded.
4. **Streaming is synthetic, not true relay (High):** gateway buffers full Codex turn then emits reconstructed SSE. Event timing, usage accumulation, ping behavior, and error-path semantics are not protocol-equivalent.
5. **Model contract mismatch (High):** request `model` is echoed in response but not actually used for Codex execution (adapter model fixed at startup).

## 2. Evidence-Based Translation Map

| Stage | Source | Current behavior | Notes |
| --- | --- | --- | --- |
| Request validation | `protocol-anthropic` schema | Strict Zod parse with fixed known keys; unknown top-level keys are stripped by default | `AnthropicMessagesRequestSchema` at `.../protocol-anthropic/src/index.ts:56` |
| Conversation transform | `anthropicConversationToPrompt` | Converts structured conversation into plain text transcript (`User:` / `Assistant:` lines) | `.../protocol-anthropic/src/index.ts:131` |
| Tool descriptors -> Codex dynamic tools | gateway `toolDescriptors` mapping | Sanitizes names, maps `input_schema`, mode split (`client_bridge` vs `server_exec`) | `.../claudex-gateway/src/index.ts:401` |
| Anthropic request -> Codex turn | `adapter.runTurn` | Starts new ephemeral thread each request, sends one text input block (flattened prompt), no structured Anthropic block carryover | `.../codex-adapter/src/adapter.ts:222`, `:233`, `:542` |
| Codex dynamic tool request handling | adapter `handleServerRequest("item/tool/call")` | Executes callback or placeholder response; capture mode can interrupt turn asynchronously | `.../codex-adapter/src/adapter.ts:727` |
| Codex notifications -> text | adapter `handleTurnNotification` | Supports only a subset of event names and payload shapes | `.../codex-adapter/src/adapter.ts:799` |
| Codex result -> Anthropic response | gateway | Produces text response or `tool_use` blocks; synthetic SSE if stream=true | `.../claudex-gateway/src/index.ts:589`, `:699` |

## 3. Schema Mismatch Inventory

### 3.1 Request/Field-Level Mismatches

| ID | Category | Expected contract | Current implementation | Impact | Severity | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | `tool_choice` shape | Modern Anthropic docs use object forms (`{type:"auto"|"any"|"none"|"tool"}`) | Schema accepts string literals for `auto/any/none`; object only for `{type:"tool",name}` | Valid clients can get 400 parse errors | Critical | `.../protocol-anthropic/src/index.ts:46` |
| S2 | `disable_parallel_tool_use` placement | Exposed under tool_choice object in current docs | Implemented as top-level request field and never read from tool_choice object | Semantic divergence for clients using object-form placement | High | `.../protocol-anthropic/src/index.ts:63`, `.../claudex-gateway/src/index.ts:425` |
| S3 | Missing request controls | Messages API includes controls like `temperature`, `top_p`, `top_k`, `thinking`, `service_tier`, etc. | Not represented in schema; stripped during parse | Silent feature loss and behavioral mismatch | High | `.../protocol-anthropic/src/index.ts:56` |
| S4 | Content block coverage | Anthropic content supports more than `text/tool_use/tool_result` (e.g. image/document/thinking variants) | Schema only permits 3 block types | Input incompatibility and dropped modalities | High | `.../protocol-anthropic/src/index.ts:22` |
| S5 | Tool result nested block typing | Tool result content may include typed blocks | `tool_result.content` accepts `string | unknown[]`, later stringifies arrays | Structure and type info lost | High | `.../protocol-anthropic/src/index.ts:15`, `:119` |
| S6 | `is_error` propagation | Tool errors should remain machine-readable in loop | `is_error` parsed but ignored in prompt transform and downstream routing | Tool failure semantics diluted | High | `.../protocol-anthropic/src/index.ts:19`, `:118` |
| S7 | Unknown top-level handling | Forward compatibility usually tolerates new fields | Zod object without `.passthrough()` strips unknown keys | Future fields are silently dropped | Medium | `.../protocol-anthropic/src/index.ts:56` |

### 3.2 Response Schema Mismatches

| ID | Category | Expected contract | Current implementation | Impact | Severity | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | Response content coverage | Anthropic responses may include richer content block families | Response type is `text | tool_use` only | Incompatible with richer client expectations | High | `.../protocol-anthropic/src/index.ts:86` |
| R2 | Model fidelity | Response model should represent executed model | Gateway echoes normalized request model; adapter execution model fixed at startup | Response can claim a model that was never used | High | `.../claudex-gateway/src/index.ts:383`, `.../codex-adapter/src/adapter.ts:114` |
| R3 | Stop reason lifecycle | `stop_reason` should reflect real generation/tool behavior | Tool capture forces `stop_reason="tool_use"` when any captured call exists; mixed text+tool responses unsupported | Potentially discards assistant text and distorts stop semantics | High | `.../claudex-gateway/src/index.ts:586`, `:703` |

## 4. Lossy Transform Inventory

| ID | Transform | Current behavior | Loss mode | Severity | Evidence |
| --- | --- | --- | --- | --- | --- |
| L1 | Structured message flattening | Conversation converted to transcript text lines (`User:` / `Assistant:`) | Block boundaries, type fidelity, and some ordering guarantees are erased | High | `.../protocol-anthropic/src/index.ts:104`, `:131` |
| L2 | System prompt handling | `system` arrays are JSON-stringified into one line | Structured system semantics reduced to opaque blob text | Medium | `.../protocol-anthropic/src/index.ts:138` |
| L3 | Tool result flattening | Array content stringified with `JSON.stringify` | Nested content block semantics lost | High | `.../protocol-anthropic/src/index.ts:119` |
| L4 | Tool metadata reduction | Server tool schema mapped to generic web-search-like input schema | Tool-specific argument contract can be replaced/misrepresented | High | `.../claudex-gateway/src/index.ts:202` |
| L5 | Max token control | `max_tokens` applied post-hoc as character truncation (`*4`) | Not true decoder-side limit; semantics diverge under long generations | High | `.../claudex-gateway/src/index.ts:251`, `:281` |
| L6 | Stop sequence control | `stop_sequences` applied only after full text exists | No early stop; extra model work/tokens and possible side effects | High | `.../claudex-gateway/src/index.ts:264` |
| L7 | Token accounting | Usage estimated via rough char/4 function | Non-authoritative token counts; monitoring/billing drift | Medium | `.../protocol-anthropic/src/index.ts:190`, `.../claudex-gateway/src/index.ts:579` |

## 5. Streaming and Event-Order Pitfalls

| ID | Pitfall | Current behavior | Why this is risky | Severity | Evidence |
| --- | --- | --- | --- | --- | --- |
| E1 | Synthetic streaming | Gateway waits for full turn result, then emits SSE from buffered text/tool calls | Loses real-time parity and true event timing from backend | High | `.../claudex-gateway/src/index.ts:446`, `:589` |
| E2 | No `onTextDelta` plumbed to gateway stream | Adapter supports deltas but gateway does not consume them | Prevents true incremental relay; stream is reconstructed | High | `.../codex-adapter/src/types.ts:55`, `.../claudex-gateway/src/index.ts:446` |
| E3 | Error path inconsistency for `stream=true` | SSE `error` is sent only if headers already sent; otherwise JSON error response | Streaming clients can see non-SSE responses unexpectedly | Medium | `.../claudex-gateway/src/index.ts:738` |
| E4 | Missing ping and unknown-event handling surface | SSE emits only fixed subset | Lower compatibility with clients expecting periodic ping or future event types | Medium | `.../claudex-gateway/src/index.ts:602` |
| E5 | Usage reporting model | Emits one final `message_delta` usage snapshot | Diverges from cumulative-delta expectation in Anthropic docs | Medium | `.../claudex-gateway/src/index.ts:633`, `:683` |
| E6 | Chunking semantics | Tool/input and text split by fixed 80-char chunks | Arbitrary chunk boundaries can complicate downstream reconstruction assumptions | Low | `.../claudex-gateway/src/index.ts:92`, `:165` |

## 6. Tool-Call Compatibility Gaps

### 6.1 Critical Loop Semantics

| ID | Gap | Current behavior | Consequence | Severity | Evidence |
| --- | --- | --- | --- | --- | --- |
| T1 | Placeholder tool execution for client tools | Gateway returns “captured” placeholder content to Codex for client tools | Codex observes synthetic success before real external tool result exists | Critical | `.../claudex-gateway/src/index.ts:552`, `.../codex-adapter/src/adapter.ts:774` |
| T2 | Interrupt-as-control-plane for capture | When capture limit reached, adapter asynchronously requests `turn/interrupt` | Race conditions and order ambiguity if more tool calls/messages arrive before interrupt takes effect | High | `.../codex-adapter/src/adapter.ts:776` |
| T3 | `tool_choice:any` behavior | Treated effectively like `auto` in selection logic | Cannot enforce “must call a tool” semantics | High | `.../claudex-gateway/src/index.ts:241` |
| T4 | Tool result ordering validation | No validation that user `tool_result` blocks immediately follow assistant tool use | Invalid histories can pass through and degrade model behavior | High | `.../protocol-anthropic/src/index.ts:131` |

### 6.2 Tool Type Coverage and Schema Fidelity

| ID | Gap | Current behavior | Consequence | Severity | Evidence |
| --- | --- | --- | --- | --- | --- |
| T5 | Server tool support breadth | Only `web_search*` is executable server-side | Other server tools hard-fail with “unsupported” | High | `.../claudex-gateway/src/index.ts:477`, `:529` |
| T6 | Server tool input schema fidelity | Non-client tools all get generic web-search-like schema | Mismatch between declared tool contract and executable expectations | High | `.../claudex-gateway/src/index.ts:202` |
| T7 | Tool error semantics | Tool failures represented as plain text `inputText` in tool result to Codex | Machine-readable error typing lost | Medium | `.../claudex-gateway/src/index.ts:481`, `:518` |
| T8 | Dedupe strategy | Dedupe by `callId` keeps first only | Later corrected/retried calls with same id can be hidden | Medium | `.../claudex-gateway/src/index.ts:139` |

## 7. Codex Protocol Drift and Adapter Fragility

| ID | Drift vector | Current behavior | Risk | Severity | Evidence |
| --- | --- | --- | --- | --- | --- |
| C1 | Narrow notification coverage | Adapter handles a small fixed set of notification method names and payload shapes | New/renamed Codex events may silently degrade output capture | High | `.../codex-adapter/src/adapter.ts:799` |
| C2 | Typed assumptions for `item/tool/call` | Assumes fixed flat params shape (`threadId`, `turnId`, `callId`, `tool`, `arguments`) | Shape changes can break tool loop runtime | High | `.../codex-adapter/src/adapter.ts:733` |
| C3 | Outbound framing strategy | `encodeContentLengthMessage` sends newline-delimited JSON only | If Codex tightens framing requirements, requests may fail | Medium | `.../protocol-codex/src/index.ts:64` |
| C4 | Hardcoded thread/turn params | Includes fixed fields (`sandbox`, `sandboxPolicy`, `summary`, `outputSchema:null`) | Protocol evolution can invalidate defaults quickly | Medium | `.../codex-adapter/src/adapter.ts:233`, `:543` |
| C5 | Ephemeral thread-per-request | Always starts new ephemeral thread | No native continuity; depends entirely on lossy prompt replay | High | `.../codex-adapter/src/adapter.ts:542`, `:553` |

## 8. Prioritized Remediation Design

## 8.1 Design Goals

1. Preserve Anthropic message/tool/stream semantics losslessly where possible.
2. Keep Codex adapter resilient to protocol drift via versioned capability negotiation.
3. Remove synthetic tool-loop shortcuts that feed fake results to Codex.
4. Provide deterministic, contract-tested behavior for both non-streaming and streaming paths.

### 8.2 Phase Plan (Priority-Ordered)

| Phase | Priority | Outcome | Key changes |
| --- | --- | --- | --- |
| P0 | Critical | Stop semantic corruption in tool loops | Replace placeholder-success tool flow with explicit tool-call handoff state machine; do not report synthetic success back to Codex for client-bridge tools |
| P1 | High | Restore request/response schema compatibility | Upgrade `AnthropicMessagesRequestSchema` to support object-form `tool_choice`, expanded content blocks, pass-through/version gates for forward fields |
| P2 | High | True streaming parity | Introduce adapter-level event stream API; gateway relays live deltas instead of post-hoc reconstruction |
| P3 | High | Preserve structured conversation semantics | Replace transcript flattening with typed internal IR (messages, blocks, tool linkage, error flags) and renderers per backend |
| P4 | Medium | Drift-resilient Codex protocol integration | Add capability probes for method/event names + payload versions; fallback adapters for v1/v2 event families |
| P5 | Medium | Contract-grade tests and observability | Add fixture-based translation tests, SSE sequence tests, and runtime counters for dropped fields/unsupported blocks |

### 8.3 Detailed Remediation Blueprint

#### P0. Tool Loop State Machine (must-do first)

- Introduce explicit states per turn: `await_model`, `await_tool_dispatch`, `await_tool_result`, `resume_model`, `completed`.
- For client tools:
  - Return a deterministic “pending external result” acknowledgment to Codex only if required by protocol.
  - Avoid semantically “successful execution” placeholders containing fabricated natural-language content.
  - Bind each `callId` to a pending record and require externally supplied result before continuation.
- Move interrupt logic from “capture quota reached” to explicit state transitions and deadlines.

#### P1. Anthropic Schema Parity Pack

- Update request schema to accept:
  - object-form `tool_choice` variants (`auto`, `any`, `none`, `tool`) with optional `disable_parallel_tool_use`.
  - broader content block unions (at minimum pass-through parse for unknown block types with diagnostics).
  - additional known top-level controls as optional fields; preserve unknown fields in a `passthrough` envelope.
- Add strict mode + lenient mode:
  - strict for contract tests;
  - lenient for production forward compatibility with telemetry.

#### P2. Streaming Relay Architecture

- Extend adapter API with event emitter/callback stream delivering:
  - message lifecycle events;
  - content block events with indices;
  - tool call lifecycle events;
  - backend error/classification events.
- Gateway emits SSE directly from adapter events:
  - no post-hoc chunk synthesis for standard text path;
  - consistent stream error behavior when `stream=true`;
  - optional keepalive ping timer.
- Preserve ordering guarantees with monotonic sequence numbers per turn.

#### P3. Intermediate Representation (IR) for Lossless Translation

- Add a typed IR layer between Anthropic wire format and Codex requests:
  - `IRMessage(role, blocks[])`,
  - `IRBlock(text|tool_use|tool_result|image|document|unknown)`,
  - `IRToolLink(tool_use_id, status, is_error, source)`.
- Anthropic parser populates IR without flattening.
- Codex renderer converts IR to backend-compatible input while retaining recoverable metadata.
- On response path, reconstruct Anthropic-compatible blocks from IR + Codex events.

#### P4. Codex Drift Hardening

- Add startup probe matrix:
  - supported notification methods;
  - required request/response shapes;
  - framing compatibility.
- Version-gate event decoders with runtime metrics on unknown methods/fields.
- Fail-fast with precise diagnostics when minimum protocol capabilities are missing.

#### P5. Contract Tests + Telemetry

- Build fixture suites for:
  - tool_choice variants;
  - mixed content blocks;
  - multi-tool parallel vs disabled parallel;
  - stream error behavior.
- Add “translation loss counters”:
  - dropped fields count;
  - unknown block count;
  - synthetic fallback usage count;
  - tool-loop desync detections.

## 9. Recommended Validation Matrix

| Test class | Must validate | Suggested location |
| --- | --- | --- |
| Schema compatibility tests | Object-form `tool_choice`, optional controls, unknown-field retention behavior | `.../packages/protocol-anthropic/src/index.test.ts` |
| Conversation fidelity tests | Round-trip preservation of block ordering/types/flags through IR | new protocol translator test package |
| Tool-loop integration tests | Client tool pending->result->resume lifecycle without placeholder success corruption | `.../packages/claudex-gateway` + adapter integration tests |
| Streaming sequence tests | True event order, cumulative usage policy, error-path behavior for `stream=true` | `.../packages/claudex-gateway/src/index.test.ts` |
| Drift tests | Unknown Codex notification method handling and compatibility negotiation | `.../packages/codex-adapter` tests |

## 10. External Reference Notes (for compatibility expectations)

- Anthropic Streaming Messages event flow and cumulative usage semantics:  
  [https://docs.anthropic.com/claude/reference/messages-streaming](https://docs.anthropic.com/claude/reference/messages-streaming)
- Anthropic tool-use/tool-result ordering and formatting rules:  
  [https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/implement-tool-use](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/implement-tool-use)
- Current API reference snippets for tool_choice object variants and broader content schema:  
  [https://platform.claude.com/docs/en/api/messages](https://platform.claude.com/docs/en/api/messages)

## 11. Bottom Line

The bridge is operational but currently behaves as a **best-effort protocol approximation**, not a faithful translation layer.  
To reach robust compatibility, the highest leverage sequence is:

1. Fix client-tool loop semantics (remove placeholder-success corruption),
2. update schema parity (especially `tool_choice` + block coverage),
3. implement true event relay streaming,
4. introduce an IR to prevent future lossy transforms,
5. lock behavior with contract fixtures and drift probes.

