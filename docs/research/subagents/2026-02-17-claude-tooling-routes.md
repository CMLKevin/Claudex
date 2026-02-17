# Claude/Anthropic Tooling + Route Audit (Repo-Local, Code-Referenced)

Date: 2026-02-17  
Auditor: Agent C (Anthropic/Claude Tool/Route Mapper)  
Scope: `@claudex` Anthropic-facing protocol package, gateway routing/mapping, and adapter behaviors that directly shape Claude-side semantics.

## 1. Scope and Method

This audit is based on direct code inspection of the current workspace and focuses on:

- Anthropic request/response schemas and helper transforms.
- Gateway HTTP routes and SSE framing.
- Tool-use mapping (client tools, server tools, capture semantics, stop reasons).
- Adapter-side JSON-RPC methods that materially affect Anthropic behavior.
- CLI route injection mechanics (`ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`) as the entrypoint into the Anthropic-compatible surface.

Primary files inspected:

- `packages/protocol-anthropic/src/index.ts`
- `packages/protocol-anthropic/src/index.test.ts`
- `packages/claudex-gateway/src/index.ts`
- `packages/claudex-gateway/src/index.test.ts`
- `packages/claudex-gateway/src/tools/web-search.ts`
- `packages/codex-adapter/src/adapter.ts`
- `packages/codex-adapter/src/types.ts`
- `packages/protocol-codex/src/index.ts`
- `packages/claudex-cli/src/index.ts`
- `README.md`

## 2. End-to-End Anthropic Path in This Repo

1. CLI decides engine and (for `codex`) launches gateway + Claude process with Anthropic env override:
- `packages/claudex-cli/src/index.ts:95`
- `packages/claudex-cli/src/index.ts:222`
- `packages/claudex-cli/src/index.ts:272`
- `packages/claudex-cli/src/index.ts:326`

2. Claude process sends Anthropic-style HTTP to local gateway (`/v1/messages`, `/v1/models`, etc.).
- Gateway startup and route registration at `packages/claudex-gateway/src/index.ts:294`.

3. Gateway validates Anthropic body via Zod schema from `protocol-anthropic`.
- `packages/claudex-gateway/src/index.ts:373`
- `packages/protocol-anthropic/src/index.ts:56`

4. Gateway flattens Anthropic conversation into plain prompt text.
- `packages/claudex-gateway/src/index.ts:385`
- `packages/protocol-anthropic/src/index.ts:131`

5. Gateway maps Anthropic tool descriptors to Codex dynamic tools and runs adapter turn.
- `packages/claudex-gateway/src/index.ts:399`
- `packages/claudex-gateway/src/index.ts:446`

6. Adapter talks stdio JSON-RPC to Codex app-server and handles `item/tool/call` callbacks.
- `packages/codex-adapter/src/adapter.ts:542`
- `packages/codex-adapter/src/adapter.ts:697`
- `packages/codex-adapter/src/adapter.ts:727`

7. Gateway converts adapter output into Anthropic non-stream JSON or stream SSE event sequence.
- `packages/claudex-gateway/src/index.ts:589`
- `packages/claudex-gateway/src/index.ts:699`

## 3. Anthropic Protocol Surface (Schemas + Helper Methods)

### 3.1 Request/Response Schema Inventory

| Area | Implemented Shape | Code Reference | Notes |
|---|---|---|---|
| Content blocks | `text`, `tool_use`, `tool_result` | `packages/protocol-anthropic/src/index.ts:3` | Input accepts `tool_result`; output type excludes `tool_result`. |
| Message roles | `user` and `assistant` only | `packages/protocol-anthropic/src/index.ts:28` | No `system` role inside `messages`; system provided separately. |
| Tools | Union of client (`name`, `input_schema`) and server (`type`, optional `name`) | `packages/protocol-anthropic/src/index.ts:33` and `packages/protocol-anthropic/src/index.ts:39` | Both schemas are `.passthrough()`. |
| Tool choice | `auto`, `any`, `none`, or `{type:"tool",name}` | `packages/protocol-anthropic/src/index.ts:46` | No other strategy variants. |
| Messages request | model, max_tokens, system, messages, tools, controls, stream, metadata | `packages/protocol-anthropic/src/index.ts:56` | `metadata` is unbounded key/value record. |
| Messages response | assistant content: text or tool_use blocks | `packages/protocol-anthropic/src/index.ts:82` | `stop_reason` includes `error`; runtime also casts `null` in stream start. |
| Error response | `{type:"error", error:{type,message}}` | `packages/protocol-anthropic/src/index.ts:96` | Used by gateway error paths. |

