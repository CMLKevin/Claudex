# Claudex CLI Runtime Failure Scenarios Audit (2026-02-17)

## Scope

Audit target: `claudex-cli` and adapter/gateway runtime failure behavior across:

- startup and launch flow
- config parsing and persistence
- doctor diagnostics and output contract
- state/logging durability and recoverability
- environment/path/permission edge cases
- user-facing breakages

Primary code inspected:

- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/config.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/state.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/logger.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/doctor.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts`

Runtime verification environment:

- Date run: 2026-02-16
- OS: macOS Darwin 24.5.0 (arm64)
- Node: v24.4.1
- npm: 11.4.2

---

## Executive Summary

The runtime has multiple **high-impact reliability and UX failures** concentrated in command parsing, doctor output contract, and crash-path observability:

1. Invalid `CLAUDEX_ENGINE` can crash `status` and prevents useful diagnostics.
2. Logger writes are fire-and-forget; fast exits lose critical failure logs.
3. `doctor` output is often not valid JSON due mixed stdout logging.
4. `--engine` is ignored for `doctor`, and invalid values are silently accepted.
5. `--engine` placed before subcommands routes to launch mode and can start full runtime unexpectedly.
6. Several failure paths do not persist state updates, leaving stale status.
7. Corrupt config/state are silently dropped with no warning or recovery hint.

I strongly recommend shipping fixes in two phases:

- Phase 1 (stability hotfix): F-01, F-02, F-03, F-04, F-05.
- Phase 2 (hardening): F-06 through F-18.

---

## Findings

### F-01 (Critical): Invalid `CLAUDEX_ENGINE` crashes `status` and other flows

**Surface:** startup/config resolution  
**Impact:** command hard-fails on env typo; status unusable in broken env; no actionable guidance.

**Observed repro**

```bash
HOME="$(mktemp -d)" CLAUDEX_ENGINE="nope" node /Users/kevinlin/codex-into-claudecode/packages/claudex-cli/dist/index.js status
```

**Expected**

- `status` should remain usable and report invalid env value as a diagnostic, while falling back safely.

**Actual**

- Exit code `1`
- stderr: `claudex failed: Error: Invalid --engine value: nope`

**Root cause**

- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:95-107` calls `parseEngine` directly for env input.
- `renderStatus` calls `resolveEngine()` (`/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:150-181`) without shielding parse errors.

**Fix**

- Add `safeResolveEngine()` returning `{ engine, warnings[] }` instead of throwing.
- Treat invalid env/config as non-fatal warning in `status`.
- Keep throw behavior only for explicit CLI flag parsing (`--engine`), where user intent is direct.

---

### F-02 (Critical): Failure logs are dropped on fast exits

**Surface:** logging/durability  
**Impact:** the exact failures users need for triage are frequently missing from log file.

**Observed repro**

```bash
HOME_DIR="$(mktemp -d)"
HOME="$HOME_DIR" CLAUDEX_ENGINE="nope" node /Users/kevinlin/codex-into-claudecode/packages/claudex-cli/dist/index.js status || true
ls -l "$HOME_DIR/.claudex/logs/claudex.jsonl"
wc -l "$HOME_DIR/.claudex/logs/claudex.jsonl"
```

**Expected**

- fatal path persists a structured error event before process exit.

**Actual**

- log file missing or `0` lines in fast-fail scenarios.

**Root cause**

- Logger API is async internally, but public methods do `void write(...)` (not awaited): `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/logger.ts:82-95`.
- Fatal paths call `process.exit(...)` immediately: `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:370`, `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:401`, `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:411`.

**Fix**

- Introduce `await logger.flush()` and await log writes before `process.exit`.
- Or convert logger to sync append in fatal paths only.
- Add regression test: fatal engine parse failure must produce one `error` log event.

---

### F-03 (High): `doctor` output contract is broken (JSON polluted by logs)

**Surface:** doctor/user-facing machine output  
**Impact:** scripts that parse doctor JSON fail unpredictably.

