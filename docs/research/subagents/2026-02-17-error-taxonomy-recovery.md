# Error Taxonomy & Recovery Analysis (Agent I)

Date: 2026-02-17  
Scope owner: `docs/research/subagents/2026-02-17-error-taxonomy-recovery.md`  
Codebase analyzed: `packages/claudex-cli`, `packages/claudex-gateway`, `packages/codex-adapter`, `packages/protocol-codex`, `packages/protocol-anthropic`

## Executive Summary

The codebase already has one strong foundation: startup capability probing in `codex-adapter` with structured diagnostic codes (`AUTH_READ_FAILED`, `MODEL_LIST_FAILED`, etc.) and an explicit top-level exception (`CodexInjectionUnavailableError`).

The main weaknesses are:

1. **Error type inconsistency**: most runtime failures are thrown as generic `Error` strings, while only startup probe failures use structured codes.
2. **Boundary flattening**: package boundaries often collapse rich context into `String(error)` before returning to users.
3. **Retry/recovery gaps**: nearly all external I/O paths (GitHub API, DuckDuckGo, Codex RPC timeout/failure) are one-shot with no retry/backoff/jitter.
4. **Silent fault paths**: several parse/file/network failures are intentionally swallowed (`catch { return null; }`) without telemetry surfaced to callers.
5. **Diagnostics asymmetry**: startup failures have good diagnostics; in-turn runtime failures are mostly generic HTTP 500s or stringified text responses.

A comprehensive taxonomy should normalize all errors into a single envelope with stable codes, severity, retryability, user-actionability, and boundary-safe diagnostics.

---

## Methodology

Analysis approach:

1. Enumerated all `throw`, `catch`, logger error/warn sites, status code emission, and diagnostic code literals across `packages/*/src`.
2. Traced call chains across package boundaries:
   - CLI -> Gateway -> Adapter -> Protocol parser -> Codex app-server
   - Gateway server tool execution -> external web search upstream
   - CLI doctor -> external GitHub API + adapter probe
3. Classified each failure path by:
   - Origin (validation, protocol, external dependency, I/O, lifecycle)
   - Propagation boundary (where context is transformed or dropped)
   - Recovery posture (retry, fallback, degrade, fail-fast)
   - User diagnostic quality (actionable vs opaque)

---

## System Boundaries (Propagation Map)

### B1: CLI Entry Boundary (`claudex-cli`)

- Parses args/env/config and chooses engine in `packages/claudex-cli/src/index.ts`.
- Converts many failures to process exit codes (`127`, `2`, `1`) and stderr text.
- For Codex startup failures, can persist `last_error` in state and print diagnostics (`renderInjectionUnavailable`).

### B2: Gateway HTTP Boundary (`claudex-gateway`)

- Validates incoming Anthropic-compatible requests via Zod (`safeParse`) and maps to 400.
- Converts internal failures to HTTP errors (400/401/500/503) or SSE `error` events.
- Significant context truncation risk: many internal exceptions are reduced to plain message strings.

### B3: Adapter RPC Boundary (`codex-adapter`)

- Converts Codex stdio JSON-RPC into adapter request/response promises.
- Enforces per-request timeout and active-turn timeout (`requestTimeoutMs`).
- Handles process lifecycle and rejects pending requests on app-server exit.

### B4: Protocol Parser Boundary (`protocol-codex`)

- Parses newline-delimited / Content-Length-framed JSON-RPC messages.
- Throws parse errors with raw body/header context.
- Adapter currently logs parse failures but does not explicitly reset/recover parser state or fail active requests immediately.

### B5: External Dependency Boundaries

- CLI doctor: GitHub Releases API fetch (`releases/latest`) in `packages/claudex-cli/src/doctor.ts`.
- Gateway tool runtime: DuckDuckGo HTML endpoint in `packages/claudex-gateway/src/tools/web-search.ts`.
- Codex/Claude executable discovery and process spawn (`which`, `spawn`, `execFile`).

---

## Error Inventory by Package

