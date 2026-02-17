# Claudex -> Claude Code Compatibility Failure Modes (2026-02-17)

## Executive Summary

This audit found that the repository has a working baseline bridge (build passes, tests pass), but it is **not yet fully Claude Code compatible** across critical runtime behaviors.

The highest-impact blockers are:

1. **Protocol/schema gaps**: valid Claude/Anthropic request shapes are rejected or silently dropped (notably `tool_choice` object variants and structured output controls).
2. **Approval model mismatch**: approval and user-input flows are hardcoded to deny/empty, while Claude Code expects configurable permission/approval flows.
3. **Tooling fidelity gaps**: non-`web_search` server tools are unsupported; server-tool results are not mapped to native Anthropic server-tool response shapes; client-tool capture injects placeholder content.
4. **No retry/backoff layer**: transient failures (RPC timeout/fetch failure) fail hard with no recovery strategy.
5. **Parallel-agent/subagent incompatibility**: no subagent registry, no routing, no teammate orchestration path.
6. **Streaming/stop-reason coverage gaps**: SSE is synthesized from local state and does not model full stop reason/state-space expected in modern Claude flows.
7. **Context window/token accounting mismatch**: token handling is heuristic (`chars/4`) and does not model real tokenizer/context limits.

Bottom line: the bridge is currently a strong prototype for basic prompt/response and simple tool capture, but **full Claude Code parity is blocked by architectural mismatches in protocol mapping, approvals, tool semantics, and resilience behavior**.

---

## Methodology

### Scope and ownership
- Analyzed only local repository content under `/Users/kevinlin/codex-into-claudecode`.
- Produced report only at:
  - `/Users/kevinlin/codex-into-claudecode/docs/research/subagents/2026-02-17-compatibility-failure-modes.md`

### Investigation approach
1. **Static source audit** of gateway, adapter, protocol, CLI, and tests.
2. **Targeted grep audits** for retries, approvals, stop reasons, routing, and parallel-agent support.
3. **Executable repro snippets** against built artifacts for schema behavior and normalization behavior.
4. **Build/test verification** to separate "implemented" from "covered" behavior.
5. **Expected behavior comparison** against official Claude/Anthropic docs:
   - Tool use + parallel tool behavior
   - Web search server tool behavior
   - Stop reason handling
   - Claude Code permissions/settings/subagents/agent teams

### Commands used

```bash
# Repository inventory
pwd && ls -la
git status --short
rg --files | wc -l

# Broad compatibility scan
rg -n "tool|search|parallel|agent|routing|route|protocol|retry|stream|approval|error|context window|structured output|json schema|Anthropic|Claude|Codex" README.md docs packages -S

# Source inspection (line-numbered)
nl -ba /Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts | sed -n '1,980p'
nl -ba /Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts | sed -n '1,980p'
nl -ba /Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts | sed -n '1,320p'
nl -ba /Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/types.ts | sed -n '1,260p'
nl -ba /Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts | sed -n '1,280p'

# Build + tests
npm run build
npm test

# Focused gap scans
rg -n "fastify\.(get|post)\(" /Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts
rg -n "outputSchema: null|collaborationMode: null|ephemeral: true|approvalPolicy: \"never\"|sandbox: \"danger-full-access\"" /Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts
rg -n "Dynamic tool handler not configured|Tool call captured by Claudex|unsupported server tool type" /Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts /Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts
rg -n "requestApproval|requestUserInput|decision: \"decline\"|decision: \"denied\"" /Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts

# Executable protocol repros
node --input-type=module -e "import { AnthropicMessagesRequestSchema } from './packages/protocol-anthropic/dist/index.js'; const req={model:'claude-sonnet-4-5-20250929',max_tokens:128,messages:[{role:'user',content:'hi'}],tools:[{name:'echo',input_schema:{type:'object'}}],tool_choice:{type:'auto',disable_parallel_tool_use:true}}; const parsed=AnthropicMessagesRequestSchema.safeParse(req); console.log(JSON.stringify({success:parsed.success,error:parsed.success?null:parsed.error.issues.map(i=>({path:i.path,message:i.message}))},null,2));"
node --input-type=module -e "import { AnthropicMessagesRequestSchema } from './packages/protocol-anthropic/dist/index.js'; const req={model:'claude-sonnet-4-5-20250929',max_tokens:128,messages:[{role:'user',content:'extract'}],output_config:{format:{type:'json_schema',schema:{type:'object',properties:{a:{type:'string'}},required:['a']}}}}; const parsed=AnthropicMessagesRequestSchema.safeParse(req); console.log(JSON.stringify({success:parsed.success,parsedKeys:parsed.success?Object.keys(parsed.data):null,hasOutputConfig:parsed.success?('output_config' in parsed.data):null},null,2));"
node --input-type=module -e "import { normalizeWebSearchInput } from './packages/claudex-gateway/dist/tools/web-search.js'; const input={query:'test',allowed_domains:['example.com'],blocked_domains:['bad.com']}; console.log(JSON.stringify(normalizeWebSearchInput(input),null,2));"
```

