# Anthropic Protocol Coverage Report

## Context
- **Investigation angle:** Assess the `packages/protocol-anthropic` schema + helpers together with `packages/claudex-gateway` streaming/API surface to determine how faithfully the gateway proxies a Claude Code `messages` request/response cycle when the backend is Codex.
- **Scope:** focus on Claude-style messages/events, tool-use / tool-result semantics, text/content blocks, refusal/error signals, and SSE lifecycle events. Highlight what already matches and what is missing so downstream work can close the fidelity gap.
- **Sources:** local schema + gateway implementation, the limited unit tests under `packages/protocol-anthropic/src` and `packages/claudex-gateway/src`, and the public Claude streaming + tool-use docs referenced below for expected behavior.

## Translator baseline

### Anthropic protocol primitives
- `packages/protocol-anthropic/src/index.ts` defines the canonical Zod schemas for messages (`AnthropicMessageSchema`), `tools`, `tool_choice`, `disable_parallel_tool_use`, `stop_sequences`, `stream`, and `metadata`. The helper `toAnthropicInputText` serializes each block by prefixing it with `User/Assistant` lines, JSON-stringifying non-text tool payloads, and ignoring the optional `is_error` flag on `tool_result` blocks. `anthropicConversationToPrompt` inlines any string or array `system` data, while `estimateAnthropicInputTokens` simply counts characters/4 on a deterministic JSON snapshot of the `system`, `messages`, and `tools`. `buildSseEvent`/`roughTokenCount` also live here and are the basis for the SSE work done downstream. citeturn0search1

### Gateway translation logic
- The `/v1/messages` handler validates incoming payloads with the schema above, converts the conversation to a Codex prompt, and honors `tool_choice`, `disable_parallel_tool_use`, and `stop_sequences` when configuring `CodexAdapter.runTurn`. Tool metadata is sanitized, turned into Codex dynamic tools, and repository/env overrides cap `maxCapturedToolCalls`. Tool calls flagged as `client_bridge` are captured in `capturedToolCalls`; server-side tools such as `web_search` are executed inline and never forwarded back as `tool_use`. The final response returns either a text block or one or more `tool_use` blocks with sanitized IDs and inputs, and sets `stop_reason` to `tool_use` when tools fire. `applyOutputControls` slices text by stop sequences or max tokens before computing the final `stop_reason`/`stop_sequence`. citeturn0search1

- Streaming mode writes SSE events via `buildSseEvent`: it sends `message_start`, zero or more `content_block` events (with `text` deltas or `input_json_delta` for tool inputs), one `message_delta` with a single cumulative stop reason/stop sequence + `usage.output_tokens`, and a final `message_stop`. When errors occur after streaming began, the handler emits a single `error` event and terminates the stream. citeturn0search1

### Tests coverage snapshot
- `packages/protocol-anthropic/src/index.test.ts` only exercises prompt rendering, token-count determinism, and schema acceptance for `tool_choice`, `stop_sequences`, and server tool shape. No tests cover `tool_result` content shapes, `disable_parallel_tool_use`, or streaming helpers. `packages/claudex-gateway/src/index.test.ts` currently only checks `dedupeCapturedToolCalls` and `chunkToolInputForSse`. There are no tests validating SSE event sequences, HTTP error wiring, or the bridge between `CodexAdapter.runTurn` outputs and Anthropic payloads.

## Fidelity evaluation

### Claude-style events/messages
- Expected: Claude’s SSE streams follow `message_start`, `content_block_*`, `message_delta`, then `message_stop`, optionally interleaving `ping`, and maintain cumulative `usage` totals documented in the streaming guide. citeturn0search1
- Actual: The gateway enforces the right event names and order, but it never emits `ping` events, nor does it accumulate token counts across successive deltas (each `message_delta` only reports the final `usage.output_tokens`). The final `message_delta.usage` also omits the cumulative input/cache tokens that Claude clients might expect for diagnostics. Error streams are mapped to a generic `api_error` rather than reusing source-specific codes like `overloaded_error`/`service_unavailable`. The SSE path also sets `message_start.stop_reason` to `null` immediately, whereas the official stream tends to include `null` only until the final delta flips to `null` (minor, but worth noting to avoid client-side heuristics that grep for explicit values). The stream currently terminates without emitting a `ping`, which reduces parity with clients that expect periodic heartbeats between long-running responses.