## 1) `packages/protocol-codex`

### Explicit throw sites

- `packages/protocol-codex/src/index.ts:87` throws on missing `Content-Length` header.
- `packages/protocol-codex/src/index.ts:91` throws on invalid `Content-Length` value.
- `packages/protocol-codex/src/index.ts:126` throws on JSON parse failure with raw body context.

### Recovery behavior

- No local recovery in parser itself (fail-fast by design).
- Recovery depends on caller (`codex-adapter` stdout handler), which currently logs parse failures and continues.

### Diagnostics quality

- Good low-level detail (includes header/body snippets) but risky if surfaced directly without sanitization.

---

## 2) `packages/codex-adapter`

### Error types/classes

- Custom class: `CodexInjectionUnavailableError` in `packages/codex-adapter/src/errors.ts:3`.
- Most runtime failures are generic `Error` (no stable code enum/class hierarchy).

### Key throw/reject paths

- Concurrency invariant violation: `adapter.ts:227`.
- Health gate: `adapter.ts:517` throws `CodexInjectionUnavailableError`.
- RPC send when stdin unavailable: `adapter.ts:564`.
- Auth token shape failures: `adapter.ts:876`, `adapter.ts:887`.
- Per-turn timeout reject: `adapter.ts:278`.
- Turn failure reject on `turn/completed` failed status: `adapter.ts:301`.
- RPC response timeout reject: `adapter.ts:579-585`.
- RPC failure object reject: `adapter.ts:633-639`.
- Process exit rejects all pending and active turn: `adapter.ts:185-193`.

### Structured diagnostic codes (probe-only)

`probeCapabilities()` emits:

- `AUTH_READ_FAILED` (`adapter.ts:346`)
- `MODEL_NOT_FOUND` (`adapter.ts:375`)
- `REASONING_EFFORT_UNSUPPORTED` (`adapter.ts:386`)
- `MODEL_LIST_FAILED` (`adapter.ts:396`)
- `STREAM_PROBE_MISMATCH` (`adapter.ts:413`)
- `STREAM_PROBE_FAILED` (`adapter.ts:423`)
- `DYNAMIC_TOOL_NOT_CALLED` (`adapter.ts:470`)
- `DYNAMIC_TOOL_OUTPUT_MISMATCH` (`adapter.ts:479`)
- `DYNAMIC_TOOL_PROBE_FAILED` (`adapter.ts:489`)

### Catch/log-only paths (context may be lost)

- Parser failures logged but not escalated immediately: `adapter.ts:157-166`.
- `handleServerRequest(...).catch(...)` logs handler error: `adapter.ts:607-617`.
- Notification listener exceptions are swallowed after log: `adapter.ts:651-655`.
- Failed `turn/interrupt` is warn-only: `adapter.ts:780-783`.

### Recovery posture

- Positive:
  - Queue serialization prevents concurrent turn corruption.
  - Pending RPC requests and active turn are rejected on process exit.
  - Timeouts prevent indefinite hangs.
- Gaps:
  - No retry for RPC timeout/failure.
  - No auto-restart/reconnect strategy after app-server exit.
  - Parse errors do not trigger active-turn/pending-request fast-fail.

---

## 3) `packages/claudex-gateway`

### Throw sites / exception generation

- Invalid specific `tool_choice` target: `index.ts:246`.
- Startup listen address invariant failure: `index.ts:763`.
- Rethrow startup health errors unchanged: `index.ts:308-315`.

### HTTP/SSE error mapping

- API key mismatch -> `401 authentication_error`: `index.ts:334`.
- Request validation failure -> `400 invalid_request_error`: `index.ts:363`, `index.ts:375`.
- Runtime catch-all in `/v1/messages`: `index.ts:726-753`.
  - stream already started -> SSE `error` event (`api_error`): `index.ts:738-741`.
  - `CodexInjectionUnavailableError` -> `503 service_unavailable_error`: `index.ts:744-746`.
  - known message prefix (`tool_choice` unknown) -> `400 invalid_request_error`: `index.ts:748-750`.
  - else -> `500 api_error`: `index.ts:752`.

