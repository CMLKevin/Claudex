# Test Coverage & Blindspots Audit

Date: 2026-02-16  
Owner: Agent G (Test Coverage & Blindspots Auditor)  
Repository: `/Users/kevinlin/codex-into-claudecode`  
Scope: map all current automated tests and identify missing coverage for protocol transforms, gateway/tool flows, streaming, retries, and failure handling.

## 1. Executive Summary

The current test suite is very small and heavily skewed toward happy-path parser helpers and CLI smoke checks.

Current state:
- 4 test files
- 12 total test cases
- 0 dedicated tests for `@claudex/codex-adapter`
- 0 route/integration tests for `startClaudexGateway`
- 0 direct tests for streaming event sequencing
- 0 tests for retry behavior (and retry logic is largely absent)
- very limited negative-path/failure-path assertions

High-risk blindspots:
1. Gateway request handling and tool-loop behavior are almost entirely untested (`/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts`).
2. Adapter protocol and turn lifecycle logic are untested despite being core runtime (`/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`).
3. Streaming behavior is only indirectly touched by chunk helper tests, not by `/v1/messages` SSE flow.
4. Failure handling branches (401/400/500/503, stream error events, invalid protocol payloads, process exits/timeouts) are largely unverified.
5. Retry/resilience behavior is not covered and mostly not implemented, so regressions/failures will be silent until runtime.

## 2. Methodology

Evidence sources:
- Source tests:
  - `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.test.ts`
  - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.test.ts`
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.test.ts`
  - `/Users/kevinlin/codex-into-claudecode/packages/e2e/src/smoke.test.ts`
- Runtime packages analyzed:
  - `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts`
  - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts`
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts`
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts`
  - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts`
- Commands run:
  - `npm test`
  - `node --test --experimental-test-coverage ...` per package for directional coverage signal

## 3. Current Test Inventory

### 3.1 Existing test files and count

| Package | File | Test count | Focus |
| --- | --- | ---: | --- |
| `@claudex/protocol-codex` | `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.test.ts` | 2 | JSON-RPC parser basics |
| `@claudex/protocol-anthropic` | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.test.ts` | 5 | prompt rendering + schema acceptance + token estimator smoke |
| `@claudex/claudex-gateway` | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.test.ts` | 2 | helper functions only |
| `@claudex/e2e` | `/Users/kevinlin/codex-into-claudecode/packages/e2e/src/smoke.test.ts` | 3 | CLI status/config smoke |

### 3.2 Test-by-test map