### Key observed command outputs

```json
// tool_choice object repro
{
  "success": false,
  "error": [
    {
      "path": ["tool_choice"],
      "message": "Invalid input"
    }
  ]
}
```

```json
// output_config repro
{
  "success": true,
  "parsedKeys": ["model", "max_tokens", "messages"],
  "hasOutputConfig": false
}
```

```json
// web_search input normalization repro
{
  "query": "test",
  "allowedDomains": ["example.com"],
  "blockedDomains": ["bad.com"],
  "maxResults": 5
}
```

---

## Failure Modes Matrix (severity / likelihood / repro)

Severity scale: `Critical`, `High`, `Medium`, `Low`

Likelihood scale: `High` (common path), `Medium` (feature-dependent), `Low` (edge-case)

| ID | Area | Failure mode | Severity | Likelihood | Repro | Primary evidence |
| --- | --- | --- | --- | --- | --- | --- |
| FM-01 | Protocol mapping | Valid `tool_choice` object forms (e.g. `{type:"auto"}` with options) rejected | High | High | R1 | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:46` |
| FM-02 | Structured outputs | Structured output controls are ignored; adapter always sends `outputSchema: null` | Critical | High | R2 | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:56`, `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:250` |
| FM-03 | Tool calls (server) | Non-`web_search*` server tools fail as unsupported | High | High | R3 | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:529` |
| FM-04 | Web search | Web search implemented as custom DDG scrape, not native server-tool response/citation shape | High | Medium | R4 | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:111`, `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:503` |
| FM-05 | Tool loop fidelity | Client-tool path injects placeholder text into Codex turn instead of native tool lifecycle semantics | High | Medium | R5 | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:470`, `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:556` |
| FM-06 | Parallel agents | No subagent registry/routing/team orchestration in runtime path | High | High | R6 | no matches for `subagent` in runtime packages; gateway only `/v1/messages` routes |
| FM-07 | Approvals | Approval/user-input requests always denied or empty; no configurable policy passthrough | Critical | High | R7 | `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:707`, `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:712`, `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:243` |
| FM-08 | Retries/resilience | No retry/backoff for RPC or web fetch; transient failures hard-fail | High | High | R8 | request timeout path only `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:579`; web fetch single attempt `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:113` |
| FM-09 | Streaming semantics | SSE is synthesized from local state; incomplete stop-reason/state-space coverage for modern Claude stop reasons | Medium | Medium | R9 | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:653`, `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:80` |
| FM-10 | Context windows/tokens | Token accounting and truncation are heuristic (`chars/4`, `max_tokens*4`) not model-accurate | High | High | R10 | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:190`, `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:281` |
| FM-11 | Conversation structure | Anthropic message blocks are flattened into plain prompt text, losing structured role/block semantics | High | Medium | R11 | `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:104`, `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:131` |
| FM-12 | Validation coverage | Tests pass but do not cover compatibility-critical flows (approvals/stream stop reasons/structured outputs/retries/subagents) | Medium | High | R12 | `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.test.ts:1`, `/Users/kevinlin/codex-into-claudecode/packages/e2e/src/smoke.test.ts:11` |

---

## Concrete Reproduction Steps

### R1: `tool_choice` object compatibility failure

```bash
node --input-type=module -e "import { AnthropicMessagesRequestSchema } from './packages/protocol-anthropic/dist/index.js'; const req={model:'claude-sonnet-4-5-20250929',max_tokens:128,messages:[{role:'user',content:'hi'}],tools:[{name:'echo',input_schema:{type:'object'}}],tool_choice:{type:'auto',disable_parallel_tool_use:true}}; const parsed=AnthropicMessagesRequestSchema.safeParse(req); console.log(JSON.stringify({success:parsed.success,error:parsed.success?null:parsed.error.issues.map(i=>({path:i.path,message:i.message}))},null,2));"
```

Observed: parse fails (`"tool_choice": "Invalid input"`).

### R2: Structured output controls silently dropped

```bash
node --input-type=module -e "import { AnthropicMessagesRequestSchema } from './packages/protocol-anthropic/dist/index.js'; const req={model:'claude-sonnet-4-5-20250929',max_tokens:128,messages:[{role:'user',content:'extract'}],output_config:{format:{type:'json_schema',schema:{type:'object',properties:{a:{type:'string'}},required:['a']}}}}; const parsed=AnthropicMessagesRequestSchema.safeParse(req); console.log(JSON.stringify({success:parsed.success,parsedKeys:parsed.success?Object.keys(parsed.data):null,hasOutputConfig:parsed.success?('output_config' in parsed.data):null},null,2));"
```

Observed: parse succeeds but `output_config` is absent from parsed data.

### R3: Unsupported server tools fail deterministically

```bash
rg -n "unsupported server tool type" /Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts
```

Expected code path: gateway returns `success:false` with `Unsupported server tool type: ...` content block for non-`web_search*` server tools.

### R4: Web search path is custom scraper path

```bash
nl -ba /Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts | sed -n '111,130p'
```

Observed: single `fetch("https://duckduckgo.com/html/?q=...")` + HTML scraping.

### R5: Client-tool placeholder injection

```bash
rg -n "Tool call captured by Claudex for Anthropic-compatible tool_use response" /Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts
```

Observed: bridge sends placeholder tool content in captured-tool path.

### R6: No subagent runtime surfaces

```bash
rg -n "subagent|parallel_agent|x-claudex-subagent" /Users/kevinlin/codex-into-claudecode/packages/claudex-gateway /Users/kevinlin/codex-into-claudecode/packages/codex-adapter /Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic -S
```

Observed: no runtime subagent orchestration/routing implementation.

### R7: Approvals/user-input are hardcoded deny/empty

```bash
rg -n "requestUserInput|requestApproval|decision: \"decline\"|decision: \"denied\"|approvalPolicy: \"never\"" /Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts
```

Observed: approvals denied + `requestUserInput` returns empty answers + start-thread approval policy fixed to never.

### R8: No retry/backoff implementation

```bash
rg -n "retry|backoff|attempt" /Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts /Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts
```

Observed: no matches. Timeout/failure paths abort requests directly.

### R9: Stop-reason/model-stop coverage mismatch

```bash
nl -ba /Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts | sed -n '76,92p'
```

Observed: local stop reasons limited to `end_turn | tool_use | max_tokens | stop_sequence | error`.

### R10: Heuristic token and truncation logic

```bash
nl -ba /Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts | sed -n '190,196p'
nl -ba /Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts | sed -n '281,285p'
```

Observed: token count = `ceil(chars/4)` and output truncation = `max_tokens * 4` chars.

### R11: Structured message blocks flattened to plain prompt

```bash
node --input-type=module -e "import { anthropicConversationToPrompt } from './packages/protocol-anthropic/dist/index.js'; const prompt=anthropicConversationToPrompt([{role:'user',content:[{type:'text',text:'Do it'},{type:'tool_result',tool_use_id:'toolu_123',content:[{type:'text',text:'ok'}]}]}]); console.log(prompt);"
```

Observed output:

```text
User: Do it
User tool_result (toolu_123): [{"type":"text","text":"ok"}]
```

### R12: Test coverage is green but narrow

```bash
npm test
```

Observed: all tests pass, but suites are mostly schema/parser/status checks; no comprehensive runtime compatibility scenarios for approvals, retries, subagents, or stop-reason edge cases.

---

## Root Cause Analysis (with file paths + lines)

### 1) Protocol schema does not reflect full Claude message request surface

- Tool choice schema only supports string literals (`auto|any|none`) or `{type:"tool", name}`.
  - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:46`