### Tool execution error behavior

- `web_search` missing query -> tool result `success: false` (not request failure): `index.ts:479-488`.
- `runWebSearch()` failure -> logged and returned as tool failure text: `index.ts:510-525`.
- Unsupported server tool type -> failure content item: `index.ts:529-540`.

### Recovery posture

- Positive:
  - Good request schema validation gates.
  - Server-tool failures are contained to tool call output (conversation can continue).
- Gaps:
  - No retry/fallback for web search upstream failures.
  - Generic 500 path does not provide structured machine-readable code.
  - Error matching by message prefix (`startsWith`) is brittle.

---

## 4) `packages/claudex-cli`

### Throw sites / startup failure handling

- Invalid engine argument throws: `index.ts:46`, `index.ts:59`, `index.ts:84`.
- Main catch logs and exits 1: `index.ts:404-411`.
- Gateway startup failure branch maps to exit code 2 and persisted `last_error`: `index.ts:277-307`.

### Binary/process dependency failures

- Missing `claude`/`codex` -> stderr + return `127`: `index.ts:227-233`, `index.ts:262-268`.

### Silent catches

- Version checks return `null` on any failure: `index.ts:141-147`.
- Logs command returns “No logs available yet” on any read failure: `index.ts:199-206`.
- `which` failures downgraded to null paths (`.catch(() => null)`) in status/launch.

### `doctor` diagnostics behavior

- `fetchLatestTag` returns `null` on all errors with no reason detail: `doctor.ts:35-49`.
- Version command failures return `null`: `doctor.ts:26-33`.
- Probe catch pushes single stringified message: `doctor.ts:124-126`.

### Recovery posture

- Positive:
  - Explicit engine fallback precedence.
  - Startup diagnostics persisted in state.
- Gaps:
  - Most non-fatal errors are silently normalized to `null` with no telemetry code.
  - No fallback strategy in codex-mode launch (e.g., optional degrade-to-claude mode).

---

## 5) `packages/claudex-gateway/src/tools/web-search.ts`

### Failure points

- Invalid URL parse suppressed -> `null` hostname and filtered out: `web-search.ts:53-58`.
- Upstream non-OK response throws generic error: `web-search.ts:121-123`.
- No fetch timeout, abort, retry, alternate upstream, or structured error classification.

### Recovery posture

- Contained by caller (`claudex-gateway`) into tool-level failure content.
- Not resilient against transient network failures/rate limiting.

---

## Propagation Paths (Detailed)

## Path P1: Startup Probe Failure

1. CLI calls `startClaudexGateway()` (`claudex-cli/src/index.ts:272`).
2. Gateway constructs adapter and calls `ensureHealthyOrThrow()` (`claudex-gateway/src/index.ts:299-307`).
3. Adapter runs probe subcalls and accumulates diagnostics.
4. If probe not fully OK, throws `CodexInjectionUnavailableError` (`codex-adapter/src/adapter.ts:517`).
5. Gateway logs and rethrows (`claudex-gateway/src/index.ts:309-315`).
6. CLI catches type, renders detailed diagnostics to stderr, writes `last_error`, exits `2` (`claudex-cli/src/index.ts:278-291`).

Assessment:

- This is the most mature error path: typed error + structured diagnostics + user-readable remediation.

## Path P2: Runtime Request Failure (`/v1/messages`)

1. Gateway validates request (`safeParse`).
2. Executes adapter turn, tool logic, and response shaping inside one `try` block.
3. Any thrown error is flattened via `sanitizeError(error)` message.
4. Error mapped to SSE `api_error`, HTTP 503 for `CodexInjectionUnavailableError`, 400 for one string-prefix pattern, else 500.

Assessment:

- Runtime path lacks stable code taxonomy; users receive message text, not standardized error identifiers.

## Path P3: Codex RPC/Process Failure During Active Turn

