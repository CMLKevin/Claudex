# Codex Tooling Routes Audit (Repository-Wide)

## Scope
This document audits **Codex-side invocation and routing** across the repository, with emphasis on:

- CLI orchestration into Codex mode
- Gateway HTTP endpoints and tool routing
- Adapter JSON-RPC transport and event handling
- Protocol/data contracts crossing package boundaries
- Failure propagation points and protocol assumptions that can break on Codex drift

Primary source files audited:

- `packages/claudex-cli/src/index.ts`
- `packages/claudex-cli/src/doctor.ts`
- `packages/claudex-cli/src/state.ts`
- `packages/claudex-cli/src/config.ts`
- `packages/claudex-gateway/src/index.ts`
- `packages/claudex-gateway/src/tools/web-search.ts`
- `packages/codex-adapter/src/adapter.ts`
- `packages/codex-adapter/src/types.ts`
- `packages/protocol-codex/src/index.ts`
- `packages/protocol-anthropic/src/index.ts`

---

## Executive Topology

```mermaid
flowchart LR
  User["User runs claudex/claude"] --> Launcher["./claudex bash launcher"]
  Launcher --> CLI["@claudex/claudex-cli\nmain()"]
  CLI -->|"engine=codex"| Gateway["startClaudexGateway()\nFastify API"]
  CLI -->|"engine=claude"| NativeClaude["spawn claude directly"]

  Gateway --> Adapter["CodexAdapter"]
  Adapter --> CodexBin["codex app-server --listen stdio://"]
  Adapter --> ProtoCodex["@claudex/protocol-codex\nJSON-RPC framing/parser"]

  Gateway --> ProtoAnthropic["@claudex/protocol-anthropic\nAnthropic schema + SSE"]
  Gateway --> WebSearch["server tool: web_search"]

  Doctor["claudex doctor"] --> Adapter
```

Key consequence: the runtime is a **translation stack**:

1. Anthropic-style HTTP (`/v1/messages`) enters gateway.
2. Gateway flattens conversation/tool controls into a Codex turn prompt + dynamic tool specs.
3. Adapter runs Codex JSON-RPC over stdio and maps Codex events back into Anthropic text/tool_use responses.

---

## Package Dependency and Ownership of Behavior

| Package | Role in codex path | Core exported surface |
|---|---|---|
| `@claudex/claudex-cli` | Entry CLI, engine selection, process launch, diagnostics | `main` (bin), `runDoctor` |
| `@claudex/claudex-gateway` | Anthropic-compatible HTTP server over Codex adapter | `startClaudexGateway` |
| `@claudex/codex-adapter` | Codex app-server transport, turn lifecycle, server-request handling | `CodexAdapter`, `CodexInjectionUnavailableError` |
| `@claudex/protocol-codex` | JSON-RPC message typing and parser/encoder | type guards, parser, encoder |
| `@claudex/protocol-anthropic` | Anthropic request schema, prompt conversion, SSE utilities | schemas, token estimator, SSE builder |

---

## End-to-End Invocation Flows

## 1) CLI startup and engine routing

Source: `packages/claudex-cli/src/index.ts`

1. `main()` parses argv.
2. Built-in commands short-circuit:
   - `doctor` -> `runDoctor()`
   - `status` -> `renderStatus()`
   - `config` -> `renderConfig()`
   - `logs` -> `renderLogs()`
3. Default path computes engine via precedence:
   - `--engine`
   - `CLAUDEX_ENGINE`
   - `~/.claudex/config.json` default
   - fallback `codex`
4. `launchClaude(engine, args)` branches:
   - `claude`: direct `spawn(claude, args)`
   - `codex`: starts local gateway and injects:
     - `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`
     - `ANTHROPIC_API_KEY=<gateway key>`

Codex-injection launch exits nonzero on startup probe failure (`2`) or missing binaries (`127`).