**Observed repro**

```bash
node /Users/kevinlin/codex-into-claudecode/packages/claudex-cli/dist/index.js doctor --engine codex > /tmp/doctor.out 2>/tmp/doctor.err || true
head -n 5 /tmp/doctor.out
```

**Expected**

- stdout is JSON only.
- logs go to stderr or file.

**Actual**

- stdout begins with logger lines (e.g., `INFO starting codex app-server`), then JSON payload.
- JSON parse fails for whole stdout.

**Root cause**

- `doctor` uses `createCliLogger("claudex-doctor")` and adapter emits `info` to stdout by default.
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:366-370`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/logger.ts:79`

**Fix**

- Add command-mode logger sink:
- `doctor --json`: stdout reserved strictly for JSON, all human logs to stderr.
- Default doctor mode can stay human-readable; JSON mode should be deterministic for CI.

---

### F-04 (High): `doctor --engine ...` flag is ignored (including invalid values)

**Surface:** command interface correctness  
**Impact:** user intent and docs diverge from runtime behavior; invalid engine values silently accepted.

**Observed repro**

```bash
node /Users/kevinlin/codex-into-claudecode/packages/claudex-cli/dist/index.js doctor --engine banana
```

**Expected**

- validation error (`banana` invalid), or engine-specific doctor behavior.

**Actual**

- command proceeds; engine flag has no effect.

**Root cause**

- doctor branch ignores argv beyond command token: `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:366-371`.
- `runDoctor` has no engine parameter: `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/doctor.ts:74`.

**Fix**

- Parse `doctor` options explicitly.
- Support `--engine claude|codex|all`.
- Validate invalid values and exit with actionable message.

---

### F-05 (High): `--engine` before subcommands can accidentally launch runtime

**Surface:** startup command routing  
**Impact:** `claudex --engine codex status` launches Claude session instead of status JSON.

**Observed repro**

```bash
node /Users/kevinlin/codex-into-claudecode/packages/claudex-cli/dist/index.js --engine codex status
```

**Expected**

- Either parse as `status` subcommand with engine context, or reject ambiguous ordering.

**Actual**

- falls through subcommand checks and enters launch flow with `args=["status"]`.

**Root cause**

- Subcommands are matched only on `argv[0]` before global option stripping: `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:364-390`.

**Fix**

- Normalize argv first (extract global flags), then subcommand dispatch.
- Add explicit ambiguity guard when first non-flag token is subcommand.

---

### F-06 (High): missing binaries do not update state (stale status)

**Surface:** state/recoverability  
**Impact:** operators see old successful state after fresh launch failure.

**Observed repro**

1. Seed `~/.claudex/state.json` with a prior success.
2. Run launch where `claude` or `codex` is absent in `PATH`.

```bash
# example missing codex path
HOME="$HOME_DIR" PATH="$BIN_WITH_NODE_AND_CLAUDE_ONLY" node /Users/kevinlin/codex-into-claudecode/packages/claudex-cli/dist/index.js --version
```

**Expected**

- state records failure (`last_error`, attempted mode, timestamp).

**Actual**

- returns `127`, but existing state remains untouched/stale.

**Root cause**

- early returns happen before any failure-state write:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:227-233`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:262-268`

**Fix**

- Add `writeLaunchFailureState(...)` before each early return.
- Include component (`binary_resolution`) and remediation (`run doctor`).

---

### F-07 (High): corrupt config/state silently collapse to null

**Surface:** config/state integrity  
**Impact:** broken local files are ignored without warning; effective behavior changes silently.

**Observed repro**

- Corrupt `config.json` (`{not-json`) and run `status`.
- Corrupt `state.json` (`{bad`) and run `status`.

**Expected**

- warning diagnostics in output (`config_corrupt`, `state_corrupt`) and optional backup/quarantine action.

**Actual**

- `config`/`last_state` are `null`; no warning.

**Root cause**

- broad catch-and-null behavior:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/config.ts:15-28`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/state.ts:48-55`

**Fix**

