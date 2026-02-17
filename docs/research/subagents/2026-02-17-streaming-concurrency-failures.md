# Streaming & Concurrency Failure Investigation

## Scope

This report investigates event-stream handling, parallel tool execution semantics, backpressure, cancellation behavior, ordering guarantees, and race conditions in this repository.

Ownership target: `/Users/kevinlin/codex-into-claudecode/docs/research/subagents/2026-02-17-streaming-concurrency-failures.md`.

Primary implementation surfaces audited:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/protocol-codex/src/index.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts`

External protocol expectations cross-checked against:
- Anthropic Messages Streaming docs: [https://docs.anthropic.com/en/api/messages-streaming](https://docs.anthropic.com/en/api/messages-streaming)
- Anthropic Tool Use docs: [https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/overview](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/overview)
- Node.js HTTP backpressure docs (`response.write()` return value and `drain`): [https://nodejs.org/api/http.html](https://nodejs.org/api/http.html)

---

## Executive Summary

The current architecture is stable for low-volume, happy-path compatibility bridging, but it has high-risk correctness and operability gaps under real concurrency, slow/stalled upstreams, malformed protocol events, and cancellation-heavy clients.

Most critical findings:
1. Streaming is synthetic/buffered, not live relayed.
2. Turn execution is globally serialized (head-of-line blocking).
3. Cancellation is weakly propagated (timeouts and client aborts do not consistently interrupt backend work).
4. Tool call cap (`disable_parallel_tool_use`) is vulnerable to race overrun.
5. Notification handling has cross-turn contamination risk (`codex/event/*` path lacks turn/thread correlation checks).
6. Multiple backpressure controls are missing (SSE writes, parser buffer bounds, tool fetch timeout/retry policy).

---

## Architecture Snapshot (Concurrency-Relevant)

### Request path
1. `/v1/messages` parses Anthropic payload in gateway.
2. Gateway builds tool descriptors and delegates the turn via `adapter.runTurn(...)`.
3. Adapter starts Codex app-server JSON-RPC turn and collects notifications into an `activeTurn` object.
4. Gateway receives final turn result and only then emits Anthropic JSON response or synthesized SSE.

### Concurrency primitives in use
- **Single global turn queue** in adapter: `turnQueue` (`adapter.ts:107`, `adapter.ts:323-328`).
- **Single active turn mutable state**: `activeTurn` (`adapter.ts:106`, `adapter.ts:273`).
- **Pending RPC map with timers**: `pending` (`adapter.ts:104`, `adapter.ts:578-594`).
- **SSE output directly via `reply.raw.write(...)`** with no explicit backpressure handling (`index.ts:602-695`).

---

## Detailed Findings

## 1) Event-Stream Handling Failures

### F1. Streaming is post-hoc synthesized, not live relay

Evidence:
- Gateway awaits full `adapter.runTurn(...)` completion before starting stream output (`index.ts:446`, `index.ts:589`).
- Although adapter supports `onTextDelta` callback (`types.ts:55`, `adapter.ts:804`, `adapter.ts:835`), gateway does not pass it in `runTurn` options (`index.ts:446-561`).

Observed runtime trace (mock Codex emits deltas at ~120ms and ~320ms; completion at ~520ms):
```text
first_sse_chunk_ms=554
stream_total_ms=554
sse_chunk_count=1
```

Interpretation:
- First SSE bytes are delayed until end-of-turn.
- Client receives “stream” only after model already finished.
- Event timing fidelity is lost.

### F2. SSE event stream lacks keepalive/ping strategy

Evidence:
- SSE events emitted are fixed message/content/delta/stop/error blocks only (`index.ts:602-695`, `index.ts:739`).
- No heartbeat/ping timer during long turns.

Risk:
- Proxies/load balancers with idle timeouts can drop long-running streams.

### F3. SSE error behavior is bifurcated by header state

Evidence:
- If `stream=true` and headers already sent, emits SSE `error` then closes (`index.ts:738-741`).
- Else returns JSON error body (`index.ts:744-752`).

Risk:
- Streaming clients may unexpectedly receive non-SSE response shape depending on failure timing.

### F4. Fixed chunk slicing for deltas/tool JSON can split semantic units arbitrarily

Evidence:
- `splitForSse()` hard-cuts at 80 chars (`index.ts:92-100`).
- Tool input deltas use same chunking (`index.ts:165-169`, `index.ts:616-624`).

Risk:
- Downstream parsers relying on structured incremental boundaries become fragile.

---

## 2) Parallel Tool Execution Semantics Failures

### F5. Global serialization: no concurrent turns

Evidence:
- Adapter serializes all turns via single `turnQueue` chain (`adapter.ts:323-328`).

Observed runtime trace (mock server does each turn in ~250ms; two submissions in `Promise.all`):
```text
parallel_submit_elapsed_ms=504
turn_ids=turn-2,turn-3
```

Interpretation:
- Two “parallel” submissions complete in ~2x single-turn latency, confirming head-of-line blocking.

### F6. `disable_parallel_tool_use` cap is raceable and can be exceeded

Evidence:
- On each tool call, adapter pushes to `capturedToolCalls` before checking cap (`adapter.ts:755-757`).
- After crossing cap, adapter issues async `turn/interrupt` (`adapter.ts:776-784`) but does not block subsequent tool requests immediately.

Observed runtime trace (`maxCapturedToolCalls=1`, mock emits 2 tool calls rapidly):
```text
captured_tool_calls=2
captured_ids=call-1-turn-1,call-2-turn-1
turn_interrupt_calls=2
```

Interpretation:
- Capture list exceeded configured max.
- Interrupt is best-effort and arrives too late to guarantee cap enforcement.

### F7. `tool_choice: "any"` is effectively treated like `auto`

Evidence:
- `selectTools()` returns all tools for both `auto` and `any` (`index.ts:241-243`).

Risk:
- “Must use a tool” semantics are not enforced.

### F8. Parallel tool semantics are response-side, not execution-side

Evidence:
- README explicitly notes `disable_parallel_tool_use` is enforced response-side (`README.md:97`).
- Execution remains serialized by adapter queue and per-request callback handling.

Risk:
- User-facing semantics imply parallel control, but runtime execution constraints differ materially.

---

## 3) Backpressure & Resource Control Failures

### F9. No SSE write backpressure handling (`write()` return value ignored)

Evidence:
- Gateway repeatedly calls `reply.raw.write(...)` with no `false` handling / no `drain` wait (`index.ts:602-695`, `index.ts:739`).

Protocol expectation:
- Node HTTP docs indicate `response.write()` may return `false`, signaling write buffer saturation; producers should pause until `drain`.

Risk:
- Under slow clients or large outputs, memory growth and bursty latency.

### F10. Parser buffer has no max size guard (unbounded growth)

Evidence:
- `ContentLengthMessageParser` appends chunk to buffer every push (`protocol-codex/index.ts:71-73`).
- No hard cap on `this.buffer` size.

Observed runtime trace (push 1MB chunks without newline/content-length completion):
```text
push_1_messages=0
buffer_bytes_after_push_1=1048576
push_2_messages=0
buffer_bytes_after_push_2=2097152
push_3_messages=0
buffer_bytes_after_push_3=3145728
push_4_messages=0
buffer_bytes_after_push_4=4194304
```

Risk:
- Malformed/partial upstream streams can cause unbounded memory accumulation.

### F11. Web search tool has no timeout and no retries

Evidence:
- `runWebSearch()` uses bare `fetch` with no AbortSignal timeout (`web-search.ts:111-119`).
- No retry wrapper on transient failures.

Observed runtime traces:
1) Hanging fetch:
```text
race_result=no-timeout-after-350ms
fetch_calls=1
```
2) Transient throw:
```text
error=simulated transient network failure
fetch_calls=1
```

Risk:
- Single stalled/failed upstream call blocks turn progress and degrades reliability.

---

## 4) Cancellation Failures

### F12. Turn timeout path leaks notification listeners and does not interrupt backend turn

Evidence:
- Timeout branch rejects and clears `activeTurn` but does not `listeners.delete(listener)` (`adapter.ts:275-280`, compare success/failure completion cleanup at `adapter.ts:302`, `adapter.ts:315`).
- No timeout-driven `turn/interrupt` issued in this path.

Observed runtime trace (two timed-out turns):
```text
turn1=Timed out waiting for turn completion: turn-1
listeners_after_turn1=1
turn2=Timed out waiting for turn completion: turn-2
listeners_after_turn2=2
methods_seen=["initialize","thread/start","turn/start","thread/start","turn/start"]
```

Interpretation:
- Listener set grows linearly with timed-out turns.
- No backend interrupt request emitted after timeout.

### F13. Client abort does not propagate cancellation to Codex turn

Evidence:
- No request abort/close hook in gateway `/v1/messages` handler to cancel `adapter.runTurn`.
- Adapter cancellation API is interrupt-based but not wired to client disconnect.

Observed runtime trace (client aborts request at ~100ms):
```text
client_error=AbortError
turn_start_calls=3
turn_interrupt_calls=0
```
(3 turn starts include 2 startup probes + 1 user turn)

Interpretation:
- User-facing cancellation occurs client-side only; backend turn continues until completion/timeout.

---

## 5) Ordering Guarantees & Race Conditions

### F14. Cross-turn contamination via unscoped `codex/event/*` notifications

Evidence:
- `codex/event/agent_message_delta` appends to active text without thread/turn checks (`adapter.ts:830-836`).
- `codex/event/item_completed` also updates active text without turn correlation checks (`adapter.ts:840-857`).

Observed runtime trace (stale delayed event from turn 1 arrives during turn 2):
```text
turn1_text=first-turn
turn2_text=STALE-second-turn
```

Interpretation:
- Stale backend events can corrupt the next turn’s text.

### F15. Dedupe policy hides corrected/retried calls by same `callId`

Evidence:
- Dedupe keeps first seen call ID only (`index.ts:139-149`).

Observed runtime trace:
```text
deduped_len=2
same_id_args={"q":"first"}
```
(input had later `same-id` with corrected args)

Risk:
- Late corrections/retries with same ID can be dropped silently.

### F16. Parser error recovery depends on future `push()` calls

Evidence:
- Parse error throws immediately (`protocol-codex/index.ts:121-127`), leaving remaining buffered data for later pushes.

Observed runtime trace:
```text
first_push_error=Failed to parse JSON-RPC body: SyntaxError: ...
buffer_after_error_bytes=40
recovered_messages=1
recovered_first_id=ok
```

Interpretation:
- Valid trailing messages can remain stranded until a future chunk arrives.
- In low-traffic/stalled conditions this can convert transient parse issue into request timeout.

---

## Failure Matrix (Severity)

| ID | Area | Severity | Blast Radius | Primary Risk |
| --- | --- | --- | --- | --- |
| F1 | Streaming relay model | Critical | All streaming clients | False streaming semantics, delayed UX |
| F5 | Turn queue serialization | High | Throughput/system-wide latency | HOL blocking under concurrent users |
| F6 | Tool cap race | High | Tool correctness | Violated parallel-disable guarantees |
| F12 | Timeout listener leak | High | Long-running processes | Memory/behavior drift over time |
| F14 | Cross-turn event contamination | High | Response correctness | Wrong text returned to users |
| F9 | SSE backpressure omission | High | High-volume streaming | Memory pressure / unstable latency |
| F10 | Parser buffer unbounded | High | Protocol ingress | OOM risk under malformed streams |
| F11 | Web search no timeout/retry | Medium-High | Tool reliability | Stalls and brittle failures |
| F13 | Client abort not propagated | Medium-High | Resource efficiency | Orphaned backend work |
| F3 | Stream error bifurcation | Medium | Client interoperability | Shape instability |
| F15 | Dedupe first-wins | Medium | Tool accuracy | Lost corrected calls |
| F16 | Parse recovery push-dependent | Medium | Protocol resilience | Timeout under quiet channels |

---

## Robust Design Patterns (Recommended)

## A) Live Event Relay Architecture (replace synthetic streaming)

Pattern:
1. Introduce adapter event channel (typed) with monotonic sequence numbers:
   - `turn_started`
   - `text_delta`
   - `tool_call_started`
   - `tool_call_result`
   - `turn_completed`
   - `turn_failed`
2. Gateway maps events to Anthropic SSE in real time.
3. Preserve event ordering using per-turn sequence (`seq`) and assert monotonicity at emit boundary.

Benefits:
- True first-token latency.
- Deterministic event ordering guarantees.
- Direct observability across adapter/gateway boundary.

## B) Cancellation Tree with AbortController

Pattern:
- Root controller per HTTP request.
- Child controller per turn.
- Child controller per tool invocation.

Wire-up:
- On `request.raw` close/aborted: abort root.
- On root abort: send `turn/interrupt` once (idempotent), cancel in-flight tool fetches.
- On timeout: same interrupt path plus listener cleanup.

Benefits:
- No orphaned backend turns.
- Unified cancellation semantics for timeout, client abort, and shutdown.

## C) Bounded Concurrency Instead of Global Serialization

Pattern:
- Replace single `turnQueue` with bounded semaphore (`N` configurable).
- Keep per-turn state isolated; remove singleton `activeTurn` coupling by using map keyed by `(threadId, turnId)`.

Guardrails:
- Backpressure incoming HTTP by returning 429/503 when queue depth > threshold.
- Expose queue metrics (`active_turns`, `queued_turns`, `queue_wait_ms`).

Benefits:
- Improved throughput while preserving safety.
- Explicit overload behavior.

## D) Backpressure-Safe SSE Writer

Pattern:
- Wrap `reply.raw.write()` in async utility:
  - if `write(chunk) === false`, await once on `drain`.
- Optionally coalesce micro-chunks to reduce syscall pressure.

Benefits:
- Prevents unbounded socket-buffer growth.
- Stabilizes p99 latencies for slow clients.

## E) Protocol Parser Hardening

Pattern:
- Add max frame/header/body limits (e.g., 1MB header+body configurable).
- On malformed line: quarantine/discard bad line, continue scanning remaining buffered lines in same chunk without requiring next push.
- Emit parse error counters with sample payload hash only (avoid raw-body sensitive logging).

Benefits:
- Resilient against malformed fragments.
- Bounded memory behavior under adversarial input.

## F) Tool Runtime State Machine

Pattern:
- Explicit states:
  - `await_model`
  - `await_tool_requests`
  - `interrupt_requested`
  - `await_turn_completion`
  - `completed`
- Enforce cap atomically before capture append.
- `turn/interrupt` should be one-shot with ack timeout + fallback escalation.

Benefits:
- Removes race where capture exceeds cap.
- Deterministic semantics for `disable_parallel_tool_use`.

## G) Ordering Validation and Correlation Discipline

Pattern:
- Every notification handler must validate correlation keys (thread/turn/call).
- For legacy `codex/event/*` payloads lacking keys, either:
  - enrich via upstream shim; or
  - quarantine into non-authoritative channel (do not mutate authoritative text).

Benefits:
- Prevents cross-turn contamination.

## H) Tool Fetch Reliability Envelope

Pattern:
- `runWebSearch` wrapped by retry policy:
  - timeout per attempt via AbortSignal.
  - bounded retries with jittered backoff.
  - classify retryable vs terminal status codes.
- Circuit breaker for repeated upstream failures.

Benefits:
- Eliminates indefinite hangs.
- Better resilience to transient network faults.

---

## Recommended Implementation Sequence

### P0 (Immediate correctness)
1. Fix timeout cleanup leak: always remove listener + clear active state on timeout.
2. Add turn/thread correlation checks to all notification paths (especially `codex/event/*`).
3. Make tool-call cap enforcement atomic before append; guarantee cap cannot exceed configured max.
4. Wire client abort -> adapter cancellation (`turn/interrupt`).

### P1 (Reliability and capacity)
5. Add timeouts/retries for web-search tool.
6. Add parser buffer/frame size limits and malformed-line recovery without next-chunk dependency.
7. Implement SSE backpressure-safe writer (`write` + `drain`).

### P2 (Protocol fidelity)
8. Plumb adapter `onTextDelta` into gateway and stream live deltas.
9. Add keepalive ping strategy for long-running streams.
10. Normalize stream error contract so `stream=true` always returns SSE-framed errors after headers commit strategy is decided.

### P3 (Scalable concurrency)
11. Replace global queue with bounded parallel turn scheduler.
12. Add per-turn state map and robust observability counters.

---

## Test Additions Required

1. **Adapter timeout cleanup test**
- Assert listener count does not grow across repeated timed-out turns.
- Assert timeout path issues or records cancellation strategy.

2. **Cross-turn stale notification test**
- Emit delayed `codex/event/agent_message_delta` from previous turn.
- Assert next turn text remains untainted.

3. **Tool cap race test**
- Emit two rapid tool requests with cap=1.
- Assert at most one captured call and exactly one interrupt request.

4. **SSE live streaming latency test**
- Mock delayed deltas at known times.
- Assert first SSE event arrives before turn completion threshold.

5. **SSE backpressure test**
- Simulate slow writable and verify writer awaits `drain` when `write` returns false.

6. **Parser memory bound test**
- Feed large incomplete frames/lines.
- Assert parser rejects above configured max and does not grow unbounded.

7. **Web-search timeout/retry tests**
- Never-resolving fetch must timeout.
- First-attempt transient failure followed by success should retry and recover.

---

## Reproduction Appendix (Commands + Observed Outputs)

### A1. Timeout listener leak + no interrupt
Observed:
```text
turn1=Timed out waiting for turn completion: turn-1
listeners_after_turn1=1
turn2=Timed out waiting for turn completion: turn-2
listeners_after_turn2=2
methods_seen=["initialize","thread/start","turn/start","thread/start","turn/start"]
```

### A2. Serialized turn throughput
Observed:
```text
parallel_submit_elapsed_ms=504
turn_ids=turn-2,turn-3
```

### A3. Tool cap race overrun
Observed:
```text
captured_tool_calls=2
captured_ids=call-1-turn-1,call-2-turn-1
turn_interrupt_calls=2
```

### A4. Synthetic streaming latency
Observed:
```text
first_sse_chunk_ms=554
stream_total_ms=554
sse_chunk_count=1
```

### A5. Client abort not propagated
Observed:
```text
client_error=AbortError
turn_start_calls=3
turn_interrupt_calls=0
```

### A6. Parser unbounded growth
Observed:
```text
push_1_messages=0
buffer_bytes_after_push_1=1048576
push_2_messages=0
buffer_bytes_after_push_2=2097152
push_3_messages=0
buffer_bytes_after_push_3=3145728
push_4_messages=0
buffer_bytes_after_push_4=4194304
```

### A7. Parser parse-error recovery requires future push
Observed:
```text
first_push_error=Failed to parse JSON-RPC body: SyntaxError: ...
buffer_after_error_bytes=40
recovered_messages=1
recovered_first_id=ok
```

### A8. Cross-turn stale event contamination
Observed:
```text
turn1_text=first-turn
turn2_text=STALE-second-turn
```

### A9. No web-search timeout
Observed:
```text
race_result=no-timeout-after-350ms
fetch_calls=1
```

### A10. No web-search retry
Observed:
```text
error=simulated transient network failure
fetch_calls=1
```

---

## Closing Assessment

This codebase has solid baseline compatibility wiring, but its current streaming/concurrency implementation is optimized for simplicity over strict temporal correctness, cancellation fidelity, and throughput under load. The highest-value hardening path is:
1. fix correctness races and cleanup leaks,
2. add cancellation + backpressure control,
3. move from synthetic to live event relay,
4. replace global serialization with bounded parallel turn scheduling.

Those changes, coupled with focused integration tests, will materially reduce production risk and align behavior with expected streaming/tool semantics.