1. Adapter sends request with timeout and pending map.
2. If response never arrives -> timeout reject.
3. If app-server exits -> rejects pending and active turn.
4. Gateway catches resulting error and returns 500/stream error.

Assessment:

- Functional fail-fast exists, but there is no retry/restart strategy and no classification beyond generic message.

## Path P4: Parser Corruption / Malformed Protocol Frame

1. Parser throws in stdout handler (`protocol-codex`).
2. Adapter catches and logs parse error (`codex-adapter/src/adapter.ts:157-166`).
3. No immediate signal to pending requests/active turn.
4. User eventually sees timeout rather than parse-specific failure.

Assessment:

- Important diagnostic gap: root cause and user-facing symptom diverge (parse fault -> timeout).

## Path P5: External Web Search Tool Failure

1. `runWebSearch()` fetches DuckDuckGo.
2. Non-OK or fetch throw propagates to gateway tool handler.
3. Gateway logs and returns tool failure content item, not HTTP failure.

Assessment:

- Good containment for conversation continuity, but no retry/timeout/backoff; user sees unstructured failure text.

---

## Missing Retry / Recovery Strategies

## High-impact gaps

1. **No retry for transient external network calls**
   - `doctor.ts` GitHub `releases/latest` fetch.
   - `web-search.ts` DuckDuckGo fetch.
   - Consequence: temporary network blips surface as stale/failed checks.

2. **No adapter-level RPC retry policy**
   - `request()` timeout and RPC failure are terminal immediately.
   - Consequence: transient stdio/protocol blips fail whole turns.

3. **No app-server auto-restart strategy**
   - On `process exit`, adapter rejects and stays down until external caller re-invokes startup path.
   - Consequence: reduced resilience for long-lived sessions.

4. **Parser failure not tied to active turn recovery**
   - Parse errors are log-only and may turn into delayed timeouts.
   - Consequence: poor causality and slower remediation.

## Medium-impact gaps

5. **Silent downgrade catches in config/state/version paths**
   - `readConfig`, `readState`, `resolveVersion`, `fetchLatestTag` often return `null` without reason.
   - Consequence: debugging environment/config issues is harder.

6. **No graceful engine degrade option when codex startup fails**
   - CLI exits code 2 instead of optional auto-fallback to `--engine claude` with explicit warning.

7. **No circuit-breaker or cooldown for repetitive upstream failures**
   - Repeated web search errors can hammer upstream and pollute logs.

---

## User Diagnostics Gaps

1. **Probe diagnostics are rich; runtime diagnostics are sparse**
   - Startup uses structured diagnostic items.
   - Runtime `/v1/messages` mostly returns plain message strings.

2. **No consistent machine-readable error code in HTTP/SSE responses**
   - Anthropic error payload currently has `type` + `message`, but no stable `code`/`retryable` metadata.

3. **String-prefix routing for known validation failure**
   - `tool_choice` unknown detection relies on message text prefix (`index.ts:748`).
   - Fragile to message wording changes.

4. **Doctor report diagnostics are string array only**
   - Loses component/severity/retryability dimensions already present in adapter diagnostics.

5. **Root-cause drift in parser faults**
   - User receives timeout while logs show parse failure.

---

## Improved Error Taxonomy Proposal

## Design goals

1. Stable, machine-readable error IDs across all packages.
2. Preserve source context across boundaries without leaking sensitive internals.
3. Encode recovery intent (`retryable`, `recommended_action`, `auto_recovery_attempted`).
4. Distinguish user-fixable vs operator-fixable vs transient conditions.

## Proposed canonical envelope

```ts
export type ClaudexErrorEnvelope = {
  code: string;                 // stable taxonomy code, e.g. CX_ADAPTER_RPC_TIMEOUT
  category: "validation" | "auth" | "dependency" | "protocol" | "io" | "upstream" | "internal";
  severity: "info" | "warn" | "error" | "fatal";
  retryable: boolean;
  transient: boolean;
  component: string;            // e.g. claudex-gateway, codex-adapter
  boundary: "cli" | "http" | "rpc" | "tool" | "filesystem" | "network";
  message: string;              // safe user-facing summary
  details?: string;             // sanitized operator detail
  cause?: unknown;              // internal only
  suggested_fix?: string;
  request_id?: string;
  trace_id?: string;
};
```