| ID | Test | File | Primary coverage | Category mapping |
| --- | --- | --- | --- | --- |
| T01 | parses newline-delimited JSON-RPC | `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.test.ts:5` | `ContentLengthMessageParser.push()` newline mode | Protocol transforms |
| T02 | parses content-length framed JSON-RPC fallback | `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.test.ts:16` | header/body framed parse happy path | Protocol transforms |
| T03 | renders anthropic conversation into prompt text | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.test.ts:10` | `anthropicConversationToPrompt` + tool_use text rendering | Protocol transforms |
| T04 | roughTokenCount is deterministic | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.test.ts:27` | `roughTokenCount` basic values | Protocol transforms |
| T05 | schema accepts anthropic tool controls | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.test.ts:33` | valid tool control request parse | Protocol transforms |
| T06 | schema accepts server-side tool shape | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.test.ts:55` | `AnthropicServerToolSchema` acceptance | Protocol transforms / Tooling |
| T07 | system arrays rendered + token estimate includes tools | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.test.ts:72` | `system` array render + token estimator returns number | Protocol transforms |
| T08 | dedupeCapturedToolCalls preserves first occurrences | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.test.ts:6` | dedupe helper correctness | Gateway/tool flows (utility-only) |
| T09 | chunkToolInputForSse reconstructable JSON chunks | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.test.ts:20` | chunk helper emits concatenable JSON | Streaming (utility-only) |
| T10 | claudex status command returns JSON | `/Users/kevinlin/codex-into-claudecode/packages/e2e/src/smoke.test.ts:11` | CLI `status` command basic JSON shape | Failure handling (minimal), CLI |
| T11 | claudex falls back to codex when no override/config | `/Users/kevinlin/codex-into-claudecode/packages/e2e/src/smoke.test.ts:23` | engine fallback precedence baseline | CLI runtime behavior |
| T12 | claudex config default engine reflected by status | `/Users/kevinlin/codex-into-claudecode/packages/e2e/src/smoke.test.ts:40` | config->status persistence happy path | CLI runtime behavior |

## 4. Directional Coverage Signal

Observed from `node --test --experimental-test-coverage` runs (compiled `dist` JS; directional, not source-map-normalized):

| Package run | Key uncovered signal |
| --- | --- |
| `@claudex/protocol-codex` | `dist/index.js` ~68.04% lines, 61.11% branches, 45.45% funcs |
| `@claudex/protocol-anthropic` | `dist/index.js` ~77.70% lines, 78.26% branches, 57.14% funcs |
| `@claudex/claudex-gateway` test run | `dist/index.js` ~6.89% lines (route/tool orchestration mostly untouched); `dist/tools/web-search.js` ~3.51% |
| `@claudex/e2e` test run | cross-workspace aggregate includes gateway/adapter/protocol mostly uncovered; total line coverage ~13.46% |

Interpretation:
- Protocol helper packages have partial direct test coverage.
- Gateway runtime and adapter runtime are critically under-tested relative to complexity/risk.

## 5. Coverage Status by Required Focus Area

| Required area | Current coverage status | Confidence |
| --- | --- | --- |
| Protocol transforms | Partial happy-path coverage only | Medium-Low |
| Gateway/tool flows | Minimal utility-only coverage | Low |
| Streaming | Utility chunking only; no route-level SSE tests | Low |
| Retries | No explicit tests; retry logic largely absent | Very Low |
| Failure handling | Sparse CLI smoke-level only; core runtime failures not covered | Very Low |

## 6. Detailed Blindspots

## 6.1 Protocol transforms blindspots

Covered today:
- newline JSON parser success path
- content-length framed parser success path
- prompt flattening smoke case
- basic schema acceptance for selected tool fields

Missing/high-risk transform branches:
1. JSON-RPC parse failure behavior is untested:
   - `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts:121`
   - `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts:126`
2. Invalid/missing content-length header branches are untested:
   - `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts:86`
   - `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts:90`
3. Incremental chunk parsing, partial frames, and multi-message mixed framing are untested.
4. Type-guard helpers in protocol-codex are untested:
   - `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts:48`
   - `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts:52`
   - `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts:56`
   - `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts:60`
5. Anthropic protocol helpers not tested:
   - `extractLastUserText` at `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:162`
   - `buildSseEvent` at `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:185`
   - `normalizeAnthropicModel` at `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:198`
6. Tool/content block edge transforms not tested:
   - `tool_result` array content rendering path at `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:119`
   - empty/whitespace system behavior at `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:136`

## 6.2 Gateway/tool flow blindspots

Covered today:
- dedupe helper
- tool-input chunk helper

Missing/high-risk runtime branches:
1. No tests for API auth gate (`x-api-key`/Bearer/invalid):
   - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:323`
2. No tests for route contracts:
   - `/healthz` `/v1/models` `/v1/messages/count_tokens` `/v1/messages`
3. No tests for tool selection behavior:
   - `tool_choice=none/auto/any/tool` at `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:236`
   - unknown tool choice 400 branch at `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:748`
4. No tests for tool descriptor routing and safe-name mapping:
   - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:401`
5. No tests for server tool execution paths:
   - web search success/failure/missing query/unsupported type branches at `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:476`
6. No tests for web search input normalization/parser/filter/render:
   - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:94`
   - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:111`
   - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:132`

## 6.3 Streaming blindspots

Covered today:
- helper split/chunk reconstructability only (`chunkToolInputForSse`)

Missing/high-risk stream behavior tests:
1. No verification of SSE headers/content-type for stream mode.
2. No verification of event ordering for text flow:
   - `message_start` -> `content_block_start` -> `content_block_delta*` -> `content_block_stop` -> `message_delta` -> `message_stop`
