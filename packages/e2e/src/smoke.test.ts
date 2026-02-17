import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

const execFileAsync = promisify(execFile);

test("claudex status command returns JSON", async () => {
  const cliPath = resolve(process.cwd(), "../claudex-cli/dist/index.js");
  const { stdout } = await execFileAsync("node", [cliPath, "status"], {
    timeout: 60_000,
  });

  const parsed = JSON.parse(stdout);
  assert.equal(typeof parsed.now, "string");
  assert.equal(typeof parsed.state_path, "string");
  assert.equal(typeof parsed.log_path, "string");
});

test("claudex falls back to codex when no override/config", async () => {
  const cliPath = resolve(process.cwd(), "../claudex-cli/dist/index.js");
  const isolatedHome = await mkdtemp(resolve(tmpdir(), "claudex-e2e-default-"));
  const env = {
    ...process.env,
    HOME: isolatedHome,
    CLAUDEX_ENGINE: "",
  };

  const { stdout } = await execFileAsync("node", [cliPath, "status"], {
    timeout: 60_000,
    env,
  });
  const payload = JSON.parse(stdout);
  assert.equal(payload.engine_resolution.effective_default_engine, "codex");
});

test("claudex status tolerates invalid CLAUDEX_ENGINE", async () => {
  const cliPath = resolve(process.cwd(), "../claudex-cli/dist/index.js");
  const isolatedHome = await mkdtemp(resolve(tmpdir(), "claudex-e2e-invalid-engine-"));
  const env = {
    ...process.env,
    HOME: isolatedHome,
    CLAUDEX_ENGINE: "broken",
  };

  const { stdout } = await execFileAsync("node", [cliPath, "status"], {
    timeout: 60_000,
    env,
  });
  const payload = JSON.parse(stdout);
  assert.equal(payload.engine_resolution.env_engine, "broken");
  assert.equal(payload.engine_resolution.env_engine_valid, false);
  assert.equal(payload.engine_resolution.effective_default_engine, "codex");
});

test("claudex config default engine is reflected by status", async () => {
  const cliPath = resolve(process.cwd(), "../claudex-cli/dist/index.js");
  const isolatedHome = await mkdtemp(resolve(tmpdir(), "claudex-e2e-"));

  const env = {
    ...process.env,
    HOME: isolatedHome,
  };

  const configSet = await execFileAsync("node", [cliPath, "config", "--engine", "codex"], {
    timeout: 60_000,
    env,
  });
  const configPayload = JSON.parse(configSet.stdout);
  assert.equal(configPayload.config.default_engine, "codex");

  const status = await execFileAsync("node", [cliPath, "status"], {
    timeout: 60_000,
    env,
  });
  const statusPayload = JSON.parse(status.stdout);
  assert.equal(statusPayload.engine_resolution.effective_default_engine, "codex");
});

test("claudex config supports approval mode", async () => {
  const cliPath = resolve(process.cwd(), "../claudex-cli/dist/index.js");
  const isolatedHome = await mkdtemp(resolve(tmpdir(), "claudex-e2e-approval-"));
  const env = {
    ...process.env,
    HOME: isolatedHome,
  };

  const configSet = await execFileAsync("node", [cliPath, "config", "--engine", "codex", "--approval-mode", "ask"], {
    timeout: 60_000,
    env,
  });
  const configPayload = JSON.parse(configSet.stdout);
  assert.equal(configPayload.config.approval_mode, "ask");

  const status = await execFileAsync("node", [cliPath, "status"], {
    timeout: 60_000,
    env,
  });
  const statusPayload = JSON.parse(status.stdout);
  assert.equal(statusPayload.approval_resolution.effective_approval_mode, "ask");
});

test("claudex status reports parse diagnostics for corrupt config and state", async () => {
  const cliPath = resolve(process.cwd(), "../claudex-cli/dist/index.js");
  const isolatedHome = await mkdtemp(resolve(tmpdir(), "claudex-e2e-corrupt-"));
  const claudexHome = resolve(isolatedHome, ".claudex");
  await mkdir(claudexHome, { recursive: true });
  await writeFile(resolve(claudexHome, "config.json"), "{ bad-json", "utf8");
  await writeFile(resolve(claudexHome, "state.json"), "{ broken", "utf8");

  const env = {
    ...process.env,
    HOME: isolatedHome,
  };

  const { stdout } = await execFileAsync("node", [cliPath, "status"], {
    timeout: 60_000,
    env,
  });
  const payload = JSON.parse(stdout);
  assert.equal(typeof payload.parse_diagnostics.config_error, "string");
  assert.equal(typeof payload.parse_diagnostics.state_error, "string");
});
