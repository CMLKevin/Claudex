# External Behavior Parity Report (Claude Code + Codex)

**Date:** 2026-02-17  
**Owner:** Agent J (External Behavior Parity Researcher)  
**Scope-constrained file:** `/Users/kevinlin/codex-into-claudecode/docs/research/subagents/2026-02-17-external-behavior-parity.md`

## 1) Executive summary

This repository provides a solid *bridge baseline* (Anthropic-compatible routes, dynamic tool pass-through/capture, and Codex app-server orchestration), but it does **not** yet reach parity with current Claude Code/Codex expected behavior in the highest-risk areas:

1. **Approvals and user-input are effectively disabled** in adapter runtime (`decline`/`denied`/empty answers), while current Codex app-server protocol and product docs expect nuanced approval and elicitation flows.
2. **Permission/sandbox behavior is hardcoded** to `approvalPolicy: "never"` + full-access sandbox in adapter turn/thread startup, diverging from current safety defaults and configurable policy modes.
3. **Web search semantics are non-native** (DuckDuckGo HTML scraping text synthesis) versus documented first-class web search tool modes/policies.
4. **Parallelism support is shallow** (tool-call capture caps + serialized turn queue) versus documented Claude subagents/agent teams and Codex cloud parallel task workflows.
5. **Routing fidelity is partial**: major route coverage exists (`/healthz`, `/v1/models`, `/v1/messages`, `/v1/messages/count_tokens`), but request/response semantics remain lossy in several places.

Bottom line: **functional compatibility exists for basic single-turn text/tool loops, but external behavior parity is currently partial and high-risk in approvals, permissions, web search, and true parallel orchestration.**

---

## 2) Methodology

I used two evidence lanes:

1. **Repo-grounded implementation audit** of runtime code paths.
2. **Current official documentation + protocol schema checks** (Anthropic Claude Code/docs, Anthropic tool docs, OpenAI Codex docs, OpenAI Codex protocol schema).

This report explicitly compares:

- tools
- web search
- parallel agents
- permissions
- approvals
- routing/protocol interfaces

---

## 3) Current repo behavior (observed)

## 3.1 Routing + interface surface

Implemented gateway routes:

- `GET /healthz`  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:338`
- `GET /v1/models`  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:347`
- `POST /v1/messages/count_tokens`  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:360`
- `POST /v1/messages`  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:372`

CLI injects Anthropic endpoint env vars into Claude process:

- `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:326`  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:327`

## 3.2 Tooling model

Anthropic schema supports client and server tool shapes plus top-level `disable_parallel_tool_use`:

- Tool schema and choice union  
  `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:33`  
  `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:39`  
  `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:46`  
  `/Users/kevinlin/codex-into-claudecode/packages/protocol-anthropic/src/index.ts:63`

Tool routing behavior:

- `tool_choice: none` removes tools  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:238`
- `tool_choice: auto|any|undefined` exposes all tools  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:241`
- Unknown explicit tool choice errors  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:246`

Execution modes:

- `client_bridge`: capture + return Anthropic `tool_use` later
- `server_exec`: only executes `web_search*`; non-web server tools return unsupported error text  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:477`  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:540`

## 3.3 Web search behavior

Current web search is a custom implementation:

- fetches `https://duckduckgo.com/html/?q=...`  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:112`
- parses HTML via regex/classes  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:21`
- supports `allowed_domains` / `blocked_domains` / `max_results` normalization  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/tools/web-search.ts:98`

## 3.4 Parallelism model

- Adapter serializes all turns with `turnQueue` (no concurrent turn execution per adapter instance)  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:107`  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:323`
- `disable_parallel_tool_use` maps to `maxCapturedToolCalls=1` (capture throttling), not multi-agent orchestration  
  `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:425`

## 3.5 Permission + approvals behavior

Adapter currently hardcodes restrictive/intervention-bypassing choices:

- Turn start: `approvalPolicy: "never"`, `sandboxPolicy: dangerFullAccess`  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:243`  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:244`
- Thread start: `approvalPolicy: "never"`, `sandbox: "danger-full-access"`, `ephemeral: true`  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:547`  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:548`  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:553`

Server-request handling decisions:

- `item/tool/requestUserInput` => always empty answers  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:707`
- command/file approvals => `decline`  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:711`  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:715`
- exec/apply patch approvals => `denied`  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:719`  
  `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:723`

---

## 4) Current external expected capabilities (official references)

## 4.1 Claude Code / Anthropic expectations

Claude Code docs currently describe:

- permission modes and sandbox controls, including internet constraints and tool allow/deny controls in CLI/settings
- native subagents and agent-team patterns for broader parallel delegation
- first-class tool-use contract requirements (tool_result ordering, tool_choice behavior)
- first-class web search server tool (`web_search_YYYYMMDD` form)