3. No verification of tool-use streaming flow:
   - tool input JSON delta sequencing at `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:616`
4. No tests for stream error branch when headers already sent:
   - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:738`
5. No tests for chunk boundary edge cases (`splitForSse` 80-char exact boundary, empty chunk filtering).
6. No tests for stop reason propagation in stream mode (`max_tokens`, `stop_sequence`, `tool_use`).

## 6.4 Retries blindspots

Current state:
- No meaningful retry/backoff tests in repository.
- Runtime code has little/no retry logic in gateway and adapter request paths.

Blindspot details:
1. Adapter request timeout path exists but no retry/interrupt verification:
   - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:579`
2. Web search path has single `fetch` attempt and no retry assertions:
   - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:113`
3. No tests defining expected policy for transient 429/5xx/network failures.

Note: This is both a coverage blindspot and a feature gap. Add tests first to codify intended retry policy, then implement.

## 6.5 Failure handling blindspots

Covered today:
- CLI happy-path status/config smoke only

Missing/high-risk failure paths:
1. Protocol parse error surfaces and malformed payload behavior untested.
2. Gateway invalid request handling mostly untested (bad schema, bad API key, unknown tool_choice).
3. Gateway runtime failure mapping untested:
   - Codex injection unavailable -> 503 at `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:744`
   - generic exception -> 500 at `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:752`
4. Adapter process lifecycle failures untested:
   - child process exit while pending request at `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:185`
   - active turn exit rejection at `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:191`
5. Adapter turn timeout cleanup behavior untested:
   - listener/timer cleanup around `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:275`
6. CLI fatal paths (`process.exit`) not tested for exit code contract:
   - `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:370`
   - `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:401`
   - `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:411`

## 7. Prioritized Test Matrix

Priority scale:
- P0: immediate blockers for reliability/protocol safety
- P1: high-value integration and behavior guarantees
- P2: hardening and edge behavior

### 7.1 P0 (must add first)

| Priority | Test ID | Area | Suggested test file | Scenario | Core assertions |
| --- | --- | --- | --- | --- | --- |
| P0 | PT-001 | Protocol transforms | `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.test.ts` | malformed JSON body in parser | throws `Failed to parse JSON-RPC body` and includes raw body snippet |
| P0 | PT-002 | Protocol transforms | `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.test.ts` | invalid content-length (`Content-Length: abc`) | throws invalid content-length error |
| P0 | GT-001 | Gateway/tool flow | new `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/messages.integration.test.ts` | invalid API key on `/v1/messages` | returns 401 + `authentication_error` envelope |
| P0 | GT-002 | Gateway/tool flow | same as above | `tool_choice` references unknown tool | returns 400 + `invalid_request_error` |
| P0 | GT-003 | Gateway/tool flow | same as above | server tool missing query (`web_search`) | tool call returns failed content item with missing-query message |
| P0 | ST-001 | Streaming | same as above | `stream=true` text response path | event order and payload schema exactly match expected sequence |
| P0 | ST-002 | Streaming | same as above | `stream=true` with captured tool calls | emits tool-use block stream sequence and `stop_reason=tool_use` |
| P0 | FH-001 | Failure handling | same as above | adapter throws `CodexInjectionUnavailableError` | response is 503 with mapped diagnostics message |
| P0 | FH-002 | Failure handling | same as above | generic adapter failure after stream headers sent | SSE `error` event emitted then stream closed |
| P0 | FH-003 | Failure handling | new `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.test.ts` | child process exits during active turn | runTurn rejects with active-turn exit error |
| P0 | FH-004 | Failure handling | same as above | request timeout in `runTurn` | rejects with timeout and listener/timer cleanup verified |

### 7.2 P1 (high-value next)

| Priority | Test ID | Area | Suggested test file | Scenario | Core assertions |
| --- | --- | --- | --- | --- | --- |
| P1 | PT-003 | Protocol transforms | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.test.ts` | `extractLastUserText` with mixed user/assistant blocks | returns only last user text blocks joined by `\n` |
| P1 | PT-004 | Protocol transforms | same | `buildSseEvent` string vs object payload | preserves string raw; JSON-stringifies object |
| P1 | PT-005 | Protocol transforms | same | `normalizeAnthropicModel` blank/non-blank model | blank returns default model id, non-blank preserved |
| P1 | PT-006 | Protocol transforms | `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.test.ts` | parser incremental chunks (partial headers + partial body) | no emission until complete frame, then exact one message |
| P1 | GT-004 | Gateway/tool flow | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/messages.integration.test.ts` | `tool_choice=none` with provided tools | adapter receives zero dynamic tools |
| P1 | GT-005 | Gateway/tool flow | same | `disable_parallel_tool_use=true` | max captured tool calls constrained to 1 |
| P1 | GT-006 | Gateway/tool flow | same | descriptor safe-name sanitization | outbound tool names are prefixed and sanitized deterministically |
| P1 | GT-007 | Gateway/tool flow | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.test.ts` | domain allow/block filtering | blocked domains removed; allowlist honored |
| P1 | GT-008 | Gateway/tool flow | same | render no-result and multi-result formatting | deterministic line structure including url/snippet rules |
| P1 | ST-003 | Streaming | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/messages.integration.test.ts` | `stop_sequences` truncation in stream mode | emitted final message_delta contains stop_sequence + reason |
| P1 | ST-004 | Streaming | same | max token truncation in stream mode | final reason is `max_tokens`; output token count uses `roughTokenCount` |
| P1 | FH-005 | Failure handling | `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.test.ts` | RPC failure response for pending request | pending promise rejects with `RPC <method> failed` |
| P1 | FH-006 | Failure handling | same | unhandled server request method | adapter returns `-32601` error response |
| P1 | FH-007 | Failure handling | `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.e2e.test.ts` | doctor command non-ok report | process exits with code 2 |
| P1 | FH-008 | Failure handling | same | missing codex binary path | returns exit code 127 and stderr contains expected message |

### 7.3 P2 (hardening and regression depth)

| Priority | Test ID | Area | Suggested test file | Scenario | Core assertions |
| --- | --- | --- | --- | --- | --- |
| P2 | PT-007 | Protocol transforms | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.test.ts` | tool_result array content serialization | serialized string preserved in prompt output |
| P2 | PT-008 | Protocol transforms | `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.test.ts` | parser skips blank lines in newline mode | blank lines ignored without errors |
| P2 | GT-009 | Gateway/tool flow | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/messages.integration.test.ts` | duplicate captured tool call IDs | output dedupes by first occurrence |
| P2 | GT-010 | Gateway/tool flow | same | unsupported server tool type | returned tool execution failure string includes type |
| P2 | GT-011 | Gateway/tool flow | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.test.ts` | malformed upstream HTML | parser returns empty result set safely |
| P2 | ST-005 | Streaming | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.test.ts` | `splitForSse` exact 80-char boundary | chunk sizes expected and reconstructable |
| P2 | ST-006 | Streaming | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.test.ts` | SSE payloads with newline-containing strings | event payload formatting remains valid |
| P2 | RT-001 | Retries | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.retry.test.ts` | transient fetch failure then success | retries attempted with bounded attempts and eventual success |
| P2 | RT-002 | Retries | same | persistent upstream failure | retries exhausted, classified error returned |
| P2 | RT-003 | Retries | `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.retry.test.ts` | transient request timeout then success | retry policy calls request again and succeeds |
| P2 | FH-009 | Failure handling | `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.test.ts` | protocol parse error on stdout chunk | logger emits parse-error and adapter stays alive |
| P2 | FH-010 | Failure handling | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/messages.integration.test.ts` | invalid body schema for count_tokens | returns 400 with validation message |