- Request schema excludes structured output control fields and other modern controls.
  - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:56`
- Result: valid upstream request shapes are rejected (or silently stripped), causing immediate compatibility failures before runtime begins.

### 2) Adapter hardcodes non-interactive policy and null structured output contract

- Turn start sends `approvalPolicy: "never"` and `sandboxPolicy: dangerFullAccess`.
  - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:243`
- Turn start always sends `outputSchema: null` and `collaborationMode: null`.
  - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:250`
- Thread start is always `ephemeral: true`.
  - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:553`
- Result: no approval negotiation, no structured-output guarantees, and weak continuity semantics.

### 3) Approval and user-input server requests are intentionally denied

- `item/tool/requestUserInput` => `{ answers: {} }`
  - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:707`
- command/file approval requests => `decline`; exec/apply patch approvals => `denied`
  - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:712`
  - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:716`
  - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:720`
  - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:724`
- Result: interactive approval flows required by Claude Code permission modes cannot succeed.

### 4) Gateway tool handling is split into capture vs one-off server execution

- Client tools: captured and echoed as placeholder text.
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:546`
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:556`
- Server tools: only `web_search*` handled; all others return unsupported error text.
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:477`
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:529`
- Result: tool ecosystem parity is blocked for non-web tools and for richer server tool result semantics.

### 5) Web search path is custom external scraping, not native server-tool contract

- Direct DDG fetch + HTML parsing pipeline:
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:111`
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:126`
- Result rendered to plain text block:
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:506`
- Result: response/citation metadata and server-tool block semantics diverge from expected Claude web-search behavior.