Sources:

- Claude Code security/settings/CLI reference:  
  [https://docs.anthropic.com/en/docs/claude-code/security](https://docs.anthropic.com/en/docs/claude-code/security)  
  [https://docs.anthropic.com/en/docs/claude-code/settings](https://docs.anthropic.com/en/docs/claude-code/settings)  
  [https://docs.anthropic.com/en/docs/claude-code/cli-reference](https://docs.anthropic.com/en/docs/claude-code/cli-reference)
- Claude subagents / agent teams references:  
  [https://docs.anthropic.com/en/docs/claude-code/sub-agents](https://docs.anthropic.com/en/docs/claude-code/sub-agents)  
  [https://docs.anthropic.com/en/docs/claude-code/common-workflows](https://docs.anthropic.com/en/docs/claude-code/common-workflows)
- Anthropic tool-use + web-search docs:  
  [https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/implement-tool-use](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/implement-tool-use)  
  [https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool)
- Anthropic Messages API reference (current tool_choice/object forms):  
  [https://docs.claude.com/en/api/messages](https://docs.claude.com/en/api/messages)

## 4.2 Codex expectations

Current Codex docs/protocol indicate:

- explicit sandbox + approval policy combinations (`read-only`, `workspace-write`, `danger-full-access`; approval policies like `untrusted`, `on-request`, `on-failure`, `never`)
- explicit network/web-search mode controls (`disabled`, `cached`, `live`)
- cloud task model includes background/parallel cloud task execution patterns
- app-server protocol explicitly supports dynamic tool calls, request-user-input, and multiple approval request/response pathways

Sources:

- Codex security + policy modes:  
  [https://developers.openai.com/codex/security](https://developers.openai.com/codex/security)
- Codex config reference (settings/types):  
  [https://developers.openai.com/codex/config-reference](https://developers.openai.com/codex/config-reference)
- Codex cloud overview/environments/internet access:  
  [https://developers.openai.com/codex/cloud](https://developers.openai.com/codex/cloud)  
  [https://developers.openai.com/codex/cloud/environments](https://developers.openai.com/codex/cloud/environments)  
  [https://developers.openai.com/codex/cloud/agent-internet-access](https://developers.openai.com/codex/cloud/agent-internet-access)
- Codex app-server protocol schemas (OpenAI primary source repo):  
  [https://github.com/openai/codex/tree/main/codex-rs/app-server-protocol/schema/json](https://github.com/openai/codex/tree/main/codex-rs/app-server-protocol/schema/json)  
  [https://raw.githubusercontent.com/openai/codex/main/codex-rs/app-server-protocol/schema/json/v2/ThreadStartParams.json](https://raw.githubusercontent.com/openai/codex/main/codex-rs/app-server-protocol/schema/json/v2/ThreadStartParams.json)  
  [https://raw.githubusercontent.com/openai/codex/main/codex-rs/app-server-protocol/schema/json/v2/TurnStartParams.json](https://raw.githubusercontent.com/openai/codex/main/codex-rs/app-server-protocol/schema/json/v2/TurnStartParams.json)  
  [https://raw.githubusercontent.com/openai/codex/main/codex-rs/app-server-protocol/schema/json/ToolRequestUserInputParams.json](https://raw.githubusercontent.com/openai/codex/main/codex-rs/app-server-protocol/schema/json/ToolRequestUserInputParams.json)  
  [https://raw.githubusercontent.com/openai/codex/main/codex-rs/app-server-protocol/schema/json/CommandExecutionRequestApprovalResponse.json](https://raw.githubusercontent.com/openai/codex/main/codex-rs/app-server-protocol/schema/json/CommandExecutionRequestApprovalResponse.json)

---

## 5) Parity gap analysis by capability

## 5.1 Tools

**Observed:** Tool schema bridging is present, but semantics are partial.

- Strength: client tool schema mapping and `tool_use` response shaping are implemented.
- Gap A: server tool support is effectively hardcoded to `web_search*`; other server tools fail.
- Gap B: `tool_choice` handling is narrower than current Anthropic object-form expectations.
- Gap C: client tool path uses capture/placeholder patterns rather than full native execution lifecycle.

**Parity status:** **Partial**

## 5.2 Web search

**Observed:** Uses custom DDG HTML scrape and renders plain text results.

- Gap A: diverges from first-class web-search tool contract semantics/versioning expected in Anthropic.
- Gap B: diverges from Codex documented web-search mode controls (`disabled/cached/live`) as a first-class control surface.
- Gap C: no native citation/control metadata parity.

**Parity status:** **Low**

## 5.3 Parallel agents / subagents

**Observed:** Adapter serializes turns and throttles tool-call capture.

- Gap A: no explicit subagent registry/delegation protocol equivalent to Claude subagents/agent teams.
- Gap B: no multi-turn concurrent execution orchestration inside a single runtime adapter.
- Gap C: semantics differ from Codex cloud background parallel task model.

**Parity status:** **Low**

## 5.4 Permissions / sandbox

**Observed:** runtime defaults are hardcoded (`approvalPolicy: never`, `danger-full-access`).

- Gap A: not aligned with documented safety-oriented default combinations.
- Gap B: no request-level policy passthrough strategy from incoming interface to Codex policy state.
- Gap C: no rich policy negotiation/selection surface mapped from upstream expectations.

**Parity status:** **Critical gap**

## 5.5 Approvals and elicitation

**Observed:** adapter declines/denies approval requests and returns empty user-input answers.

- Gap A: protocol supports richer decision outcomes (`accept`, `acceptForSession`, amendment modes, `cancel/abort`), but bridge returns fixed denials.
- Gap B: request-user-input payload supports structured Q&A; bridge returns `{}` answers unconditionally.
- Gap C: this creates behavior mismatch where tasks requiring approval or clarification cannot complete naturally.

**Parity status:** **Critical gap**

## 5.6 Routing/protocol interfaces

**Observed:** route shape baseline exists and basic Anthropic compatibility is functional.

- Strength: required baseline endpoints exist for a local Anthropic-compatible surface.
- Gap A: conversation is flattened to prompt text in ways that can lose structural fidelity.
- Gap B: stop/tool semantics are synthesized and can diverge in edge cases.
- Gap C: runtime relies on fixed assumptions about Codex app-server events while protocol is evolving.

**Parity status:** **Partial**

---

## 6) Parity gap checklist (tracking artifact)

Use this as a live checklist for parity closure.

## 6.1 Tools and schemas

- [ ] Support current Anthropic object-form `tool_choice` variants end-to-end (including nested controls where applicable).
- [ ] Preserve tool-result ordering/error semantics exactly as documented.
- [ ] Expand server-tool support beyond `web_search*` or implement explicit unsupported-surface negotiation.
- [ ] Add regression tests for client tool + server tool mixed turns and edge stop reasons.

## 6.2 Web search

- [ ] Replace DDG HTML scraping with a first-class tool contract path aligned with target platform semantics.
- [ ] Implement explicit web-search mode control mapping (`disabled/cached/live` equivalent behavior where relevant).
- [ ] Preserve structured result metadata and citations in a machine-readable path (not text-only synthesis).
- [ ] Add timeout/retry/backoff and deterministic error typing for search failures.

## 6.3 Parallel/subagents

- [ ] Define explicit subagent/agent-team orchestration surface (spawn, routing, join, cancellation).
- [ ] Remove adapter global turn serialization bottleneck for independent concurrent tasks.
- [ ] Add tests for parallel delegation and concurrency safety.

## 6.4 Permissions/sandbox

- [ ] Stop hardcoding `approvalPolicy: never` and `danger-full-access` as defaults.
- [ ] Map incoming policy intent to Codex policy structures safely.
- [ ] Expose policy choices explicitly and validate against allowed policy sets.
- [ ] Add policy conformance tests (read-only/workspace-write/full-access combinations).

## 6.5 Approvals/elicitation

- [ ] Implement real approval decision handling for command/file/exec/apply-patch requests.
- [ ] Implement structured request-user-input response handling (question IDs/options/freeform).
- [ ] Support session-scoped approval outcomes (e.g., allow-for-session) where protocol allows.
- [ ] Add non-interactive mode behavior gates that are explicit and configurable.

## 6.6 Routing/protocol

- [ ] Add protocol-version negotiation and feature probing for app-server drift.
- [ ] Improve structured fidelity from Anthropic blocks to backend turn representation.
- [ ] Expand SSE and stop-reason compatibility tests to match current documented behavior.
- [ ] Persist request IDs and tool-routing telemetry for auditable parity diagnostics.

---

## 7) Prioritized remediation order

## Priority 0 (blockers)

1. Approval + user-input lifecycle implementation (remove fixed denies/empties).
2. Permission/sandbox default realignment + request-level policy propagation.

## Priority 1 (high impact)

1. Web search contract modernization.
2. Tool-choice/object-shape + tool-loop semantic fidelity hardening.

## Priority 2 (scale + reliability)

1. Parallel/subagent orchestration model.
2. Protocol drift resilience and compatibility test matrix.

---

## 8) Inference notes

- Inference: Where external docs describe capability classes (for example “parallel cloud tasks” or “subagent teams”), I infer parity requires a comparable orchestration capability surface in this bridge, not merely syntactic route compatibility.
- Inference: Presence of protocol schema fields (approval/user-input variants) indicates expected interactive decision pathways that are currently short-circuited by fixed decisions in this repo.