### Tool use / tool result semantics
- Expected: When Claude declares a `tool_use`, the integration must capture the block, execute the corresponding tool, and send a follow-up user message containing one or more `tool_result` blocks (tool inputs/results must stay adjacent and tool results must appear before any free text). citeturn1search2
- Actual: The gateway honors `tool_use` by returning client tool calls captured from `CodexAdapter`, including sanitized IDs and full `input`. `selectTools` enforces `tool_choice` and `disable_parallel_tool_use` while deduping captured calls. However, the translator does not validate whether incoming `tool_result` blocks follow the required ordering or whether they signal `is_error`; the helper `toAnthropicInputText` simply JSON-stringifies tool results, losing nested structure for block types beyond strings. This means Codex never sees structured, multi-block tool results and cannot differentiate out-of-band errors/guidance. No code path currently translates `tool_result.is_error` into a stop reason or special log entry, nor does the gateway verify that every `tool_use` is eventually paired with a `tool_result`, which makes diagnosing missed tool executions harder.

### Text blocks
- Expected: Claude messages can embed arrays containing `text`, `tool_use`, `tool_result`, `image`, and (per newer beta docs) even `document` blocks, all of which should be treated in order and preserved. @anthropic docs emphasise that `tool_result` blocks must be first in the content array, but after that they may be followed by textual evidence. citeturn1search0
- Actual: `toAnthropicInputText` only recognizes `text`, `tool_use`, and `tool_result`; images/documents are implicitly rejected by the schema. Tool results are rendered as a single JSON string, meaning nested helpers (`{type: "text"}` partially), and there is no support for re-injecting the rich block structure into Codex prompts. Additionally, `anthropicConversationToPrompt` snacks `system` arrays as JSON rather than unfolding them into multiple lines, which limits readability for complex structured systems. While this still creates a deterministic prompt (good for caching), it strips human-readable context that might matter when debugging. `estimateAnthropicInputTokens` likewise flattens everything into JSON for token budgeting, which can misrepresent true conversation weight for complex blocks.

### Refusal / error handling
- Expected: Claude communicates refusals/errors via `stop_reason = "error"` or `tool_result.is_error`, while stream errors surface as `error` events with dedicated error codes (e.g., `overloaded_error`, `service_unavailable`). citeturn0search1
- Actual: The gateway only creates `stop_reason` values from `applyOutputControls` (max token, stop sequence, or `tool_use`). Refusals coming from Codex that manifest as plain text responses ("I’m sorry, I can’t comply") are treated identically to any other text and never set `stop_reason = "error"`. If run-time faults occur, the handler emits `api_error` (or `service_unavailable_error` for injection failures) but does not forward upstream service-specific codes such as `overloaded_error`. During streaming, only a single `error` event is emitted and the stream is closed, but the handler does not emit any delta updates before the error to let clients recover `usage` or partial text.

### Stream lifecycle events
- Expected: Ping events can arrive at any time within a stream, and each content block retains its `index` to match final message content. `message_delta.usage` is cumulative. citeturn0search1
- Actual: The gateway handles the event order correctly but (1) never emits `ping`s, (2) attaches `usage.output_tokens` only once just before `message_stop`, and (3) never replays previously streamed deltas if the same request is retried. Tool-use streams also never emit `message_delta.usage.input_tokens` or `usage.cache_creation_input_tokens`, which are part of the official cumulative usage structure and expected by clients that compute per-token billing or debugging statistics.

## Mismatch Table

| Feature | Current translator behavior | Expected Claude behavior | Impact / notes |
| --- | --- | --- | --- |
| SSE ping + cumulative usage | No `ping` events and `message_delta.usage` only reports a single `output_tokens` snapshot, with no input/cache token totals. | Official streams interleave arbitrary `ping` events and maintain cumulative `usage` (input/output/cache) in every `message_delta`. citeturn0search1 | Clients using the official SDK rely on `usage` deltas for billing/tracing and may treat the lack of `ping` as an unexpected connection drop under high latency. |
| Tool-result fidelity | `tool_result` blocks are JSON-stringified in prompts, never inspected for `is_error`, and incoming sequences are not validated to ensure each `tool_use` is followed immediately by the matching `tool_result`. | Claude docs require tool results to come first after the assistant’s `tool_use` turnaround, allow nested block types, and propagate `is_error`. citeturn1search2 | Loss of structured results prevents Codex from seeing rich outputs or handling client-side errors, so tool calls look like plain JSON strings. |
| Error/refusal semantics | Only generates `api_error` / `service_unavailable_error`; refusal text is treated as ordinary text and no `stop_reason=error`. | Claude expects specific error codes (e.g., `overloaded_error/invalid_request_error`) and uses `stop_reason=error` for refusals to let clients know the assistant stopped due to policy. citeturn0search1 | Clients cannot distinguish refusals from normal replies, and generalized errors lack the granularity to trigger client-side retries/backoffs. |
| Stream lifecycle metadata | `message_delta` includes only a final `usage.output_tokens` and `stop_reason`; tool-use streams never emit input token counts, and no `ping`/`content_block` diagnostics beyond the bare essentials. | Claude streams send cumulative usage for every delta (input/output/cache), allow arbitrary `ping` events, and keep `content_block.index` consistent with the eventual response. citeturn0search1 | Debugging partial responses/tracing tokens is harder, and the stream is slightly incompatible with clients expecting the full lifecycle signature. |
| System/context fidelity | `system` arrays are stringified (JSON blob) and tool-result content arrays collapse to strings. | Claude docs allow structured system/spec arrays plus multi-block tool results (text/image/document). citeturn1search2 | Debugging/embedding more structured policies becomes harder and Codex gets unwieldy prompts for non-trivial system data. |