## 2) Doctor flow (Codex probe without gateway HTTP serving)

Source: `packages/claudex-cli/src/doctor.ts`

1. Resolve `claude`/`codex` binaries using `which`.
2. Read local versions (`--version`).
3. Fetch latest GitHub release tags for `anthropics/claude-code` and `openai/codex`.
4. Instantiate `CodexAdapter` and run `probeCapabilities()` if codex exists.
5. Report flattened diagnostics; exit code `2` when any diagnostic exists.

## 3) Runtime `/v1/messages` translation flow

Source: `packages/claudex-gateway/src/index.ts` + `packages/codex-adapter/src/adapter.ts`

```mermaid
sequenceDiagram
  participant C as Claude client
  participant G as Claudex Gateway (/v1/messages)
  participant A as CodexAdapter
  participant X as codex app-server

  C->>G: POST /v1/messages (Anthropic body)
  G->>G: Validate schema + select tools + map safe tool names
  G->>A: runTurn(prompt, dynamicTools, callbacks)

  A->>X: initialize (once)
  A->>X: thread/start
  A->>X: turn/start

  X-->>A: item/agentMessage/delta + item/completed + turn/completed
  X-->>A: item/tool/call (optional)
  A->>G: onDynamicToolCall(call)
  G-->>A: DynamicToolResult
  A->>X: item/tool/call response

  A-->>G: RunTurnResult(text, capturedToolCalls, rawItems)
  G->>G: apply stop sequences/max token char cap + dedupe tool calls
  G-->>C: JSON or SSE (text or tool_use blocks)
```

---

## HTTP Endpoint Map (Gateway)

Source: `packages/claudex-gateway/src/index.ts`

| Route | Method | Auth | Input contract | Output contract | Codex interaction |
|---|---|---|---|---|---|
| `/healthz` | `GET` | Required API key | none | `{ ok, model, effort, report }` | none (uses cached probe report) |
| `/v1/models` | `GET` | Required API key | none | static single model `claudex/codex-5.3-high` | none |
| `/v1/messages/count_tokens` | `POST` | Required API key | `AnthropicMessagesRequestSchema` | `{ input_tokens }` | none (local estimator only) |
| `/v1/messages` | `POST` | Required API key | `AnthropicMessagesRequestSchema` | Anthropic `message` JSON or SSE stream | calls `adapter.runTurn` |

Auth resolution logic:

- Accepts `x-api-key` header, else `Authorization: Bearer ...`
- Any mismatch returns `401 authentication_error`
- Enforced at `onRequest` hook for all routes

---

## Function-Level Route Map by Package

## A) CLI route map (`packages/claudex-cli/src/index.ts`)

| Function | Purpose | Calls |
|---|---|---|
| `main` | Command dispatch | `runDoctor`, `renderStatus`, `renderConfig`, `renderLogs`, `launchClaude` |
| `resolveEngine` | Resolve engine precedence | `readConfig` |
| `launchClaude` | Main launcher path | `startClaudexGateway` (codex), `spawn(claude)` |
| `renderInjectionUnavailable` | Human-readable diagnostics | prints `CodexInjectionUnavailableError.diagnostics` |
| `renderStatus` | Runtime status JSON | `readState`, `readConfig`, `which`, `resolveVersion` |
| `renderConfig` | Read/write default engine | `readConfig`, `writeConfig` |
| `renderLogs` | Tail or dump logs | filesystem + `tail -f` |

Codex route ingress from CLI happens only in:

- `launchClaude` codex branch
- `runDoctor`

## B) Gateway route map (`packages/claudex-gateway/src/index.ts`)

