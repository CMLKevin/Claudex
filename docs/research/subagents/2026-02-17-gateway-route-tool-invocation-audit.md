# Claudex Gateway Route + Tool Invocation Audit (2026-02-17)

## Audit metadata
- Repository: `/Users/kevinlin/codex-into-claudecode`
- Audited commit: `1527fd1` (dirty worktree observed; audit limited to current local state)
- Target surface: `packages/claudex-gateway` and directly-coupled runtime path in `packages/codex-adapter`
- Ownership constraint honored: only this file was created/edited
- Audit date: 2026-02-17

## Scope
This audit covers:
1. Route coverage and Anthropic-compatibility surface.
2. Tool invocation lifecycle from `/v1/messages` request to response shaping.
3. Error handling path consistency and failure semantics.
4. Retry/timeout behavior (gateway + adapter + web search integration).
5. Search integration quality and protocol alignment.
6. Concurrency handling and head-of-line behavior.
7. Reproducible failures plus architecture-level fixes.

## Methodology
1. Static code audit with line-level tracing.
2. Runtime repros using deterministic mock Codex app-server processes.
3. Focused runtime probes for timeout, retry, and concurrency characteristics.
4. Protocol expectation comparison with current Anthropic docs:
   - [Anthropic web search tool docs](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool)
   - [Anthropic messages API docs](https://docs.anthropic.com/en/api/messages)

---

## Route coverage audit

### Implemented routes
Defined in `packages/claudex-gateway/src/index.ts:338`, `packages/claudex-gateway/src/index.ts:347`, `packages/claudex-gateway/src/index.ts:360`, `packages/claudex-gateway/src/index.ts:372`.

| Route | Method | Status | Notes |
| --- | --- | --- | --- |
| `/healthz` | `GET` | Implemented | Returns startup probe report payload. |
| `/v1/models` | `GET` | Implemented | Returns a single static model entry (`claudex/codex-5.3-high`). |
| `/v1/messages/count_tokens` | `POST` | Implemented | Validates with `AnthropicMessagesRequestSchema`; returns estimator output. |
| `/v1/messages` | `POST` | Implemented | Core tool + turn orchestration path. |

### Missing route coverage (for broader Anthropic API parity)
- No `/v1/messages` ancillary features beyond core post.
- No tool metadata discovery route (gateway-only addition would help clients discover supported server tool types without speculative invocation).
- No request-id surfaced to client in response headers/body for correlation (currently only internal logger header mutation via `x-claudex-request-id`).

### Authentication behavior
- All routes pass through a global `onRequest` API-key gate (`packages/claudex-gateway/src/index.ts:323-336`).
- Supports `x-api-key` and `Authorization: Bearer ...` (`packages/claudex-gateway/src/index.ts:64-79`).

---

## Tool invocation lifecycle audit

### Lifecycle map
```mermaid
sequenceDiagram
  participant C as Client (Claude)
  participant G as Claudex Gateway
  participant A as CodexAdapter
  participant X as Codex app-server
  participant S as web_search executor

  C->>G: POST /v1/messages (messages/tools/tool_choice/stream)
  G->>G: Zod parse + tool descriptor normalization
  G->>A: runTurn(prompt, dynamicTools, handlers)
  A->>X: thread/start + turn/start
  X->>A: item/tool/call
  alt client_bridge tool
    A->>G: onDynamicToolCall(call)
    G->>G: capture tool call only
    G-->>A: success placeholder
  else server_exec(web_search*)
    A->>G: onDynamicToolCall(call)
    G->>S: runWebSearch(normalized input)
    S-->>G: results or error
    G-->>A: success/error contentItems
  else unsupported server_exec type
    G-->>A: failure "Unsupported server tool type"
  end
  X->>A: turn/completed + message deltas
  A-->>G: text + capturedToolCalls
  G-->>C: text response OR tool_use blocks (SSE/JSON)
```

### Lifecycle findings
1. Tool mode classification is permissive and can misclassify dual-shape tools.
   - `AnthropicClientToolSchema` is `passthrough()` and accepts extra keys including `type` (`packages/protocol-anthropic/src/index.ts:33-44`).
   - `isServerTool()` checks only `typeof tool.type === "string"` (`packages/claudex-gateway/src/index.ts:175-177`).
   - `descriptorMode()` prioritizes server classification if `type` exists (`packages/claudex-gateway/src/index.ts:229-233`).
   - Impact: client tools carrying a `type` field can be routed into server_exec path unexpectedly.

2. Client tools are captured, not executed.
   - In client_bridge mode, gateway stores call and returns placeholder success text (`packages/claudex-gateway/src/index.ts:546-559`).
   - This is intentional bridging behavior, but it is not full tool execution parity.

3. Server tools are hardcoded to web search prefix.
   - Only `descriptor.serverType?.startsWith("web_search")` is implemented (`packages/claudex-gateway/src/index.ts:476-527`).
   - Everything else returns deterministic unsupported-tool failure (`packages/claudex-gateway/src/index.ts:529-543`).

4. Tool result surface shape differs from Anthropic server-tool semantics.
   - Gateway emits text derived from Codex final output or client-side `tool_use`; it does not emit dedicated server-tool content blocks for web search invocation/result.

---

## Error handling audit

### Positive behaviors
- Unified error envelope via `anthroError()` (`packages/claudex-gateway/src/index.ts:53-61`).
- Validation failures return HTTP 400 for `/v1/messages` and `/v1/messages/count_tokens` (`packages/claudex-gateway/src/index.ts:361-376`).
- Streaming mode appends SSE `error` event if headers already sent (`packages/claudex-gateway/src/index.ts:738-741`).
- Specific handling for adapter health failures -> HTTP 503 (`packages/claudex-gateway/src/index.ts:744-746`).

### Weaknesses
1. Tool execution errors are flattened into plain text.
   - Example: `web_search execution failed: ...` (`packages/claudex-gateway/src/index.ts:522`).
   - No structured `code`, `retryable`, `upstream`, or timeout taxonomy.

2. Mixed semantics between transport and tool failures.
   - Transport and orchestration errors are HTTP status-based.
   - Tool failures are embedded in content blocks; client must parse strings.

3. Timeout cleanup bug in adapter leads to listener leak.
   - Timeout handler rejects but does not remove notification listener (`packages/codex-adapter/src/adapter.ts:275-280`, listener added at `packages/codex-adapter/src/adapter.ts:319`).

---

## Retry and timeout audit

### Adapter-level timeout
- Single configurable timeout (`requestTimeoutMs`, default 90s) applies to both RPC request waits and turn completion (`packages/codex-adapter/src/adapter.ts:116`, `packages/codex-adapter/src/adapter.ts:275-280`, `packages/codex-adapter/src/adapter.ts:579-586`).

### Adapter-level retry
- No retry/backoff mechanism around RPC methods or turn lifecycle.
- No timeout-triggered `turn/interrupt` during stalled turns.

### Web search timeout/retry
- `runWebSearch` uses raw `fetch()` with no abort/timeout (`packages/claudex-gateway/src/tools/web-search.ts:111-119`).
- No retry policy for transient failures.
- Any upstream failure immediately throws (`packages/claudex-gateway/src/tools/web-search.ts:121-123`).

### Result
- A single stalled upstream fetch can pin tool execution indefinitely.
- Transient search failures are not retried, reducing reliability under normal network jitter.

---

## Search integration audit

### Current implementation
- DuckDuckGo HTML endpoint scraping (`https://duckduckgo.com/html`).
- Regex-based parser (`packages/claudex-gateway/src/tools/web-search.ts:21-50`).
- Hostname-only allow/block filtering (`packages/claudex-gateway/src/tools/web-search.ts:61-76`).

### Protocol alignment issues (against Anthropic web-search docs)
1. `allowed_domains` and `blocked_domains` are accepted simultaneously in gateway normalization (`packages/claudex-gateway/src/tools/web-search.ts:98-107`), but Anthropic documents these as mutually exclusive.
2. Domain filtering only considers hostname; docs support richer domain/path filtering patterns.
3. No support for `max_uses`, user-location controls, or server-tool beta/version envelope semantics in gateway’s own schema projection (`packages/claudex-gateway/src/index.ts:202-216`).
4. HTML scraping parser is brittle to upstream markup changes and has no fallback provider.

---

## Concurrency handling audit

### What exists
- Explicit turn serialization via queue (`packages/codex-adapter/src/adapter.ts:107`, `packages/codex-adapter/src/adapter.ts:323-328`).
- Single `activeTurn` guard (`packages/codex-adapter/src/adapter.ts:106`, `packages/codex-adapter/src/adapter.ts:226-228`).
- `disable_parallel_tool_use` maps to captured tool-call cap (`packages/claudex-gateway/src/index.ts:425-427`).

### Behavior implications
1. Head-of-line blocking: concurrent HTTP requests are executed one turn at a time.
2. Throughput scales poorly for multi-request workloads even when independent.
3. Soft cap on captured tools:
   - Adapter sends `turn/interrupt` after cap reached (`packages/codex-adapter/src/adapter.ts:776-784`), but additional calls can arrive before interrupt is processed.

---

## Reproducible failures

The following repros were executed during this audit.

### Repro A: turn timeout leaks notification listeners and never interrupts timed-out turn
Setup:
- Mock codex server that answers `initialize`, `thread/start`, `turn/start` but never emits `turn/completed`.
- Run two timed-out turns against one adapter instance.

Run:
```bash
cat > /tmp/mock-codex-timeout.mjs <<'EOF'
#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const methods = [];
let buffer = '';
let turnCounter = 0;
const logPath = '/tmp/claudex-mock-methods.json';
const flushLog = () => writeFileSync(logPath, JSON.stringify(methods, null, 2));
const send = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
const handleRequest = (msg) => {
  if (!msg || typeof msg !== 'object' || !('method' in msg) || !('id' in msg)) return;
  const method = String(msg.method);
  methods.push(method);
  flushLog();
  if (method === 'initialize') return send(msg.id, { ok: true });
  if (method === 'thread/start') return send(msg.id, { thread: { id: 'thread-1' } });
  if (method === 'turn/start') return send(msg.id, { turn: { id: `turn-${++turnCounter}` } });
  if (method === 'turn/interrupt') return send(msg.id, { interrupted: true });
  send(msg.id, {});
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (true) {
    const idx = buffer.indexOf('\n');
    if (idx < 0) break;
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try { handleRequest(JSON.parse(line)); } catch {}
  }
});
process.on('SIGTERM', () => { flushLog(); process.exit(0); });
process.on('exit', flushLog);
EOF
chmod +x /tmp/mock-codex-timeout.mjs

node --input-type=module <<'EOF'
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { CodexAdapter } from '/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/dist/index.js';
const adapter = new CodexAdapter({
  codexBin: '/tmp/mock-codex-timeout.mjs',
  cwd: '/Users/kevinlin/codex-into-claudecode',
  requestTimeoutMs: 500,
  logger: { debug() {}, info() {}, warn() {}, error() {} },
});
for (let i = 1; i <= 2; i += 1) {
  try { await adapter.runTurn({ prompt: `timeout repro ${i}` }); }
  catch (error) { console.log(`turn${i}=${error.message}`); }
  console.log(`listeners_after_turn${i}=${adapter.listeners.size}`);
}
await sleep(120);
await adapter.stop();
const methods = await readFile('/tmp/claudex-mock-methods.json', 'utf8');
console.log('methods_seen=' + methods.replace(/\n/g, ' '));
EOF
```

Observed command output:
```text
turn1=Timed out waiting for turn completion: turn-1
listeners_after_turn1=1
turn2=Timed out waiting for turn completion: turn-2
listeners_after_turn2=2
methods_seen=[   "initialize",   "thread/start",   "turn/start",   "thread/start",   "turn/start" ]
```

Why this matters:
- Listener set grows linearly with timed-out turns.
- No `turn/interrupt` was issued after timeout (`methods_seen` lacks it), so server-side work may continue orphaned.

### Repro B: web search has no internal timeout
Probe:
- Monkey-patch `fetch` to never resolve.
- Race `runWebSearch()` vs 300ms timer.

Run:
```bash
node --input-type=module <<'EOF'
import { runWebSearch } from '/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/dist/tools/web-search.js';
const originalFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = async () => { calls += 1; return new Promise(() => {}); };
const result = await Promise.race([
  runWebSearch({ query: 'timeout-check', allowedDomains: [], blockedDomains: [], maxResults: 3 }).then(() => 'resolved'),
  new Promise((resolve) => setTimeout(() => resolve('no-timeout-after-300ms'), 300)),
]);
console.log(`race_result=${result}`);
console.log(`fetch_calls=${calls}`);
globalThis.fetch = originalFetch;
EOF
```

Observed output:
```text
race_result=no-timeout-after-300ms
fetch_calls=1
```

Why this matters:
- Tool path can stall indefinitely waiting on unresolved fetch.

### Repro C: web search has no retry on transient errors
Probe:
- Monkey-patch `fetch` to throw once.
- Execute `runWebSearch()`.

Run:
```bash
node --input-type=module <<'EOF'
import { runWebSearch } from '/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/dist/tools/web-search.js';
const originalFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = async () => { calls += 1; throw new Error('simulated transient network failure'); };
try {
  await runWebSearch({ query: 'retry-check', allowedDomains: [], blockedDomains: [], maxResults: 3 });
} catch (error) {
  console.log(`error=${error.message}`);
}
console.log(`fetch_calls=${calls}`);
globalThis.fetch = originalFetch;
EOF
```

Observed output:
```text
error=simulated transient network failure
fetch_calls=1
```

Why this matters:
- One transient network blip causes immediate tool failure.

### Repro D: concurrent submissions are serialized (head-of-line blocking)
Probe:
- Mock codex server completes each turn in ~250ms.
- Submit two `runTurn()` calls concurrently (`Promise.all`) after warmup.

Run:
```bash
cat > /tmp/mock-codex-complete.mjs <<'EOF'
#!/usr/bin/env node
let buffer = '';
let threadCounter = 0;
let turnCounter = 0;
const sendMessage = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const sendResult = (id, result) => sendMessage({ jsonrpc: '2.0', id, result });
const handleRequest = (msg) => {
  if (!msg || typeof msg !== 'object' || !('id' in msg) || !('method' in msg)) return;
  const method = String(msg.method);
  if (method === 'initialize') return sendResult(msg.id, { ok: true });
  if (method === 'thread/start') return sendResult(msg.id, { thread: { id: `thread-${++threadCounter}` } });
  if (method === 'turn/start') {
    const turnId = `turn-${++turnCounter}`;
    const threadId = msg.params?.threadId ?? 'thread-unknown';
    sendResult(msg.id, { turn: { id: turnId } });
    return setTimeout(() => {
      sendMessage({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, delta: `text-for-${turnId}` } });
      sendMessage({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turnId, turn: { status: 'completed' } } });
    }, 250);
  }
  sendResult(msg.id, {});
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (true) {
    const idx = buffer.indexOf('\n');
    if (idx < 0) break;
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try { handleRequest(JSON.parse(line)); } catch {}
  }
});
EOF
chmod +x /tmp/mock-codex-complete.mjs

node --input-type=module <<'EOF'
import { performance } from 'node:perf_hooks';
import { CodexAdapter } from '/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/dist/index.js';
const adapter = new CodexAdapter({
  codexBin: '/tmp/mock-codex-complete.mjs',
  cwd: '/Users/kevinlin/codex-into-claudecode',
  requestTimeoutMs: 5000,
  logger: { debug() {}, info() {}, warn() {}, error() {} },
});
await adapter.runTurn({ prompt: 'warmup' });
const start = performance.now();
await Promise.all([adapter.runTurn({ prompt: 'p1' }), adapter.runTurn({ prompt: 'p2' })]);
console.log(`parallel_submit_elapsed_ms=${Math.round(performance.now() - start)}`);
await adapter.stop();
EOF
```

Observed output:
```text
parallel_submit_elapsed_ms=515
```

Why this matters:
- Effective throughput is serialized, not parallel, even for independent requests.

### Repro E: search normalization accepts mutually-exclusive filters simultaneously
Probe:
- Call `normalizeWebSearchInput` with both `allowed_domains` and `blocked_domains`.

Run:
```bash
node --input-type=module <<'EOF'
import { normalizeWebSearchInput } from '/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/dist/tools/web-search.js';
const normalized = normalizeWebSearchInput({
  query: 'anthropic',
  allowed_domains: ['example.com'],
  blocked_domains: ['example.org'],
  max_results: 2,
});
console.log(JSON.stringify(normalized));
EOF
```

Observed output:
```json
{"query":"anthropic","allowedDomains":["example.com"],"blockedDomains":["example.org"],"maxResults":2}
```

Why this matters:
- Upstream protocol expectation mismatch is accepted without validation warning/failure.

---

## Architecture improvement plan

## 1) Tool runtime architecture (highest priority)
Introduce a typed tool runtime layer instead of branching inline in `/v1/messages` handler.

Design:
1. `ToolRegistry` maps canonical tool type/name -> executor.
2. `ToolExecutor` contract returns structured envelope:
   - `status`: `ok | transient_error | permanent_error | timeout`
   - `contentItems`
   - `telemetry`: duration, attempts, upstream
3. `ToolPolicy` validates schema-level constraints per tool (including mutual exclusivity rules for web search filters).

Benefits:
- Eliminates hardcoded single-tool branch.
- Creates uniform error contract across tools.
- Enables incremental addition of server tools without growing handler complexity.

## 2) Timeout + retry hardening
Implement reliability primitives centrally:
1. Wrap external calls with `AbortController` timeout.
2. Add bounded retry with exponential backoff + jitter for retryable classes (`429`, `5xx`, network reset).
3. Add circuit-breaker state (short-open on repeated upstream failures) to protect local latency.

Gateway policy suggestion:
- `search_timeout_ms`: default 8_000
- `search_max_retries`: default 2
- retryable: network errors, `408`, `429`, `>=500`
- non-retryable: `4xx` except `408/429`

## 3) Adapter turn-state correctness
Fix timeout semantics in `CodexAdapter.runTurn`:
1. On timeout:
   - remove listener
   - set turn `finished=true`
   - issue `turn/interrupt` best-effort
   - reject with typed timeout error
2. Add `finally` cleanup path that always clears listener and timer exactly once.
3. Track per-turn lifecycle in explicit state machine (`started`, `completed`, `failed`, `timed_out`, `interrupted`).

## 4) Concurrency model upgrade
Current queue is safe but throughput-limited. Move to bounded parallelism:
1. Keep global max in-flight (e.g., 2-4), configurable.
2. Maintain per-turn state keyed by `turnId` instead of singleton `activeTurn`.
3. Route notifications by `(threadId, turnId)` to correct inflight state.

This preserves correctness while reducing head-of-line delays.

## 5) Search integration robustness
1. Move away from fragile HTML scraping to a stable API-backed provider abstraction.
2. Keep provider interface:
   - `search(query, constraints, timeout, signal) -> normalized results`
3. Support domain/path constraint semantics that match Anthropic docs.
4. Emit structured provenance metadata (provider, fetch latency, truncation status).

## 6) Response semantics and compatibility
1. Add structured tool error blocks to avoid string parsing by clients.
2. Preserve explicit mapping for tool stop reasons and partials.
3. Optionally expose a gateway diagnostics route (local-only) for tool capability introspection.

---

## Suggested test expansion (currently missing)

Current gateway tests only cover two utility helpers (`packages/claudex-gateway/src/index.test.ts`).

Add:
1. Route contract tests:
   - auth failures
   - model list shape
   - count_tokens validation
2. Tool lifecycle tests:
   - client tool capture flow
   - server tool execution flow
   - unsupported server tool flow
3. Timeout/retry tests:
   - web search timeout abort
   - retry branches
4. Adapter resilience tests:
   - timeout cleanup (listener count stable)
   - timed-out turn interrupts
   - bounded parallel turn processing

---

## Priority-ranked findings

### P0
1. Timeout listener leak + no timeout interrupt in adapter turn lifecycle.
2. No timeout/retry in web search integration (potential indefinite stall).

### P1
1. Hardcoded single server-tool implementation (`web_search*` only).
2. Tool shape ambiguity: client tools with `type` can be misrouted as server tools.
3. Head-of-line blocking from strict single-turn queue.

### P2
1. Search filter semantics mismatch with Anthropic web-search expectations.
2. String-only tool error payloads (weak machine-readability/retry logic).

---

## Final assessment
The gateway is a strong minimal compatibility bridge, but it is not yet production-grade for high-reliability tool orchestration. The biggest correctness and operability gaps are timeout cleanup semantics, missing retry/timeout control for external search calls, and serialized turn concurrency. Addressing the P0/P1 items above will materially improve reliability, debuggability, and protocol fidelity.