### 6) Parallel handling is a capture cap, not multi-agent orchestration

- `disable_parallel_tool_use` only adjusts `maxCapturedToolCalls`.
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:425`
- Adapter serializes turns via queue.
  - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:323`
- No subagent/team routing implementation in runtime path.
- Result: parallel teammate/subagent execution modes are not available.

### 7) Error handling is normalized but non-resilient

- RPC request timeout rejects immediately without retry.
  - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:579`
- Web search fetch failure returns tool failure text; no retry/backoff.
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:121`
- Result: transient platform/network failures become user-visible failures with no resilience strategy.

### 8) Streaming and stop-state coverage are simplified

- SSE events are locally constructed from captured text/tool calls.
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:653`
- Stop reason union is limited.
  - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:80`
- Result: nuanced runtime states (e.g. advanced stop/recovery states) are not represented through the bridge contract.

### 9) Context and token logic is heuristic

- `roughTokenCount` is fixed char heuristic.
  - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:190`
- Max-token enforcement truncates by char count.
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:281`
- Result: inaccurate planning and potential mismatch with true model/token constraints.

### 10) Conversation structure is flattened to plain-text prompt

- Tool blocks and results converted to textual lines.
  - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:118`
  - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:124`
- Result: richer structured context is compressed/lost before Codex turn execution.

---

## Compatibility Gaps vs Expected Claude Code Behavior