| Function | Purpose | Calls |
|---|---|---|
| `startClaudexGateway` | Boot adapter, health-check, mount routes, listen | `new CodexAdapter`, `adapter.ensureHealthyOrThrow`, Fastify handlers |
| `/v1/messages` handler | Main Anthropic->Codex bridge | `selectTools`, `adapter.runTurn`, `applyOutputControls`, SSE builders |
| `selectTools` | Implements Anthropic `tool_choice` | throws on unknown requested tool |
| `toSafeDynamicToolName` | Avoid collisions/invalid names | local sanitizer |
| `dedupeCapturedToolCalls` | Remove repeated calls by `callId` | local |
| `chunkToolInputForSse` | Break large tool input JSON into deltas | local |

## C) Adapter route map (`packages/codex-adapter/src/adapter.ts`)

| Method | Purpose | Outbound Codex RPCs | Consumes inbound |
|---|---|---|---|
| `start` | Spawn app-server, wire parser/listeners | `initialize` via `initialize()` | stdout JSON-RPC, stderr log |
| `runTurn` | Execute one turn (serialized) | `thread/start`, `turn/start`, optional `turn/interrupt` | notifications + server requests |
| `probeCapabilities` | startup probe suite | `model/list` and two `runTurn` probes | auth-file reads + turn outputs |
| `ensureHealthyOrThrow` | strict health gate for gateway boot | wraps probe | throws rich diagnostics |
| `handleServerRequest` | Respond to Codex->client requests | sends JSON-RPC responses | methods like `item/tool/call` |
| `handleTurnNotification` | Map Codex event payloads to text/raw items | none | multiple notification variants |
| `request` | generic JSON-RPC request with timeout | any method string | response matching by id |

## D) Protocol helpers

- `@claudex/protocol-codex`: parser/encoder/type guards for JSON-RPC framing
- `@claudex/protocol-anthropic`: zod schema, prompt flattening, token estimation, SSE formatting

---

## Codex JSON-RPC Method Inventory

## Outbound requests sent by adapter

| JSON-RPC method | Where sent | Required response shape assumption |
|---|---|---|
| `initialize` | `initialize()` during startup | any success result accepted |
| `thread/start` | `startThread()` in every `runTurn` | `{ thread: { id: string } }` |
| `turn/start` | each turn execution | `{ turn: { id: string } }` |
| `turn/interrupt` | when captured tool call cap reached | success or warning logged on failure |
| `model/list` | capability probe | `{ data: Array<{model/id, supportedReasoningEfforts}> }` |

## Inbound server requests handled by adapter

| Method from Codex | Adapter action | Response contract returned |
|---|---|---|
| `account/chatgptAuthTokens/refresh` | read `~/.codex/auth.json` | `{ accessToken, chatgptAccountId, chatgptPlanType: null }` |
| `item/tool/requestUserInput` | non-interactive mode | `{ answers: {} }` |
| `item/commandExecution/requestApproval` | always deny | `{ decision: "decline" }` |
| `item/fileChange/requestApproval` | always deny | `{ decision: "decline" }` |
| `execCommandApproval` | always deny | `{ decision: "denied" }` |
| `applyPatchApproval` | always deny | `{ decision: "denied" }` |
| `item/tool/call` | forward to `onDynamicToolCall` / capture | `DynamicToolResult` |
| any other | unsupported | JSON-RPC error `-32601` |

## Inbound notifications consumed for turn state

| Notification | Payload assumption | Effect |
|---|---|---|
| `item/agentMessage/delta` | `{ threadId, turnId, delta }` | append text delta |
| `item/completed` | `{ threadId, turnId, item }` | append raw item; set final text from `item.text` when `agentMessage` |
| `codex/event/agent_message_delta` | `{ msg.delta }` | append text delta (legacy/fallback path) |
| `codex/event/item_completed` | `{ msg.item.type/content[] }` | set final text from `AgentMessage` content |
| `turn/completed` | `{ turn.status, turn.error? }` | resolve/reject active turn |

---

## Data Contract Audit

## 1) Anthropic request contract at gateway boundary

Source: `packages/protocol-anthropic/src/index.ts`

`AnthropicMessagesRequestSchema` accepts:

- `model: string`
- `max_tokens: positive int` (default `4096`)
- `system?: string | unknown[]`
- `messages: Array<{ role: "user"|"assistant", content: string | contentBlocks[] }>`
- `tools?: AnthropicTool[]`
- `tool_choice?: "auto" | "any" | "none" | { type: "tool", name: string }`
- `disable_parallel_tool_use?: boolean`
- `stop_sequences?: string[]`
- `stream?: boolean`
- `metadata?: Record<string, unknown>`

Notable implementation-specific metadata consumed by gateway:

- `metadata.claudex_max_tool_calls` (number) -> capture cap override

## 2) Dynamic tool descriptor contract between gateway and adapter

Gateway maps each selected Anthropic tool to adapter `dynamicTools[]` entries:

```ts
{ name: safeName, description, inputSchema }
```

Additional gateway-only descriptor metadata (not sent to adapter) tracks:

- `displayName`
- mode: `client_bridge` vs `server_exec`
- optional `serverType`

## 3) Adapter turn contracts (`packages/codex-adapter/src/types.ts`)

### `RunTurnOptions`

- `prompt: string`
- `dynamicTools?: CodexDynamicToolSpec[]`
- `captureToolCalls?: boolean`
- `maxCapturedToolCalls?: number`
- `shouldCaptureToolCall?: (call) => boolean`
- `onDynamicToolCall?: async (call) => DynamicToolResult`
- `onTextDelta?: (delta) => void`

### `DynamicToolCall`

- `threadId`, `turnId`, `callId`, `tool`, `arguments`

### `DynamicToolResult`

- `success: boolean`
- `contentItems: Array<{type:"inputText",text} | {type:"inputImage",imageUrl}>`

### `RunTurnResult`

- `threadId`, `turnId`
- `text` (assembled final output)
- `capturedToolCalls`
- `rawItems`

## 4) Gateway response contracts

Non-stream (`stream` false): returns `AnthropicMessagesResponse`

- When captured tool calls exist: emits `content[]` as `tool_use` blocks, `stop_reason = "tool_use"`, `output_tokens = 0`
- Else emits one `text` block with controlled text and stop reason from output controls

Stream (`stream` true): emits SSE using `buildSseEvent`

- Tool-use path: `message_start`, per-tool `content_block_start` + `input_json_delta` chunks + `content_block_stop`, `message_delta(stop_reason=tool_use)`, `message_stop`
- Text path: `message_start`, text content block start/deltas/stop, `message_delta(stop_reason per controls)`, `message_stop`

## 5) Probe report/state contracts

`CapabilityProbeReport` fields:

- booleans: `auth_ok`, `model_ok`, `dynamic_tools_ok`, `stream_ok`
- support flags: `supports_v2_turn_start`, `supports_dynamic_tools`, `supports_reasoning_high`
- model metadata: `model_id`, `effort`, `checked_at`
- `diagnostics[]` with machine-style codes and suggested fixes

CLI persists this report in `~/.claudex/state.json` under `last_probe`.

---

## Tool Routing Semantics (Detailed)

## Tool selection (`tool_choice`)

Gateway selection logic:

- `none` -> expose no tools to adapter
- `auto`/`any`/undefined -> expose all provided tools
- `{type:"tool", name}` -> expose exactly matching display name or throw

Unknown requested tool name causes `400 invalid_request_error`.

## Tool type classification

A tool is considered:

- `client_bridge` when shaped like Anthropic client tool (`name` + `input_schema`)
- `server_exec` when shaped like server tool (`type` string)

## Safe-name translation

Every exposed tool name is rewritten to:

- `tool_<index>_<sanitized_original>`

Reason: avoid invalid identifiers and collisions in Codex dynamic tool namespace.

## Tool execution paths

1. `client_bridge`