### 3.2 Anthropic Helper Method Inventory

| Method | Purpose | Reference | Behavioral Risk |
|---|---|---|---|
| `toAnthropicInputText` | Convert one message to flat text lines | `packages/protocol-anthropic/src/index.ts:104` | Drops `tool_result.is_error` and structural block fidelity. |
| `anthropicConversationToPrompt` | Flatten full conversation (+system) into one prompt string | `packages/protocol-anthropic/src/index.ts:131` | Heavy lossy transform; no role-native structure after this boundary. |
| `estimateAnthropicInputTokens` | Rough token estimate from JSON stringified payload | `packages/protocol-anthropic/src/index.ts:152` | Char/4 heuristic, not tokenizer-accurate. |
| `extractLastUserText` | Pull latest user text block(s) | `packages/protocol-anthropic/src/index.ts:162` | Exported but currently unused in repo. |
| `buildSseEvent` | Format SSE `event:` + `data:` frame | `packages/protocol-anthropic/src/index.ts:185` | No escaping/validation of event names. |
| `roughTokenCount` | Char-based estimate | `packages/protocol-anthropic/src/index.ts:190` | Can misreport usage significantly for CJK/code-heavy payloads. |
| `normalizeAnthropicModel` | Default model only if empty string | `packages/protocol-anthropic/src/index.ts:198` | Pass-through for arbitrary model IDs. |

## 4. Gateway Route Handling Audit

### 4.1 Route Matrix

| Route | Method | Auth | Behavior | Reference |
|---|---|---|---|---|
| `/healthz` | GET | Required key check in `onRequest` | Returns health + capability report | `packages/claudex-gateway/src/index.ts:338` |
| `/v1/models` | GET | Required | Returns static single model record | `packages/claudex-gateway/src/index.ts:347` |
| `/v1/messages/count_tokens` | POST | Required | Validates full request schema, returns `input_tokens` estimate | `packages/claudex-gateway/src/index.ts:360` |
| `/v1/messages` | POST | Required | Main turn handling, tool mapping, adapter call, SSE/JSON response | `packages/claudex-gateway/src/index.ts:372` |

### 4.2 Request Guard + API Key Behavior

- API key accepted from `x-api-key` or `Authorization: Bearer`.
- Required value is exact match against gateway startup key (default `claudex-local`).
- 401 returns Anthropic-style `authentication_error` payload.

References:
- `packages/claudex-gateway/src/index.ts:71`
- `packages/claudex-gateway/src/index.ts:297`
- `packages/claudex-gateway/src/index.ts:323`
- `packages/claudex-gateway/src/index.ts:334`

### 4.3 `/v1/messages` Control Flow (Concrete)

1. Validate body with `AnthropicMessagesRequestSchema`.
2. Build request IDs and flatten prompt (`anthropicConversationToPrompt`).
3. Select tools using `tool_choice`.
4. Derive `GatewayToolDescriptor` entries with safe names and mode (`client_bridge` or `server_exec`).
5. Compute tool capture limit (`metadata.claudex_max_tool_calls`, env override, or default formula; forced 1 if `disable_parallel_tool_use`).
6. Run adapter turn with dynamic tools and tool callback.
7. Dedupe captured calls and choose response path:
- If tool calls captured: emit `tool_use` blocks + `stop_reason: tool_use`.
- Else: emit text content and stop reason from output controls.

References:
- `packages/claudex-gateway/src/index.ts:373`
- `packages/claudex-gateway/src/index.ts:385`
- `packages/claudex-gateway/src/index.ts:399`
- `packages/claudex-gateway/src/index.ts:401`
- `packages/claudex-gateway/src/index.ts:418`
- `packages/claudex-gateway/src/index.ts:425`
- `packages/claudex-gateway/src/index.ts:446`
- `packages/claudex-gateway/src/index.ts:577`
- `packages/claudex-gateway/src/index.ts:589`
- `packages/claudex-gateway/src/index.ts:699`

## 5. Message Transformations (Anthropic <-> Gateway <-> Codex)

### 5.1 Anthropic Input -> Prompt Text

Transform characteristics:

- `system` string is prefixed as `System: ...`; `system` array is JSON-stringified.
- `messages` are flattened with role prefixes `User:` / `Assistant:`.
- `tool_use` and `tool_result` blocks become plain text lines with JSON stringified payloads.
- All structure is collapsed before Codex receives it.