## Proposed naming convention

`CX_<LAYER>_<DOMAIN>_<CONDITION>`

Examples:

- `CX_CLI_ARGS_INVALID_ENGINE`
- `CX_GATEWAY_AUTH_INVALID_API_KEY`
- `CX_GATEWAY_TOOL_CHOICE_UNKNOWN`
- `CX_ADAPTER_RPC_TIMEOUT`
- `CX_ADAPTER_PROCESS_EXIT_DURING_TURN`
- `CX_PROTOCOL_JSON_PARSE_FAILED`
- `CX_TOOL_WEB_SEARCH_UPSTREAM_NON_200`
- `CX_DOCTOR_GITHUB_RELEASE_CHECK_FAILED`

## Taxonomy classes and recovery policy matrix

| Code family | Typical source | Retry policy | User action | HTTP/Exit mapping |
|---|---|---|---|---|
| `CX_*_VALIDATION_*` | schema/arg/tool-choice checks | Never auto-retry | Fix request/config input | HTTP 400 / Exit 1 |
| `CX_*_AUTH_*` | API key/token mode/token missing | Never auto-retry | Re-authenticate / set key | HTTP 401/503 / Exit 2 |
| `CX_*_UPSTREAM_*` | web search, GitHub API | Retry with backoff (2-3 attempts) | Usually none unless persistent | tool-failure payload / warn |
| `CX_ADAPTER_RPC_TIMEOUT` | codex RPC response timeout | One retry for idempotent calls | Check codex health/logs | HTTP 503 or 500 |
| `CX_ADAPTER_PROCESS_EXIT_*` | app-server exited midflow | Restart adapter once, then fail | Check codex binary/version | HTTP 503 / Exit 2 |
| `CX_PROTOCOL_*` | parser frame/json mismatch | Fail fast + reset parser/session | Update compatibility layer | HTTP 502/503 |
| `CX_*_IO_*` | read/write file failures | Retry once for transient `EBUSY`/`EAGAIN` | fix permissions/path | Exit 1/2 |
| `CX_*_INTERNAL_*` | invariant violations | Never retry blindly | report bug + logs | HTTP 500 / Exit 1 |

---

## Mapping Existing Errors to Proposed Taxonomy

| Current signal | Current location | Proposed code | Notes |
|---|---|---|---|
| `Invalid --engine value` | `claudex-cli/src/index.ts:46,59,84` | `CX_CLI_ARGS_INVALID_ENGINE` | Convert to typed validation error before top-level catch |
| `codex injection unavailable` + diagnostics | `codex-adapter/src/adapter.ts:517` | keep + alias `CX_GATEWAY_STARTUP_PROBE_FAILED` | Preserve existing diagnostics array |
| `Timed out waiting for response to <method>` | `codex-adapter/src/adapter.ts:579-585` | `CX_ADAPTER_RPC_TIMEOUT` | Include `method`, `timeout_ms`, `request_id` |
| `codex app-server exited during active turn` | `codex-adapter/src/adapter.ts:192` | `CX_ADAPTER_PROCESS_EXIT_DURING_TURN` | Candidate for single auto-restart |
| `Failed to parse JSON-RPC body...` | `protocol-codex/src/index.ts:126` | `CX_PROTOCOL_JSON_PARSE_FAILED` | Ensure caller escalates immediately |
| `tool_choice references unknown tool` | `claudex-gateway/src/index.ts:246` | `CX_GATEWAY_TOOL_CHOICE_UNKNOWN` | Stop relying on message prefix matching |
| `web search upstream returned ...` | `web-search.ts:122` | `CX_TOOL_WEB_SEARCH_UPSTREAM_NON_200` | Include status, endpoint host, retry_attempt |
| GitHub latest-tag fetch null | `claudex-cli/src/doctor.ts:35-49` | `CX_DOCTOR_GITHUB_RELEASE_CHECK_FAILED` | Report as non-fatal warning diagnostic |