- On Codex `item/tool/call`, gateway **captures** the call (display name + args)
- Returns success placeholder text to Codex so turn can continue
- Later emits Anthropic `tool_use` to caller

2. `server_exec` + `web_search*`

- Gateway executes local `runWebSearch()` (DuckDuckGo HTML scrape)
- Returns `DynamicToolResult` with text payload to Codex
- Not added to returned Anthropic `tool_use` list (handled in-process)

3. `server_exec` non-web-search

- Returns `success:false` with text: unsupported server tool type

## Parallel/capture cap

Capture ceiling is computed as:

1. `metadata.claudex_max_tool_calls` (if finite)
2. `CLAUDEX_MAX_CAPTURED_TOOL_CALLS` env (if finite int)
3. fallback `max(4, tools.length * 4 || 4)`

Then constrained:

- if `disable_parallel_tool_use` -> exactly `1`
- else -> clamp to `[1, 32]`

When adapter reaches captured count cap, it calls Codex `turn/interrupt`.

---

## Codex Semantics Assumption Matrix

These are hard assumptions about Codex behavior/protocol shape.

| Assumption | Where encoded | Break impact if Codex changes |
|---|---|---|
| `codex app-server --listen stdio://` is valid CLI contract | adapter `start()` | adapter cannot boot; all codex paths fail |
| model config flags `-c model=...` and `-c model_reasoning_effort=...` are accepted | adapter `start()` | startup failure or wrong model/effort |
| JSON-RPC messages may be newline-delimited and/or Content-Length framed | protocol parser | parse errors, dropped messages |
| Request/notification names (`thread/start`, `turn/start`, `item/tool/call`, etc.) remain stable | adapter `request/handle*` | turn execution/tooling stops |
| `turn/completed` carries `turn.status` and optional `turn.error` | adapter `runTurn` listener | false success/failure decisions |
| `model/list` returns `data[]` with model identifiers and supported efforts | probe | false-negative health, startup denial |
| ChatGPT auth tokens live in `~/.codex/auth.json` with expected keys | `readChatgptAuthTokens` | startup denied with AUTH diagnostics |
| dynamic tool callback response shape `{success, contentItems[]}` remains valid | adapter `item/tool/call` responses | tool results ignored/rejected |
| gateway can force sandbox semantics by setting `sandboxPolicy.type=dangerFullAccess` and `approvalPolicy=never` in `turn/start` | adapter `runTurn` | approval/deadlock behavior shifts |
| `item/agentMessage/delta` and `item/completed` continue carrying current payload fields | `handleTurnNotification` | output text assembly degrades |
| legacy codex event names may still appear | `handleTurnNotification` fallback branches | potential duplicated/incorrect text if semantics diverge |

---

## Failure Point and Propagation Analysis

## 1) Boot and dependency failures

| Failure | Detection point | Surface returned |
|---|---|---|
| `claude` binary missing | CLI `launchClaude` | stderr + exit `127` |
| `codex` binary missing in codex mode | CLI `launchClaude` | stderr + exit `127` |
| gateway startup throws | CLI `launchClaude` | exit `2`, state `last_error` |
| codex capability gate fails | `adapter.ensureHealthyOrThrow` | `CodexInjectionUnavailableError` diagnostics |

## 2) Auth failures

| Failure | Detection point | Surface returned |
|---|---|---|
| bad/missing gateway API key | gateway `onRequest` | HTTP `401 authentication_error` |
| unreadable/invalid `~/.codex/auth.json` | adapter probe or token refresh method | probe diagnostics (`AUTH_*`) or JSON-RPC error `-32001` |
| `auth_mode != chatgpt` | `readChatgptAuthTokens` | startup probe failure |

## 3) Request contract failures

| Failure | Detection point | Surface returned |
|---|---|---|
| invalid `/v1/messages` body | zod parse fail | HTTP `400 invalid_request_error` |
| invalid `/v1/messages/count_tokens` body | zod parse fail | HTTP `400 invalid_request_error` |
| unknown `tool_choice` requested name | `selectTools` throws | HTTP `400 invalid_request_error` |