## Code-level remediation plan

1. **Expand `packages/protocol-anthropic/src/index.ts` helpers**
   - Add a `validateToolResultSequence` helper that enforces: (a) each `tool_result` block follows the matching `tool_use` immediately, (b) tool results come before free text, and (c) `is_error` is surfaced. Use this helper inside `anthropicConversationToPrompt` to annotate tool results for downstream debugging.
   - Introduce a richer `buildUsageSnapshot` that computes cumulative `input_tokens`, `output_tokens`, and cache totals (even if approximated via `roughTokenCount`). This can be reused by the gateway when emitting `message_delta` events.
   - Document these capabilities in the protocol package README (new section in `packages/protocol-anthropic/README.md`).

2. **Rework `packages/claudex-gateway/src/index.ts` streaming + tool logic**
   - Use the new usage snapshot to populate every `message_delta` (not just the last one) with cumulative input/output/cache totals, and emit periodic `ping` events (e.g., once per chunk or a configurable timer) to mirror Claude’s official streams. Ensure the `message_start`/`message_delta` objects retain the expected `stop_reason` lifecycle (still `null` before the final delta). citeturn0search1
   - When emitting tool-use streams, include `message_delta.usage` input/output counts (even if zero) and log/emit the sanitized tool metadata (name, `tool_use_id`, arguments) so telemetry can join events later.
   - Improve error propagation: when `CodexAdapter` throws a known rejection (e.g., `CodexInjectionUnavailableError` or a tool-choice mismatch), map it to the closest Claude error code (`service_unavailable_error`, `invalid_request_error`, `overloaded_error` if saturation is detected) and emit that code in both HTTP and SSE error events. Keep a final `message_delta` with the last known usage before the error if possible.

3. **Strengthen tool-result handling between Gateway and Codex**
   - Extend `CodexAdapter.runTurn` (`packages/codex-adapter/src/adapter.ts`) and `types.ts` so that each `DynamicToolCall` optionally carries an execution result or error indicator (even if stubbed). This lets the gateway log whether a tool execution failed and attach that flag to `tool_use` (e.g., mark `is_error` when a server tool returns failure).
   - When reconstructing `tool_result` chains, ensure `capturedToolCalls` includes the sanitized input and reveals whether the tool-error flag is set so that the subsequent Claude prompt can present failure states without relying on embedded JSON.

4. **Add targeted tests**
   - In `packages/protocol-anthropic/src/index.test.ts`, add cases covering arrays of `tool_result` blocks (including `is_error` flags and nested text/image blocks) and the new usage/validation helpers. Add a test verifying `selectTools` honors `tool_choice=none`/`auto` and rejects unknown tool names.
   - In `packages/claudex-gateway/src/index.test.ts`, simulate streaming responses with/without tool calls and assert that SSE output emits `message_delta` usage each time, contains the ping events, and that errors map to the new codes. Add integration-style tests that stub `CodexAdapter.runTurn` (via dependency injection) to deliver `tool_use` scenarios.

5. **Document the translator expectations**
   - Extend `README.md` (and `docs/research/agent-gateway-tools-routes-audit.md` if helpful) with a table summarizing how Claude requests are translated, which events are emitted, and how tool loops are supposed to work under the gateway. Include notes on `tool_choice`, `disable_parallel_tool_use`, and the expected lifecycle when the stream returns a tool-use response followed by the next user message containing the `tool_result` block.

## Next steps
1. After the above changes, re-run `npm run -w @claudex/protocol-anthropic test` and `npm test` to ensure the new helpers and streams are covered.
2. Once streaming parity is acceptable, build an e2e scenario through `packages/e2e` that sends a `tool_use` request and validates that the next captured Claude request delivers the matching `tool_result` structure.
3. Optionally instrument request/response logging so that the gateway can prove that every `tool_use` gets paired with a `tool_result` (even if the client returns empty results) to give operators better observability.