- Return typed result union: `{ok:true,data}` or `{ok:false,error,rawPath}`.
- Surface corruption diagnostics in `status`.
- Optionally move bad file to `*.corrupt.<timestamp>.json`.

---

### F-08 (Medium): `config --engine ...` can fail with non-actionable EACCES path noise

**Surface:** config/write path handling  
**Impact:** users receive low-context filesystem error.

**Observed repro**

1. Make `~/.claudex` read-only.
2. Run `config --engine codex`.

**Actual**

- fatal error such as:
- `EACCES: permission denied, mkdir '.../.claudex/logs'`

**Root cause**

- shared `ensureClaudexDirs` creates both home and logs for config writes, even though config does not need logs:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/state.ts:43-46`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/config.ts:32`

**Fix**

- split directory helpers:
- `ensureClaudexHomeDir()` for config/state
- `ensureClaudexLogDir()` for logger only
- emit remediation text with path and chmod/chown hint.

---

### F-09 (Medium): `logs` command returns blank output for empty file

**Surface:** logs UX  
**Impact:** looks broken; no “no logs” cue.

**Observed repro**

```bash
mkdir -p "$HOME/.claudex/logs"
: > "$HOME/.claudex/logs/claudex.jsonl"
node /Users/kevinlin/codex-into-claudecode/packages/claudex-cli/dist/index.js logs
```

**Actual**

- prints only newline.

**Root cause**

- `raw.trim().split("\n")` yields `[""]` for empty content:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:199-204`

**Fix**

- guard `if (raw.trim().length === 0) { print "No logs available yet." }`.

---

### F-10 (Medium): `logs --tail` relies on external `tail` command and lacks error handler

**Surface:** environment portability  
**Impact:** cross-platform brittleness (especially Windows/minimal containers), poor failure messaging.

**Root cause**

- direct `spawn("tail", ["-f", logPath])` with no `error` listener:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:189-196`

**Fix**

- implement native Node follow mode (`fs.watchFile` + incremental read).
- if retaining `tail`, add `tail.on("error", ...)` and fallback guidance.

---

### F-11 (Medium): doctor conflates advisory staleness with hard health failure

**Surface:** doctor semantics  
**Impact:** exit code `2` even when runtime may be operational but version is behind latest.

**Observed**

- `ok` is computed from any diagnostics, including outdated release strings.

**Root cause**

- non-latest checks append diagnostics:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/doctor.ts:97-105`
- then `ok: diagnostics.length === 0`:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/doctor.ts:132`

**Fix**

- add severity levels (`error|warn|info`) in doctor report.
- exit nonzero only on `error`.
- keep update notices as `warn`.

---

### F-12 (Medium): release-tag fetch has no timeout and silent offline/rate-limit degradation

**Surface:** doctor network resilience  
**Impact:** possible long hangs; no explicit indication that latest-version checks were skipped.

**Root cause**

- `fetchLatestTag` has broad catch returning `null` and no timeout:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/doctor.ts:35-50`

**Fix**

- use `AbortController` timeout (e.g., 5s).
- emit `latest_check_status` per repo (`ok|timeout|rate_limited|offline`).
- include human note in report when latest lookup unavailable.

---

### F-13 (Medium): adapter model probe is strict and can false-fail on upgrade aliases

**Surface:** startup/doctor false negatives  
**Impact:** codex injection can be marked unavailable even when account has upgrade-path model mapping.

**Observed repro signal**

- live `model/list` returned models with `upgrade: "gpt-5.3-codex"` but no direct `id/model == gpt-5.3-codex`, producing `MODEL_NOT_FOUND`.

**Root cause**

- strict match only on `m.model` or `m.id`:
- `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:368`

**Fix**

- broaden match strategy:
- accept direct match first.
- then fallback to upgrade metadata when present.
- allow configurable model candidates list.

---

### F-14 (Medium): startup performs full health probe every codex launch (latency + fragility)

**Surface:** startup UX and failure surface  
**Impact:** normal launches can spend significant time in probe path and fail before user action.

**Root cause**

- `startClaudexGateway` calls `adapter.ensureHealthyOrThrow()` on every startup:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-gateway/src/index.ts:305-317`