## 8. Explicit Suggested Test Cases (Spec Form)

### 8.1 Protocol transforms

1. `PT-001 parser malformed JSON`
   - Arrange: feed newline frame containing invalid JSON text.
   - Act: `parser.push(buffer)`.
   - Assert: throws with prefix `Failed to parse JSON-RPC body:` and includes `Raw body:`.

2. `PT-006 parser incremental content-length`
   - Arrange: split header/body into 3 pushes.
   - Act: push chunks sequentially.
   - Assert: first two pushes return `[]`; final push returns exact parsed object.

3. `PT-003 extractLastUserText mixed conversation`
   - Arrange: request with user string, assistant tool_use, later user array of text + tool_result.
   - Act: call `extractLastUserText`.
   - Assert: returns joined text blocks only from last user message.

### 8.2 Gateway/tool flows

1. `GT-001 auth rejection`
   - Arrange: start gateway with known `apiKey`; send `/v1/messages` with wrong key.
   - Act: POST valid body.
   - Assert: HTTP 401 + error type `authentication_error`.

2. `GT-004 tool_choice none`
   - Arrange: request body includes tools + `tool_choice: "none"`; adapter mock captures `dynamicTools`.
   - Act: call `/v1/messages`.
   - Assert: adapter receives empty dynamic tool list.