References:
- `packages/protocol-anthropic/src/index.ts:136`
- `packages/protocol-anthropic/src/index.ts:138`
- `packages/protocol-anthropic/src/index.ts:113`
- `packages/protocol-anthropic/src/index.ts:118`
- `packages/protocol-anthropic/src/index.ts:123`

Operational implication: this bridge is semantic, not structural; any Claude-side nuance in block typing is represented as prose-like serialization.

### 5.2 Codex Dynamic Tool Call -> Anthropic Tool Block

Transform characteristics:

- Gateway creates safe dynamic names for Codex (`tool_<index>_<sanitized>`).
- Captured calls are remapped back to descriptor display names in final Anthropic `tool_use` block.
- SSE mode sends `input_json_delta` chunks; non-stream mode sends full `input` object inline.

References:
- `packages/claudex-gateway/src/index.ts:103`
- `packages/claudex-gateway/src/index.ts:404`
- `packages/claudex-gateway/src/index.ts:546`
- `packages/claudex-gateway/src/index.ts:616`
- `packages/claudex-gateway/src/index.ts:704`

### 5.3 Output Controls

- Stop sequences are applied by first occurrence string index in final text.
- Max tokens is approximated by character cap (`max_tokens * 4`).
- If tool calls are returned, stop reason forced to `tool_use` and output tokens forced to `0`.

References:
- `packages/claudex-gateway/src/index.ts:251`
- `packages/claudex-gateway/src/index.ts:264`
- `packages/claudex-gateway/src/index.ts:281`
- `packages/claudex-gateway/src/index.ts:717`
- `packages/claudex-gateway/src/index.ts:721`

## 6. Tool-Use Semantics Audit

### 6.1 Tool Selection Semantics

- `tool_choice: none` removes all tools.
- `tool_choice: auto|any|undefined` keeps full supplied tool set.
- `tool_choice: {type:"tool",name}` matches against display name only, first hit wins.
- Unknown named tool throws and maps to 400.

References:
- `packages/claudex-gateway/src/index.ts:236`
- `packages/claudex-gateway/src/index.ts:244`
- `packages/claudex-gateway/src/index.ts:246`
- `packages/claudex-gateway/src/index.ts:748`

### 6.2 Client Bridge vs Server Exec Modes

Mode resolution:

- Any tool object with string `type` is treated as server tool (`server_exec`).
- Otherwise tools with `name` + `input_schema` are treated as client bridge.

References:
- `packages/claudex-gateway/src/index.ts:171`
- `packages/claudex-gateway/src/index.ts:175`
- `packages/claudex-gateway/src/index.ts:229`

Execution behavior:

- Client bridge tools: captured and returned as Anthropic `tool_use`; not executed by gateway.
- Server tools: executed only for `type` starting with `web_search`; all others return failure text.

References:
- `packages/claudex-gateway/src/index.ts:438`
- `packages/claudex-gateway/src/index.ts:451`
- `packages/claudex-gateway/src/index.ts:476`
- `packages/claudex-gateway/src/index.ts:477`
- `packages/claudex-gateway/src/index.ts:529`

### 6.3 Parallel Tool Semantics

Implemented behavior:

- `disable_parallel_tool_use: true` sets capture cap to exactly 1 call.
- Otherwise cap is bounded to `[1, 32]` based on metadata/env/default formula.
- Adapter itself runs a single active turn with serialized queue.

References:
- `packages/claudex-gateway/src/index.ts:425`
- `packages/claudex-gateway/src/index.ts:427`
- `packages/codex-adapter/src/adapter.ts:107`
- `packages/codex-adapter/src/adapter.ts:323`

Interpretation: this is call-capture throttling, not true parallel execution orchestration.

### 6.4 Tool Call Capture and Interrupt Behavior

- Adapter pushes each captured call into `activeTurn.capturedToolCalls` when capture policy allows.
- After reaching `maxCapturedToolCalls`, adapter sends `turn/interrupt` asynchronously.
- Gateway dedupes captured calls by `callId` before responding.

References:
- `packages/codex-adapter/src/adapter.ts:751`
- `packages/codex-adapter/src/adapter.ts:756`
- `packages/codex-adapter/src/adapter.ts:776`
- `packages/claudex-gateway/src/index.ts:139`
- `packages/claudex-gateway/src/index.ts:577`

## 7. Adapter JSON-RPC Method Handling Relevant to Claude Side

### 7.1 Outbound Requests to Codex App-Server

Key methods invoked:

- `initialize`
- `model/list`
- `thread/start`
- `turn/start`
- `turn/interrupt` (capture cap reached)

References:
- `packages/codex-adapter/src/adapter.ts:527`
- `packages/codex-adapter/src/adapter.ts:357`
- `packages/codex-adapter/src/adapter.ts:559`
- `packages/codex-adapter/src/adapter.ts:233`
- `packages/codex-adapter/src/adapter.ts:777`

### 7.2 Inbound Server Requests Handled by Adapter

Handled cases:

- `account/chatgptAuthTokens/refresh`
- `item/tool/requestUserInput` (always empty answers)
- approval-related methods (always denied/declined)
- `item/tool/call` (dynamic tool callback path)

References:
- `packages/codex-adapter/src/adapter.ts:697`
- `packages/codex-adapter/src/adapter.ts:707`
- `packages/codex-adapter/src/adapter.ts:711`
- `packages/codex-adapter/src/adapter.ts:719`
- `packages/codex-adapter/src/adapter.ts:727`

### 7.3 Inbound Notifications Consumed for Turn Output

- `item/agentMessage/delta`
- `item/completed`
- legacy-ish variants:
  - `codex/event/agent_message_delta`
  - `codex/event/item_completed`

References:
- `packages/codex-adapter/src/adapter.ts:799`
- `packages/codex-adapter/src/adapter.ts:809`
- `packages/codex-adapter/src/adapter.ts:830`
- `packages/codex-adapter/src/adapter.ts:840`

## 8. Concrete Mismatches and Fragile Spots

Severity legend: High = likely to break expected client behavior; Medium = compatibility gaps or brittle paths; Low = observability/ergonomics debt.

| Severity | Finding | Evidence | Why Fragile / Mismatch |
|---|---|---|---|
| High | Lossy conversation transform to plain text | `packages/protocol-anthropic/src/index.ts:131` | Structural block semantics (`tool_result.is_error`, typed content) are flattened; behavior may drift from Claude-native expectations. |
| High | `tool_result.is_error` accepted but dropped in prompt transform | `packages/protocol-anthropic/src/index.ts:19` and `packages/protocol-anthropic/src/index.ts:118` | Errorness signal is not preserved when constructing Codex prompt. |
| High | Tool classification can be skewed by passthrough `type` field | `packages/protocol-anthropic/src/index.ts:37` and `packages/claudex-gateway/src/index.ts:175` | Client tool objects that include `type` become server tools by runtime guard. |
| High | Non-web server tools are hard-failed as text | `packages/claudex-gateway/src/index.ts:529` | Server tool ecosystem is effectively single-tool (`web_search*`) despite schema admitting arbitrary server types. |
| High | Parallel tool flag throttles capture, not execution concurrency | `packages/claudex-gateway/src/index.ts:425` and `packages/codex-adapter/src/adapter.ts:323` | Name suggests parallel behavior control, but implementation is capture count + serialized turn queue. |
| High | Dynamic tool approval/user-input callbacks are auto-denied/empty | `packages/codex-adapter/src/adapter.ts:707` and `packages/codex-adapter/src/adapter.ts:711` | Any workflow requiring runtime user approval/input cannot complete naturally. |
| Medium | Model normalization is permissive while `/v1/models` is static single ID | `packages/protocol-anthropic/src/index.ts:198` and `packages/claudex-gateway/src/index.ts:347` | Arbitrary requested model IDs are echoed even though model list exposes one synthetic model. |
| Medium | Stream start message type mismatch is bypassed via cast | `packages/claudex-gateway/src/index.ts:599` and `packages/protocol-anthropic/src/index.ts:88` | `stop_reason` typed non-null but set to `null` during stream start through `as unknown` cast. |
| Medium | Dedupe by `callId` only | `packages/claudex-gateway/src/index.ts:139` | Colliding call IDs across tools will drop later calls silently. |
| Medium | Tool choice name matching is first-match and display-name based | `packages/claudex-gateway/src/index.ts:244` | Duplicate names are ambiguous; safe internal names are not exposed for deterministic disambiguation. |
| Medium | Output token accounting is rough char heuristic | `packages/protocol-anthropic/src/index.ts:190` and `packages/claudex-gateway/src/index.ts:721` | Usage may diverge from real tokenization; can skew client-side budgeting logic. |
| Medium | Web search implementation depends on DuckDuckGo HTML scraping | `packages/claudex-gateway/src/tools/web-search.ts:21` | Parser is tightly coupled to markup classes and regex capture shape; upstream layout changes will break extraction. |
| Medium | Web search has no explicit timeout/retry/circuit-breaker | `packages/claudex-gateway/src/tools/web-search.ts:111` | Long upstream hangs can stall turn completion and degrade route SLOs. |
| Medium | Metadata override key (`claudex_max_tool_calls`) is implicit and weakly validated | `packages/claudex-gateway/src/index.ts:418` | Hidden control channel can alter tool capture behavior without strict schema bounds in request schema. |
| Medium | Tool response content modes are mutually exclusive in final message | `packages/claudex-gateway/src/index.ts:703` | If any captured tools exist, text response is omitted entirely; mixed text + tool_use block output is not represented. |
| Medium | Adapter prompt baseline forbids local shell/filesystem mutation | `packages/codex-adapter/src/adapter.ts:57` | Helpful safety guard, but may conflict with clients expecting richer local tool behavior mediated by approvals. |
| Low | `extractLastUserText` is dead export | `packages/protocol-anthropic/src/index.ts:162` | Unused helper increases API surface without current role. |
| Low | Gateway auth default key is static (`claudex-local`) unless overridden | `packages/claudex-gateway/src/index.ts:297` | Local-only threat model is assumed; accidental exposure would be weakly protected. |
| Low | Route test coverage is thin for core Anthropic flows | `packages/claudex-gateway/src/index.test.ts:1` | Existing tests cover helper utilities only, not route-level behavior or SSE correctness. |