**Fix**

- cache successful probe with short TTL in state.
- add `CLAUDEX_SKIP_PROBE=1` and `claudex doctor` preflight recommendation.
- perform lightweight probe on launch; deep probe on explicit doctor.

---

### F-15 (Medium): `runTurn` timeout path leaks notification listeners

**Surface:** adapter runtime stability  
**Impact:** repeated timeouts can accumulate dead listeners and degrade long-lived process reliability.

**Root cause**

- on timeout, `reject(...)` occurs but listener is not removed:
- timeout block at `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:275-280`
- listener cleanup only in turn-completed path `/Users/kevinlin/codex-into-claudecode/packages/codex-adapter/src/adapter.ts:289-316`

**Fix**

- remove listener inside timeout block before reject.
- add finally-style cleanup path for all exit modes.
- add stress test: repeated forced timeout should keep listener count flat.

---

### F-16 (Low): `last_error.details` is JSON-stringified blob (not structured)

**Surface:** state observability  
**Impact:** difficult to query or display diagnostics cleanly in `status` or tooling.

**Root cause**

- diagnostics array serialized into escaped string:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:286`
- state type only allows `details?: string`:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/state.ts:18`

**Fix**

- evolve state schema:
- `last_error.details_text?: string`
- `last_error.diagnostics?: DiagnosticDetail[]`
- include `schema_version` in state document.

---

### F-17 (Low): config/state writes are non-atomic and can be torn under interruption

**Surface:** persistence durability  
**Impact:** partial/truncated JSON possible on abrupt termination.

**Root cause**

- direct `writeFile(path, JSON.stringify(...))` writes in-place:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/state.ts:57-60`
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/config.ts:37`

**Fix**

- write to temp file + `fsync` + rename atomic swap.
- preserve previous backup on parse failure.

---

### F-18 (Low): `status` version fields can include noisy stderr text

**Surface:** status output quality  
**Impact:** version strings become multiline warning blobs; hard for tooling.

**Root cause**

- combines stdout and stderr into returned version string:
- `/Users/kevinlin/codex-into-claudecode/packages/claudex-cli/src/index.ts:143-144`

**Fix**

- parse version from stdout first.
- expose stderr warnings in separate `version_warnings` field.

---

## Prioritized Fix Plan

### Phase 1 (Immediate)

1. Stabilize engine parsing and subcommand routing (F-01, F-05).
2. Make logger durable on fatal paths (F-02).
3. Split doctor JSON output from logs and parse doctor args (F-03, F-04).
4. Always write failure state on launch errors (F-06).

### Phase 2 (Hardening)

1. Structured corruption diagnostics and atomic persistence (F-07, F-17).
2. Improve doctor severity model and network timeout behavior (F-11, F-12).
3. Improve adapter probe model matching and timeout cleanup (F-13, F-15).
4. Log UX quality fixes (F-09, F-10, F-18).

---

## Validation Additions (Recommended Tests)

Add e2e/unit coverage for:

1. Invalid `CLAUDEX_ENGINE` does not break `status`; emits warning field.
2. Fatal parse errors emit persistent log events.
3. `doctor --json` stdout parses cleanly as JSON.
4. `doctor --engine banana` fails validation.
5. `--engine codex status` resolves to status subcommand behavior.
6. Missing binaries write `last_error` into state.
7. Corrupt config/state produce explicit corruption diagnostics.
8. Adapter timeout cleanup keeps listener count constant under repeated timeouts.

---

## Final Assessment

Current runtime is functional for happy-path local usage, but the failure-mode ergonomics are not production-grade yet. The most urgent risk is not protocol incompatibility; it is **operational blind spots** (dropped logs, stale state, ambiguous command behavior, and non-deterministic doctor output). Addressing the Phase 1 set will substantially improve user trust and triage speed with relatively contained code changes.