## 4) Turn/runtime failures

| Failure | Detection point | Surface returned |
|---|---|---|
| request timeout waiting for RPC | adapter `request` timer | thrown error with protocol snippet |
| timeout waiting for turn completion | adapter `runTurn` timer | thrown error |
| codex process exits mid-request | adapter `process.on('exit')` | rejects all pending + active turn |
| Codex returns RPC error | `handleRpcResponse` | rejected promise with serialized error |
| turn status `failed` | runTurn listener on `turn/completed` | rejects with `Turn failed: ...` |
| parse failure on stdout chunk | parser catch in `start()` | logged parse error; may lose turn progress |

## 5) Tool runtime failures

| Failure | Detection point | Surface returned |
|---|---|---|
| no active turn on `item/tool/call` | adapter handler | `{success:false,"No active turn."}` |
| no configured `onDynamicToolCall` | adapter handler | `{success:false,"Dynamic tool handler not configured..."}` |
| unknown safe tool descriptor in gateway callback | gateway `onDynamicToolCall` | captured fallback text response |
| unsupported server tool type | gateway `onDynamicToolCall` | `{success:false,"Unsupported server tool type..."}` |
| web search query missing | `normalizeWebSearchInput` outcome | `{success:false,"missing query"}` |
| web search upstream non-200/network | `runWebSearch` throw | `{success:false,"web_search execution failed: ..."}` |

## 6) Streaming error behavior

- If stream response already started and later error occurs, gateway sends SSE `error` event then closes stream.
- If stream not started, gateway sends JSON error response (400/503/500).

---

## Invocation Flow Details (Concrete Control Paths)

## A) Codex mode launch sequence

```mermaid
flowchart TD
  A["main()"] --> B{"command verb?"}
  B -->|doctor/status/config/logs| C["run command and return"]
  B -->|default launch| D["resolveEngine()"]
  D --> E{"engine == codex?"}
  E -->|no| F["spawn claude (native)"]
  E -->|yes| G["startClaudexGateway()"]
  G --> H["new CodexAdapter + ensureHealthyOrThrow()"]
  H --> I["Fastify listen on loopback"]
  I --> J["spawn claude with ANTHROPIC_BASE_URL/API_KEY"]
  J --> K["on child exit: gateway.close() + state write"]
```

## B) `/v1/messages` non-stream text path

1. Validate request schema.
2. Build prompt from `system + messages` via `anthropicConversationToPrompt`.
3. Select/map tools.
4. `adapter.runTurn(...)`.
5. If no captured tool calls:
   - apply stop sequence truncation + max token char cap (`max_tokens * 4`)
   - return one text content block

## C) `/v1/messages` tool-use path

1. Same steps through `runTurn`.
2. Captured calls deduped by `callId`.
3. Return tool-use blocks instead of text.
4. `stop_reason = tool_use`, output tokens `0`.
5. In stream mode, tool input JSON is chunked into multiple `input_json_delta` events.

---

## Protocol/Transport Notes

## JSON-RPC framing behavior

- Encoder (`encodeContentLengthMessage`) actually writes newline-delimited JSON, not content-length headers.
- Parser supports both:
  - `Content-Length: ...\r\n\r\n<body>` frames
  - newline-delimited JSON messages

Implication: transport is permissive, but naming (`ContentLengthMessageParser`) hides that newline mode is primary on output.

## Protocol tracing

Adapter stores a rolling protocol trace (last 120 entries; exposes last 12 in snippet) with redaction for secret-like keys. This trace is embedded into timeout/probe diagnostics and is critical for debugging protocol drift.

---

## Areas Where Codex Semantics Are Embedded in Control Logic

1. **Approval semantics hardcoded to deny**
   - Adapter rejects command/file/apply_patch approvals by design.
   - This assumes Codex will continue asking via those exact server request methods.

