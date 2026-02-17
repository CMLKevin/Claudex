# Agent Codex Adapter Gap Analysis vs Claude Code

## Purpose & scope
This document audits `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter` end-to-end, maps the methods/events it currently observes, and compares every surface to the Claude Code feature set. The goal is to produce a compatibility gap list (tool calling variants, streaming deltas, structured output, retries, cancellation, and state propagation) with precise file references, risk levels, and concrete rewrite recommendations. I also cross-check downstream callers (gateway, CLI, protocol definitions) so the rewrite plan touches every dependent package.

## Architecture overview
The Fastify gateway defined in `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts` routes `/v1/messages` requests into `CodexAdapter` (from `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`), which in turn spawns the `codex` CLI via a `ContentLengthMessageParser`/JSON-RPC loop defined through `@claudex/protocol-codex`.  The CLI (used by both the gateway and the doctor command in `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/doctor.ts`) essentially becomes an RPC server whose notifications the adapter translates into `runTurn` output, tool calls, and health probes.

```mermaid
flowchart LR
  Gateway["Fastify gateway `/v1/messages`\n(/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts)"]
  Adapter["CodexAdapter\n(/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts)"]
  Codex["Codex CLI `codex` binary\n(spawned inside adapter)"]
  CLI["Claudex CLI doctor\n(/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/doctor.ts)"]
  Protocol["@claudex/protocol-codex" ]
  Gateway --> Adapter --> Codex
  CLI --> Adapter
  Adapter -- uses --> Protocol
```

The adapter starts a thread via `request("thread/start", ...)`, runs `turn/start`, and listens for `item/agentMessage/delta`, `item/completed`, `codex/event/agent_message_delta`, and `codex/event/item_completed` notifications. Dynamic tool calls originate from `item/tool/call`, where `onDynamicToolCall` is invoked if the gateway opts in.

## Claude Code compatibility requirements
1. Claude streams `message_start`, `content_block_start`/`delta`/`stop`, `message_delta`, and `message_stop` events so downstream clients can show incremental typing, tool-use metadata, and stop reasons for both text and tool blocks. Each `content_block_delta` can carry `:text_delta`, `:input_json_delta`, or `:thinking_delta`. Handling these events allows app-level UI to animate progress and surface partial tool inputs as they arrive. citeturn0search5
2. Structured outputs guarantee schema-compliant JSON or tool definitions by using `output_config.format` (or the legacy `output_format` with `strict`), dramatically reducing retries and parsing failures for agents that depend on structured payloads. citeturn0search0
3. Tool-use flows must respect Claude’s `tool_use`/`tool_result` telemetry so parallel tools can be emitted in one response and their matching results streamed thereafter. Agents expect `tool_result` metadata alongside tool inputs; failing to emit it breaks tool orchestration layers. citeturn0search5
4. Claude exposes session/state controls (`--resume`, `/resume`, hooks, auto-save, pause/resume) so clients can propagate context across CLI invocations and rapid restarts, preventing repeated warm-up prompts. citeturn0search11
5. Streaming refusals arrive as `stop_reason: "refusal"`, and safety filters may cut streaming mid-turn, so SDKs must reset context, relay the refusal to the user, and allow retries without accumulating stale turns. citeturn1search2
6. Rich error recovery (timeouts, rate limits, partial failures) is an explicit part of Claude Code agent ecosystems so workflows can retry, back off, or fall back to safe defaults; the recovery skill implements this classification/choice flow. citeturn1search5

## Current implementation snapshot
* `CodexAdapter.start()` launches `codex app-server` with `app-server --listen stdio://`, wraps stdout in `ContentLengthMessageParser`, and stores pending RPCs while logging protocol traces (`/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`).
* `runTurn()` holds a queue, starts a new thread for every request, captures text deltas via `item/agentMessage/delta` and `codex/event/agent_message_delta`, and resolves once `turn/completed` arrives. It optionally captures tool calls up to `maxCapturedToolCalls` for gatekeeper consumers (`/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`).
* `handleServerRequest()` replies to `item/tool/call` by invoking `onDynamicToolCall`, returning a `DynamicToolResult` (currently just `inputText`/`inputImage`), and—when capturing—the triggering a `turn/interrupt` once the capture quota is reached (`/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`).
* Gateway `/v1/messages` (same file as above) configures dynamic tools (safe names, descriptions, modes), routes client tool calls to internal executors such as web search, and streams text or tool-use blocks back to Anthropic-compatible SSE consumers.
* Claude CLI doctor relies on `CodexAdapter.probeCapabilities()` in `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/doctor.ts` to assert health, model discovery, streaming, and dynamic tool readiness.