### Expected behavior references
- Tool use + parallel tool patterns: [Anthropic Tool Use](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/implement-tool-use)
- Web search server tool semantics/citations: [Anthropic Web Search Tool](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool)
- Stop reason handling (including `pause_turn`, `refusal`, `model_context_window_exceeded`): [Handling Stop Reasons](https://docs.anthropic.com/en/api/handling-stop-reasons)
- Claude Code permissions/settings: [Claude Code Settings](https://docs.claude.com/en/docs/claude-code/settings), [Claude Code Permissions](https://docs.claude.com/en/docs/claude-code/iam/permissions)
- Subagents and agent teams: [Claude Code Sub Agents](https://docs.claude.com/en/docs/claude-code/sub-agents), [Claude Code Agent Teams](https://docs.claude.com/en/docs/claude-code/agent-teams)
- API request fields incl. structured output controls and tool choice shapes: [Claude API Reference](https://docs.anthropic.com/en/api/messages)

### Gap table

| Capability | Expected Claude behavior | Current repository behavior | Gap impact |
| --- | --- | --- | --- |
| Tool choice contract | Accept modern tool-choice object variants and parallel controls | Schema rejects object variants beyond `{type:"tool",name}` | Valid requests fail upfront |
| Structured outputs | End-to-end schema-constrained output contract | `output_config` stripped; adapter sends `outputSchema:null` | Cannot guarantee structured output correctness |
| Server tools | Server-tool lifecycle with native block semantics | Only `web_search*` path; others unsupported | Major tool feature loss |
| Web search | Server-tool result/citation semantics | DDG scrape + plain text rendering | Citation/contract mismatch |
| Parallel tool use | Parallel orchestration with explicit controls | Capture cap toggling only | Incomplete parallel behavior |
| Subagents/teams | Named subagents and orchestrated teammate execution | No runtime subagent paths | No parity for multi-agent workflows |
| Approvals | Configurable ask/allow/deny modes and prompts | Always deny/empty + policy fixed to never | Interactive coding flows blocked |
| Stop reasons | Full stop reason state handling | Limited union + synthesized stream handling | Incomplete error/recovery semantics |
| Retry behavior | Recover from transient failures | Hard-fail on timeout/fetch errors | Lower reliability in real workloads |
| Context/token handling | Model-accurate token/context accounting | Character heuristics + char truncation | Budget drift and boundary mismatch |
| Structured conversation | Preserve block semantics across turns | Flattened text prompt conversion | Loss of structural fidelity |

---

## Risk-ranked Fix Recommendations

### Priority 0 (Critical unblockers)

1. **Adopt full Anthropic request/response schema parity in `@claudex/protocol-anthropic`**
   - Expand `tool_choice` variants and structured output fields.
   - Expand stop reason/state unions to current documented values.
   - Files:
     - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts`
     - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.test.ts`

2. **Wire structured output end-to-end**
   - Add structured output fields to `RunTurnOptions` and pass through to adapter turn start.
   - Remove `outputSchema: null` hardcode.
   - Files:
     - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/types.ts`
     - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`

3. **Implement configurable approval bridge**
   - Replace hardcoded denies with policy-driven approvals and response mapping.
   - Respect environment/CLI config for approval modes.
   - Files:
     - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`
     - `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts`
     - `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/config.ts`

### Priority 1 (High-risk compatibility gaps)

4. **Generalize server-tool execution registry**
   - Support multiple server-tool types (not only web search).
   - Normalize server-tool results into documented response shapes.
   - Files:
     - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts`
     - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts`
     - add `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/*.ts`

5. **Implement retry/backoff policy with classification**
   - Retries for transient RPC/fetch errors with jitter + cap.
   - Classify fatal vs retryable and expose telemetry.
   - Files:
     - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`
     - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts`

6. **Preserve structured conversation blocks across protocol boundary**
   - Replace pure prompt flattening with structured mapping strategy that retains tool_result semantics.
   - Files:
     - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts`
     - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`

### Priority 2 (Parity completeness)

7. **Subagent/team orchestration support**
   - Add subagent registry + request routing + teammate orchestration metadata.
   - Files:
     - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts`
     - add `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/subagent-registry.ts`
     - `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/types.ts`

8. **Improve token/context accounting**
   - Replace `roughTokenCount`/char truncation with model-aware estimators and context-limit behaviors.
   - Files:
     - `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts`
     - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts`

9. **Expand high-fidelity streaming coverage and tests**
   - Add tests for stop reason states, stream errors, tool streaming edge cases, approval paths.
   - Files:
     - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.test.ts`
     - `/Users/kevinlin/codex-into-claudecode/packages/e2e/src/smoke.test.ts`

---

## Validation Plan

### Phase A: Schema and protocol conformance
1. Add tests for accepted `tool_choice` object variants.
2. Add tests for structured output fields (`output_config` / schema formats).
3. Add tests for expanded stop reason values and error payload mapping.

### Phase B: Runtime behavior
1. Add integration tests for approvals (`ask` vs `deny` vs `allow`) and user-input collection.
2. Add gateway tests for non-web server tools and normalized server-tool result blocks.
3. Add retries/backoff tests with injected transient failures.

### Phase C: End-to-end compatibility
1. E2E stream tests for multi-tool flows and stop reason transitions.
2. E2E subagent/team routing scenarios.
3. E2E context/token boundary tests with large prompts.

### Baseline command suite

```bash
npm run build
npm test

# protocol-focused suites (after new tests are added)
npm run -w @claudex/protocol-anthropic test
npm run -w @claudex/claudex-gateway test
npm run -w @claudex/e2e test
```

### Exit criteria for “full compatibility” milestone
- No schema rejections for documented request shapes.
- Structured output contract demonstrably enforced in tests.
- Approval modes configurable and passing end-to-end tests.
- Server tools beyond web search validated.
- Retry/backoff behavior tested under synthetic transient failures.
- Subagent/team workflows demonstrated in e2e tests.
- Streaming/stop reasons validated for advanced states.

---

## Open Questions

1. **Target contract strictness**: should this bridge target strict Claude API wire compatibility or “Claude Code practical compatibility” with explicit documented deviations?
2. **Approval authority**: should approvals be mediated by Claudex config, inherited from Claude Code settings, or both?
3. **Server tool scope**: which server tools are in-scope for parity beyond web search (e.g., shell, file ops, fetch)?
4. **Structured outputs source of truth**: should schema enforcement happen at gateway boundary, adapter boundary, or both?
5. **Conversation structure mapping**: is flattening acceptable for short-term, or should structured block preservation be mandatory for parity claims?
6. **Retry policy defaults**: what are acceptable default retry budgets and backoff caps for interactive CLI latency?
7. **Context accounting strategy**: should token estimation remain heuristic with warnings, or move to model-specific tokenizers immediately?
8. **Subagent rollout**: should subagents be shipped as opt-in beta first, or required before declaring “full compatibility”?
9. **Web search contract**: should the product rely on Anthropic-native web search semantics only, or keep custom search fallback behind a feature flag?
10. **Compatibility test oracle**: what external fixture set (official examples, replay traces, or golden transcripts) will define pass/fail for parity?

---

## Additional Evidence Snapshot

- Route surface currently limited to four endpoints:
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:338`
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:347`
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:360`
  - `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:372`
- All tests currently pass (`npm test`), but breadth is limited to parser/schema/smoke-level checks.