2. **Turn model is ephemeral-per-request**
   - Every `runTurn` starts a new ephemeral thread.
   - Multi-turn continuity is achieved by prompt flattening, not Codex thread reuse.

3. **Tool model is callback-driven**
   - `item/tool/call` must map to a synchronous callback with `DynamicToolResult` shape.
   - Gateway relies on this to bridge Anthropic tool_use semantics.

4. **Model identity fixed by default**
   - Adapter defaults to `gpt-5.3-codex`, effort `high`.
   - Gateway advertises fixed model id `claudex/codex-5.3-high` independently.

5. **Event compatibility dual-path**
   - Adapter simultaneously handles v2-like item events and legacy `codex/event/*` names.
   - Output assembly behavior assumes either path is semantically equivalent.

---

## Observed Invariants and Operational Consequences

- Gateway startup is **guarded by health probe**: if probe fails, no API server starts.
- API key auth applies to all routes, including health endpoints.
- Tool execution is split:
  - client tools are captured and surfaced as Anthropic `tool_use`
  - server tools only execute for `web_search*`
- Turn execution is serialized in adapter via `turnQueue` (prevents concurrent active turn state corruption).
- `disable_parallel_tool_use` is enforced at response/capture cap policy; it does not create a separate transport-level parallel queue.

---

## Quick Reference Maps

## CLI command map

| Command | Codex adapter involved? | Notes |
|---|---|---|
| `claudex doctor` | Yes | direct adapter probes |
| `claudex status` | No | reads filesystem state/config |
| `claudex config` | No | writes config |
| `claudex logs` | No | reads/tails logs |
| `claudex` (default launch) | Yes in codex engine | starts gateway + adapter |

## Adapter API map

| Public method | Contract |
|---|---|
| `start()` | start codex process + initialize RPC |
| `stop()` | terminate process (SIGTERM, fallback SIGKILL after 2s) |
| `runTurn(options)` | single serialized turn with optional dynamic tool callbacks |
| `probeCapabilities()` | auth/model/stream/dynamic tool checks |
| `ensureHealthyOrThrow()` | strict health gate with diagnostic error |

## Gateway error status map

| Condition | Status | Error type |
|---|---|---|
| auth failure | 401 | `authentication_error` |
| request schema invalid | 400 | `invalid_request_error` |
| bad tool_choice name | 400 | `invalid_request_error` |
| Codex injection unavailable | 503 | `service_unavailable_error` |
| unhandled/internal failure | 500 | `api_error` |

---

## Highest-Risk Drift Points (for maintainers)

1. **Codex RPC method/notification rename risk**
   - Affects `request()` methods and `handleTurnNotification()` matching.
2. **Auth file schema drift risk (`~/.codex/auth.json`)**
   - Breaks both capability probe and token-refresh server request.
3. **Dynamic tool callback response schema drift**
   - Breaks `item/tool/call` continuation and tool-use loop.
4. **Model-list shape drift**
   - Could falsely block startup due to failed health gating.
5. **SSE compatibility expectations at Anthropic boundary**
   - Gateway currently synthesizes SSE events from adapter output; any change in desired granularity may require richer adapter event passthrough.

---

## Conclusion
Codex-side routing is implemented as a deterministic four-layer bridge:

- `claudex-cli` chooses mode and injects gateway env
- `claudex-gateway` exposes Anthropic endpoints and tool policy
- `codex-adapter` performs Codex JSON-RPC turn/tool orchestration
- protocol packages formalize message shape and framing

The most protocol-sensitive surface is `codex-adapter/src/adapter.ts`: it hardcodes Codex method names, auth token expectations, and event payload shapes. The most behavior-sensitive translation surface is `claudex-gateway/src/index.ts`: it owns Anthropic request validation, tool selection semantics, SSE output construction, and HTTP error mapping.