## Gap analysis
### Tool calling variants (Risk Level: High)
Current state: `item/tool/call` is only bridged through `onDynamicToolCall`, which returns simple `DynamicToolResult` records with `inputText` or `inputImage` items and no structured `tool_result` blocks. The adapter also interrupts the turn immediately after the configured capture quota (`maxCapturedToolCalls`). citeturn0search5
Missing: Claude Code expects tool calls to surface both the tool inputs and the matching `tool_result` metadata so downstream clients can correlate tool-use/state updates. Right now the gateway must deduplicate captured calls and fabricate tool results after the fact instead of streaming them in order, making parallel tool sets and subagents impossible. The plan in `/Users/kevinlin/codex-into-claudecode/docs/plans/2026-02-16-claude-code-gap-audit.md` (Task 1) already prescribes replacing this stub with a pluggable tool executor that can emit real `tool_result` responses. citeturn0search5
Recommendation: Implement the `tool-executor` primitive described in the plan, extend `types.ts` so each tool descriptor carries executor metadata, and send structured `tool_result` payloads back to Claude by default rather than placeholder text. Capture should only interrupt when the executor signals completion or when the adapter exhausts retries. This ensures the gateway can trust `tool_use` records without deduplicating or fabricating them. Risk remains high until real tool metadata is streamed, because gateways currently cannot fulfil Claude's parallel tool semantics.

### Streaming fidelity (Risk Level: High)
Current state: The adapter aggregates text deltas and exposes them via `onTextDelta`, but it never emits the richer `message_start`, `content_block_*`, `message_delta`, or `message_stop` low-level events that Claude Code clients expect. Instead, the gateway reconstructs SSE events after the fact, often with a single text block or synthetic `tool_use` block. citeturn0search5
Missing: Clients need every delta type to display typing animations, show partial tool inputs (`:input_json_delta`), and respect stop reasons (e.g., `tool_use`, `max_tokens`). Without that stream fidelity, real-time UI cannot show when Claude begins a tool use or when it stops due to refusal or completion. citeturn1search2
Recommendation: `CodexAdapter` should capture `message_start/content_block_start/delta/stop` notifications, persist the `index` and delta payloads, and surface them through a streaming API (e.g., `onStreamDelta` callbacks). The gateway can then relay the events verbatim to Anthropic-style SSE consumers, preserving partial JSON blocks and stop reasons. Risk stays high because streaming clients currently see only the final text, so interactive experiences degrade severely.

### Structured output enforcement (Risk Level: High)
Current state: Threads are always started with `outputSchema: null` and `collaborationMode: null`, and `runTurn` ignores any schema or format request from upstream consumers (`/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`).
Missing: Claude’s structured outputs (`output_config.format` + `strict`/tool definitions) are the only way to guarantee valid JSON or tool payloads. Without passing through configuration, downstream services keep needing retry plumbing, validation logic, or fallback heuristics. citeturn0search0
Recommendation: Extend `RunTurnOptions` to accept schema definitions, propagate them into `thread/start`/`turn/start`, and parse the validated response payload (e.g., store the JSON in `RunTurnResult` alongside `text`). This allows the gateway to produce tooling that mirrors Claude’s guarantee of schema compliance and eliminates many ad-hoc error handlers. The risk is high because structured outputs are intended to replace brittle heuristics, and the adapter currently blocks that feature entirely.

### Retry/resilience machinery (Risk Level: Medium)
Current state: Timeouts are handled by rejecting `runTurn` after `requestTimeoutMs`, but there is no retry/backoff for `turn/start`, `turn/interrupt`, or dynamic tool execution failures. The adapter also has no hook for `stop_reason: refusal` or safety classifiers to trigger a context reset; gateway callers only surface the final text to users and treat any failure as a hard error. citeturn1search2
Missing: Claude Code relies on error recovery patterns (timeouts, 429s, partial failures) that the `error-recovery` skill catalogs, so adapters should classify failures and surface retry/cancel choices to the gateway. citeturn1search5
Recommendation: Add a retry/backoff policy for RPCs that fail transiently (e.g., network, 429, refusal streams) and expose hooks so the gateway can decide between retry, cancel, or fallback to a longer-running Claude binary. Logging should also annotate retries/failures to feed `doctor` diagnostics. Until this is built, resilience remains medium risk because a single API hiccup aborts the entire `/v1/messages` request rather than offering a graceful retry.