3. `GT-007 normalizeWebSearchInput`
   - Arrange: pass input with `q`, mixed casing domains, invalid `max_results`.
   - Act: normalize.
   - Assert: query resolved, domains trimmed/lowercased, max bounded in [1,10].

### 8.3 Streaming

1. `ST-001 text stream sequence`
   - Arrange: adapter returns long text requiring chunking; request `stream=true`.
   - Act: parse SSE stream into event array.
   - Assert: exact sequence and final `message_delta.delta.stop_reason` equals expected value.

2. `ST-002 tool stream sequence`
   - Arrange: adapter emits captured tool calls.
   - Act: request `stream=true`.
   - Assert: for each call, verify start/delta/stop block sequence and final stop_reason `tool_use`.

3. `ST-003 stop sequence propagation`
   - Arrange: adapter text contains stop sequence.
   - Act: stream request with `stop_sequences`.
   - Assert: output text truncated at first match and final SSE delta includes matched sequence.

### 8.4 Retries

1. `RT-001 web search transient retry` (test-first for future implementation)
   - Arrange: mocked `fetch` fails once with retryable error then succeeds.
   - Act: run web search with retry policy enabled.
   - Assert: two attempts recorded; final result is success.

2. `RT-002 web search retry exhaustion`
   - Arrange: mocked `fetch` always returns 503.
   - Act: run web search.
   - Assert: attempts stop at configured max and error includes attempt metadata.

3. `RT-003 adapter request retry on timeout` (test-first for future implementation)
   - Arrange: fake codex server drops first response then returns second.
   - Act: invoke request/turn.
   - Assert: retry count increments and call eventually succeeds without orphaned pending map entries.

### 8.5 Failure handling

1. `FH-003 active turn process exit`
   - Arrange: fake codex process exits mid-turn.
   - Act: call `runTurn`.
   - Assert: rejects with active-turn exit message and clears `activeTurn` state.

2. `FH-004 turn timeout cleanup`
   - Arrange: fake server never emits `turn/completed`.
   - Act: run with low timeout.
   - Assert: timeout reject, listener removed, pending maps/timers cleaned, no leak across repeated calls.

3. `FH-002 stream error after headers`
   - Arrange: force exception after headers have been written.
   - Act: streaming request.
   - Assert: gateway emits SSE `error` event and closes stream gracefully.

## 9. Recommended Test Harness Architecture

1. Add `codex-adapter` unit/integration tests using a deterministic fake stdio JSON-RPC server process.
2. Add gateway integration tests that boot `startClaudexGateway` on ephemeral port with fake codex binary.
3. Add SSE parser helper in test utilities to assert event ordering and payload schema.
4. Add targeted unit tests for `web-search.ts` pure helpers with mocked `fetch`.
5. Add CLI e2e failure-path tests for exit-code contracts and startup errors.

## 10. Suggested Implementation Order

1. P0 tests for adapter lifecycle + gateway `/v1/messages` auth/error + stream sequencing.
2. P1 tests for tool selection/mapping and protocol transform edge cases.
3. P2 hardening tests for retries/timeouts/parser edge resilience.

## 11. Bottom Line

Current tests prove only a narrow happy path. The highest-risk runtime surfaces (adapter turn lifecycle, gateway route orchestration, streaming event correctness, retry behavior, and failure-path contracts) are mostly untested. The matrix above gives a concrete, prioritized backlog to move from smoke-level confidence to production-grade confidence.