---

## Recommended Recovery Strategy Improvements

## R1: Add shared retry utility with bounded backoff

Use for:

- `doctor` GitHub release checks.
- `runWebSearch` fetch.
- Adapter idempotent RPCs (`initialize`, `model/list`, potentially `thread/start`).

Suggested defaults:

- Attempts: 3
- Backoff: 200ms, 600ms, 1400ms + jitter
- Stop on non-retryable status classes (e.g., 4xx except 408/429)

## R2: Fail-fast escalation on parser faults during active operations

When parser throws in adapter stdout handler:

1. emit structured `CX_PROTOCOL_JSON_PARSE_FAILED`
2. reject active turn immediately
3. reject all pending requests with parse-fault code
4. optionally restart adapter process/session

## R3: Runtime health re-check and staged restart

On `process exit` or repeated RPC timeout:

1. attempt one adapter restart
2. re-run minimal health probe (`initialize` + `model/list`)
3. if still failing, escalate typed service-unavailable error

## R4: Promote runtime errors to structured response payload

Enhance gateway error payload shape:

```json
{
  "type": "error",
  "error": {
    "type": "api_error",
    "code": "CX_ADAPTER_RPC_TIMEOUT",
    "message": "Timed out waiting for Codex response.",
    "retryable": true,
    "request_id": "..."
  }
}
```

For SSE, emit equivalent structured JSON in `event: error`.

## R5: Replace silent catches with warning diagnostics

For `readConfig`, `readState`, `resolveVersion`, `fetchLatestTag`:

- return nullable result as today for compatibility
- additionally emit warning diagnostic code and context to logs/state report

## R6: Optional degrade-to-claude policy toggle

Add opt-in mode (`CLAUDEX_DEGRADE_TO_CLAUDE=1`):

- if codex gateway startup fails with known availability errors,
- launch native `claude` with explicit warning and persisted degraded-mode event.

---

## Prioritized Remediation Backlog

1. **P0**: Introduce shared typed error envelope and code registry (all packages).
2. **P0**: Parser-fault immediate turn/pending rejection path in adapter.
3. **P1**: Retry/backoff for `doctor` + `web_search` external network calls.
4. **P1**: Replace message-prefix classification (`tool_choice`) with typed error class/code.
5. **P1**: Add runtime adapter restart-once policy for exit/timeout clusters.
6. **P2**: Promote non-fatal silent catches to warning diagnostics in CLI status/doctor.
7. **P2**: Add structured error fields in HTTP/SSE responses (`code`, `retryable`, `request_id`).
8. **P3**: Add optional degrade-to-claude behavior switch.

---

## Test Coverage Gaps (Error/Recovery)

Current tests are light on error path assertions:

- Gateway tests only cover utility helpers (`dedupeCapturedToolCalls`, SSE chunking).
- Protocol parser tests only cover successful parsing paths.
- E2E tests cover status/config happy-path behavior.

High-value missing tests:

1. Parser malformed JSON causes immediate typed adapter failure (not timeout).
2. Adapter process exit during active turn returns structured gateway error.
3. `tool_choice` unknown maps to stable code + HTTP 400.
4. Web search transient 5xx retries then surfaces structured tool failure.
5. Doctor GitHub fetch timeout -> warning diagnostic code retained in report.
6. Config/state JSON corruption surfaces diagnostic instead of silent null-only behavior.

---

## Final Assessment

The project already has a solid **startup diagnostic model**, but **runtime error handling is still largely string-based and non-uniform**. The most impactful improvement is to standardize on a cross-package typed error taxonomy with recovery metadata, then apply it at boundaries (CLI exits, HTTP/SSE responses, adapter RPC lifecycle). Doing so will eliminate brittle message matching, improve user diagnostics, and unlock reliable retry/recovery behavior for transient failures.

