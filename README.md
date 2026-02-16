# Claudex

Update-safe Codex injection for official Claude Code without forking Claude Code.

`claudex` is a launcher wrapper that lets you choose runtime engine per launch:

- Native `claude` (default)
- Codex-backed Claude via a local Anthropic-compatible gateway

## What this project does

- Keeps official Claude Code untouched.
- Routes Claude API traffic to a local gateway only when `--engine codex` is selected.
- Uses Codex app-server in ChatGPT subscription mode (Codex Pro path, no OpenAI API key required).
- Runs startup compatibility probes and fails with detailed diagnostics when injection is unavailable.

## Key commands

```bash
# Default: native Claude Code
node packages/claudex-cli/dist/index.js

# Explicit native mode
node packages/claudex-cli/dist/index.js --engine claude --version

# Codex-injected mode
node packages/claudex-cli/dist/index.js --engine codex -p "Reply with exactly: hello"

# Capability checks
node packages/claudex-cli/dist/index.js doctor --engine codex

# Runtime status + last probe
node packages/claudex-cli/dist/index.js status

# Logs
node packages/claudex-cli/dist/index.js logs
node packages/claudex-cli/dist/index.js logs --tail
```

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
- `ANTHROPIC_API_KEY=claudex-local`

No Claude config files are modified.

## Tool loop model

When Claude sends tools in a `/v1/messages` request:

1. Claudex maps tool schemas to Codex dynamic tools.
2. If Codex issues a dynamic tool call, Claudex returns an Anthropic `tool_use` block.
3. Claude executes the tool and sends `tool_result` on the next request.
4. Claudex feeds the updated conversation back to Codex.

## Compatibility notes

- Codex app-server protocol is treated as evolving; Claudex probes model/stream/tool support at startup.
- Dynamic tool names are sanitized to avoid reserved-name collisions.
- Turn execution is serialized in the adapter to avoid concurrent turn-state corruption.

## Logging, state, and diagnostics

- State file: `~/.claudex/state.json`
- Log file: `~/.claudex/logs/claudex.jsonl`

If codex mode fails startup checks, Claudex prints:

- `codex injection unavailable`
- failing diagnostic entries (`code`, `component`, `summary`, `details`, `suggested_fix`)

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