## 9. Assumptions This Design Currently Makes

1. Anthropic clients provide full conversation context each request, so gateway can create ephemeral Codex threads (`ephemeral: true`) without persistent thread mapping.  
Reference: `packages/codex-adapter/src/adapter.ts:553`.

2. Tool bridge contract is split-mode:
- client tools are surfaced as `tool_use` for upstream execution,
- server tools are locally executed only for supported `type` prefixes (`web_search`).  
Reference: `packages/claudex-gateway/src/index.ts:229`, `packages/claudex-gateway/src/index.ts:477`.

3. Approximate token accounting is acceptable for compatibility (`roughTokenCount`).  
Reference: `packages/protocol-anthropic/src/index.ts:190`.

4. Serialized turn execution is acceptable even when handling tool-rich workflows.  
Reference: `packages/codex-adapter/src/adapter.ts:323`.

5. Approval workflows should fail-closed by default.  
Reference: `packages/codex-adapter/src/adapter.ts:711`, `packages/codex-adapter/src/adapter.ts:723`.

## 10. Route + Protocol Coverage Gaps in Tests

Observed tests:

- Anthropic schema/helpers unit tests: `packages/protocol-anthropic/src/index.test.ts:10`.
- Gateway helper tests only (`dedupe`, chunking): `packages/claudex-gateway/src/index.test.ts:6`.
- E2E tests focus on CLI status/config defaults, not `/v1/messages` semantics: `packages/e2e/src/smoke.test.ts:11`.

Missing high-value tests:

- `/v1/messages` route tests for `tool_choice`, server/client tool mixtures, and `disable_parallel_tool_use` behavior.
- SSE event ordering contract tests (`message_start` -> block events -> `message_delta` -> `message_stop`) across text and `tool_use` paths.
- Regression tests for ambiguous tool definitions (`type` + `input_schema`) and duplicate names.
- Failure-path tests for server tool unsupported types and web search upstream failures/timeouts.

## 11. Prioritized Hardening Targets (Protocol/Route-Specific)

1. Introduce a stricter discriminated tool schema at gateway boundary to avoid `type`-based misclassification of passthrough client tools.

2. Preserve richer message structure between Anthropic payload and Codex adapter (or codify deterministic reversible encoding), especially `tool_result` metadata (`is_error`).

3. Expand server tool execution abstraction beyond web search with explicit allowlist and typed executor registry.

4. Replace usage heuristics with a tokenizer-accurate strategy (or clearly mark estimates as estimates in response metadata).

5. Add route-level tests for `/v1/messages` non-stream + stream behavior, including content block sequences and stop-reason edge cases.

6. Add explicit web-search timeout/retry policy and failure classification so upstream receives stable, typed failure semantics.

## 12. Bottom Line

This codebase already establishes a coherent Anthropic-compatible bridge surface (`/v1/messages`, SSE framing, tool capture loop), but its compatibility is intentionally approximate in three critical areas: conversation flattening, tool-type discrimination, and true parallel tool orchestration. The highest fragility is not basic routing; it is semantic fidelity under tool-heavy and edge-case payloads.