### Cancellation & interrupts (Risk Level: Medium)
Current state: Cancellation is limited to the `turn/interrupt` call that fires after the gateway has captured `maxCapturedToolCalls`. There is no public API for the gateway to cancel a streaming turn when a client closes an SSE stream or when Claude is rate-limited, nor is there any propagation of `stop_reason` to clients beyond the final text. citeturn1search2
Missing: True Claude parity needs the ability to cancel/abort the current turn, surface `stop_reason`, and optionally resume. ATA-level hooks like `SessionStart`/`Stop` (`/Users/kevinlin/codex-into-claudecode/docs/plans/2026-02-16-claude-code-gap-audit.md` Task 2) expect this. citeturn1search3
Recommendation: Expose an explicit `cancelTurn()` method that sends `turn/interrupt` or a new `turn/cancel` RPC, and allow the gateway to call it when the SSE client disconnects or when a safety-aware stop reason arrives. Also propagate the `stop_reason` metadata through `onTextDelta` so clients can close streams cleanly. Risk remains medium until cancellation semantics and metadata flows are consistent.

### State propagation & session continuity (Risk Level: High)
Current state: Every `runTurn` call starts a fresh thread (`thread/start` with `ephemeral: true`) and never reuses previous `threadId` or `turnId`. There is also no way to pass `resumeId` or conversation history into the adapter; multi-turn conversations always re-run a new thread. citeturn0search11
Missing: Claude Code provides `--resume`, `/resume`, and session hooks that allow clients to propagate context, auto-save, and rewind state. Without matching support, Claudex cannot show resumes, multi-turn command history, or session continuity. citeturn1search0
Recommendation: Persist thread/turn IDs (or allow upstream callers to supply them), implement a session registry, and map commands like `/resume`/`--resume` to the corresponding `thread/start` or `thread/resume` flows. This might also require telemetry in `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/state.ts` to record last-successful thread IDs. Risk is high because session continuity is a core expectation of Claude Code workflows and currently impossible with the stateless adapter.

## Downstream usage & dependencies
* `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts` embeds `CodexAdapter` for `/v1/messages`, so any stream, tool, or session change ripples directly into gateway logic, SSE output, and tool-capture heuristics.
* `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/doctor.ts` uses `CodexAdapter.probeCapabilities()` to verify streaming, tool, and authentication status; richer adapter capabilities unlock more precise health diagnostics.
* `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/state.ts` stores capability reports that could be extended to track session IDs or failure counts once the adapter exposes them.
* `@claudex/protocol-codex` (in `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts`) defines the JSON-RPC types the adapter already consumes; any new RPCs (e.g., `turn/cancel`, `thread/resume`) should be added here so the gateway and CLI share the same typings.

## Recommendations & next steps
1. Follow the implementation plan in `/Users/kevinlin/codex-into-claudecode/docs/plans/2026-02-16-claude-code-gap-audit.md`, starting with Task 1 (structured tool executor) and Task 2 (gateway/web-search/parallel agents).
2. Expand `RunTurnOptions`/`handleServerRequest` so the gateway can request structured outputs, streaming metadata, and cancellation signals. Extend `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/types.ts` accordingly and add tests around the expected `tool_result`/`content_block` sequences.
3. Harden retries/resilience by mirroring the `error-recovery` skill’s classification, and persist session identifiers so `/resume` works from the CLI and API. Validate the new flows with `npm run -w @claudex/codex-adapter test` and `npm run -w @claudex/e2e test`.

## Validation suggestions
* Run `npm run -w @claudex/codex-adapter test` after implementing the tool executor to ensure tool calls and interrupts behave as documented.
* Run `npm run -w @claudex/e2e test` when the gateway starts emitting structured `tool_use`/`content_block` SSE events and when session continuity support goes live.
