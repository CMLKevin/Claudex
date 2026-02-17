# Claudex

Update-safe Codex injection for official Claude Code without forking Claude Code.

`claudex` is a launcher wrapper that lets you choose runtime engine per launch:

- Codex-backed Claude (default)
- Native `claude` (optional via `--engine claude`)

By default, the `claudex` command now launches with `--engine codex` unless you explicitly pass `--engine`.

## What this project does

- Keeps official Claude Code untouched.
- Routes Claude API traffic to a local gateway only when `--engine codex` is selected.
- Uses Codex app-server in ChatGPT subscription mode (Codex Pro path, no OpenAI API key required).
- Runs startup compatibility probes and fails with detailed diagnostics when injection is unavailable.

## Key commands

```bash
# Default: Codex-injected Claude Code
./claudex

# Explicit native mode
./claudex --engine claude --version

# Codex-injected mode
./claudex --engine codex -p "Reply with exactly: hello"

# Persist default engine (frictionless switching)
node packages/claudex-cli/dist/index.js config --engine codex
node packages/claudex-cli/dist/index.js config --engine claude
node packages/claudex-cli/dist/index.js config --approval-mode ask

# Capability checks
node packages/claudex-cli/dist/index.js doctor --engine codex

# Runtime status + last probe
node packages/claudex-cli/dist/index.js status

# Logs
node packages/claudex-cli/dist/index.js logs
node packages/claudex-cli/dist/index.js logs --tail
```

Engine resolution precedence:

1. `--engine <claude|codex>`
2. `CLAUDEX_ENGINE`
3. persisted `claudex config --engine ...` default
4. fallback: `codex`

Approval resolution precedence (codex mode):

1. `CLAUDEX_APPROVAL_MODE=<never|ask|always>`
2. persisted `claudex config --approval-mode ...`
3. fallback: `never`

Harness model behavior:

1. `claudex` injects `--model claude-opus-4-6` by default for Claude sessions.
2. Passing `--model ...` explicitly wins and disables default injection.
3. `CLAUDEX_HARNESS_MODEL` overrides the default injected model.

Permission behavior:

1. `claudex` injects `--dangerously-skip-permissions` by default for Claude interactive/print sessions.
2. Injection is skipped for Claude subcommands (`auth`, `mcp`, `update`, etc.) and if `--dangerously-skip-permissions` is already present.

## Build and test

```bash
npm install
npm run build
npm test
```

## Architecture

- `packages/claudex-cli`
  Launcher wrapper, engine switch, doctor/status/logs, state persistence.
- `packages/claudex-gateway`
  Anthropic-compatible local HTTP server: `/healthz`, `/v1/models`, `/v1/messages`, `/v1/messages/count_tokens`.
- `packages/codex-adapter`
  Codex app-server stdio JSON-RPC client, health probes, dynamic tool handling.
- `packages/protocol-anthropic`
  Anthropic request/response schemas and SSE helpers.
- `packages/protocol-codex`
  Codex JSON-RPC transport parsing/encoding and protocol primitives.
- `packages/e2e`
  Black-box smoke tests for CLI behavior.

## Runtime behavior in Codex mode

`claudex` launches Claude with process-scoped environment overrides:

- `ANTHROPIC_BASE_URL=http://127.0.0.1:<dynamic-port>`
- `ANTHROPIC_API_KEY` is stripped from the child process to avoid Claude key prompts in codex mode.

No Claude config files are modified.

## Tool loop model

When Claude sends tools in a `/v1/messages` request:

1. Claudex maps tool schemas to Codex dynamic tools.
2. If Codex issues one or more dynamic tool calls, Claudex returns Anthropic `tool_use` blocks in order.
3. Claude executes the tool and sends `tool_result` on the next request.
4. Claudex feeds the updated conversation back to Codex.

Additional compatibility behaviors:

- `tool_choice` support:
  - `none` disables tool exposure for that turn.
  - object forms (`{ type: "auto" | "any" | "none" | "tool", ... }`) are accepted.
  - `{ type: "tool", name }` restricts to the named tool (400 if unknown).
- `disable_parallel_tool_use` is enforced response-side (maximum one returned `tool_use` block).
- `stop_sequences` are applied with normalized Anthropic stop reason/stop sequence fields.
- `/v1/messages/count_tokens` uses deterministic structured estimation across `system`, `messages`, and `tools`.
- Structured output schema passthrough is supported via `output_schema`, `output_config`, or `response_format`.
- Server tool execution is registry-based and currently includes:
  - `web_search*` with timeout/retry/domain-filter validation
  - `web_fetch*` with bounded content extraction
  - `bash*` with approval-mode gating and timeout control
  - `text_editor*` / `str_replace_editor*` with cwd-scoped file operations
- Streaming mode emits live SSE deltas, ping keepalives, and abort-aware cancellation.
- Client-bridge tools default to explicit handoff mode (no synthetic success placeholder), with optional legacy mode via metadata flag.
- In interactive codex mode, Claudex injects an ASCII startup announcement into Claude Code TUI (`companyAnnouncements`) indicating active Codex injection.

## Compatibility notes

- Codex app-server protocol is treated as evolving; Claudex probes model/stream/tool support at startup.
- Dynamic tool names are sanitized to avoid reserved-name collisions.
- Adapter turn execution is bounded-concurrent (configurable) with timeout interrupt cleanup.
- Parser input is buffer-bounded to prevent unbounded memory growth.
- Approval and elicitation requests are policy-driven (`never`, `ask`, `always`) instead of hardcoded denials.

## Logging, state, and diagnostics

- State file: `~/.claudex/state.json`
- Log file: `~/.claudex/logs/claudex.jsonl`

If codex mode fails startup checks, Claudex prints:

- `codex injection unavailable`
- failing diagnostic entries (`code`, `component`, `summary`, `details`, `suggested_fix`)
- raw protocol snippets from recent Codex JSON-RPC activity where available

`doctor` also checks installed versions against latest GitHub releases for:

- `anthropics/claude-code`
- `openai/codex`

Console logging is quiet-by-default (`warn`/`error` only) while structured JSON logs are always written to disk. Set `CLAUDEX_VERBOSE_LOGS=1` (or `CLAUDEX_CONSOLE_LEVEL=debug`) for full console traces, or `CLAUDEX_CONSOLE_LEVEL=info` for request lifecycle logs.

## Security posture

- Gateway binds to loopback (`127.0.0.1`) only.
- Gateway rejects invalid API keys.
- Logs redact token-like fields.
- No credential material is written into this repo.

## Current verified local baseline

- Claude Code: `2.1.42`
- Codex CLI: `0.101.0`
- Codex auth mode: `chatgpt`
- Model: `gpt-5.3-codex`
- Reasoning effort: `high`
