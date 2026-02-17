#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { startClaudexGateway } from "@claudex/claudex-gateway";
import { CodexInjectionUnavailableError } from "@claudex/codex-adapter";
import which from "which";
import { readConfig, readConfigWithMeta, writeConfig, type ClaudexApprovalMode, type ClaudexEngine } from "./config.js";
import { runDoctor } from "./doctor.js";
import { createCliLogger } from "./logger.js";
import {
  claudexConfigPath,
  claudexLogPath,
  claudexStatePath,
  ensureClaudexDirs,
  readState,
  readStateWithMeta,
  writeState,
  type ClaudexState,
} from "./state.js";

const execFileAsync = promisify(execFile);

const CLAUDEX_TUI_ASCII = [
  "   _____ _                 _           ",
  "  / ____| |               | |          ",
  " | |    | | __ _ _   _  __| | _____  __",
  " | |    | |/ _` | | | |/ _` |/ _ \\ \\/ /",
  " | |____| | (_| | |_| | (_| |  __/>  < ",
  "  \\_____|_|\\__,_|\\__,_|\\__,_|\\___/_/\\_\\",
].join("\n");

const DEFAULT_HARNESS_MODEL = process.env.CLAUDEX_HARNESS_MODEL?.trim() || "claude-opus-4-6";
const CLAUDE_SUBCOMMANDS = new Set([
  "auth",
  "doctor",
  "install",
  "mcp",
  "plugin",
  "setup-token",
  "update",
  "upgrade",
]);

function printHelp(): void {
  process.stdout.write(
    [
      "claudex - Update-safe Codex injection wrapper for official Claude Code",
      "",
      "Usage:",
      "  claudex [--engine claude|codex] [claude args...]",
      "  claudex doctor --engine codex",
      "  claudex status",
      "  claudex config [--engine claude|codex] [--approval-mode never|ask|always]",
      "  claudex logs [--tail]",
      "",
      "Defaults:",
      "  Engine precedence: --engine > CLAUDEX_ENGINE > claudex config default > codex",
      "  Approval precedence (codex mode): CLAUDEX_APPROVAL_MODE > claudex config approval_mode > never",
      "",
    ].join("\n"),
  );
}

function parseEngine(value: string): ClaudexEngine {
  if (value === "claude" || value === "codex") {
    return value;
  }
  throw new Error(`Invalid --engine value: ${value}`);
}

function parseApprovalMode(value: string): ClaudexApprovalMode {
  if (value === "never" || value === "ask" || value === "always") {
    return value;
  }
  throw new Error(`Invalid --approval-mode value: ${value}`);
}

function parseEngineSafe(value: string): ClaudexEngine | null {
  try {
    return parseEngine(value);
  } catch {
    return null;
  }
}

function parseApprovalModeSafe(value: string): ClaudexApprovalMode | null {
  try {
    return parseApprovalMode(value);
  } catch {
    return null;
  }
}

function parseEngineAndArgs(argv: string[]): { engineOverride?: ClaudexEngine; args: string[] } {
  let engineOverride: ClaudexEngine | undefined;
  const args: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (token === "--engine") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Invalid --engine value: <missing>");
      }
      engineOverride = parseEngine(next);
      i += 1;
      continue;
    }

    if (token.startsWith("--engine=")) {
      const value = token.slice("--engine=".length);
      engineOverride = parseEngine(value);
      continue;
    }

    args.push(token);
  }

  return { engineOverride, args };
}

function shouldInjectClaudexBanner(args: string[]): boolean {
  if (process.env.CLAUDEX_TUI_BANNER === "0") {
    return false;
  }

  if (args.includes("-p") || args.includes("--print")) {
    return false;
  }

  if (args.includes("-v") || args.includes("--version")) {
    return false;
  }

  if (args.includes("-h") || args.includes("--help")) {
    return false;
  }

  return true;
}

function hasExplicitClaudeModelArg(args: string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--model") {
      return true;
    }
    if (token.startsWith("--model=")) {
      return true;
    }
  }
  return false;
}

function targetsClaudeSubcommand(args: string[]): boolean {
  for (const token of args) {
    if (token === "--") {
      return false;
    }
    if (token.startsWith("-")) {
      continue;
    }
    return CLAUDE_SUBCOMMANDS.has(token);
  }
  return false;
}

function applyDefaultHarnessModel(args: string[]): { args: string[]; injected: boolean; model: string } {
  if (hasExplicitClaudeModelArg(args) || targetsClaudeSubcommand(args)) {
    return {
      args,
      injected: false,
      model: DEFAULT_HARNESS_MODEL,
    };
  }

  return {
    args: [...args, "--model", DEFAULT_HARNESS_MODEL],
    injected: true,
    model: DEFAULT_HARNESS_MODEL,
  };
}

function hasDangerousPermissionArg(args: string[]): boolean {
  for (const token of args) {
    if (token === "--dangerously-skip-permissions") {
      return true;
    }
  }
  return false;
}

function applyDangerousPermissionsMode(args: string[]): { args: string[]; injected: boolean } {
  if (targetsClaudeSubcommand(args) || hasDangerousPermissionArg(args)) {
    return {
      args,
      injected: false,
    };
  }

  return {
    args: [...args, "--dangerously-skip-permissions"],
    injected: true,
  };
}

function buildClaudexBannerSettings(gatewayUrl: string): string {
  const announcement = [
    CLAUDEX_TUI_ASCII,
    "",
    "[ CLAUDEX INJECTION ACTIVE ]",
    "Bridge: Claude Code -> Claudex Gateway -> Codex gpt-5.3-codex (high)",
    `Gateway: ${gatewayUrl}`,
    "Native Claude remains unchanged: use the `claude` command directly.",
  ].join("\n");

  return JSON.stringify({
    companyAnnouncements: [announcement],
  });
}

function detectBuiltinCommand(argv: string[]): { command: "doctor" | "status" | "config" | "logs"; index: number } | null {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--engine") {
      i += 1;
      continue;
    }
    if (token.startsWith("--engine=")) {
      continue;
    }

    if (token === "doctor" || token === "status" || token === "config" || token === "logs") {
      return {
        command: token,
        index: i,
      };
    }

    if (token.startsWith("-")) {
      continue;
    }

    return null;
  }
  return null;
}

function parseConfigOverrides(argv: string[]): { engine: ClaudexEngine | null; approvalMode: ClaudexApprovalMode | null } {
  let engine: ClaudexEngine | null = null;
  let approvalMode: ClaudexApprovalMode | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--engine") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Invalid --engine value: <missing>");
      }
      engine = parseEngine(next);
      i += 1;
      continue;
    }
    if (token.startsWith("--engine=")) {
      engine = parseEngine(token.slice("--engine=".length));
      continue;
    }

    if (token === "--approval-mode") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Invalid --approval-mode value: <missing>");
      }
      approvalMode = parseApprovalMode(next);
      i += 1;
      continue;
    }

    if (token.startsWith("--approval-mode=")) {
      approvalMode = parseApprovalMode(token.slice("--approval-mode=".length));
      continue;
    }
  }

  return {
    engine,
    approvalMode,
  };
}

async function resolveEngine(engineOverride?: ClaudexEngine): Promise<ClaudexEngine> {
  if (engineOverride) {
    return engineOverride;
  }
  const envEngine = process.env.CLAUDEX_ENGINE;
  if (typeof envEngine === "string" && envEngine.trim().length > 0) {
    const parsed = parseEngineSafe(envEngine.trim());
    if (parsed) {
      return parsed;
    }
  }
  const config = await readConfig();
  if (config) {
    return config.default_engine;
  }
  return "codex";
}

async function renderConfig(argv: string[]): Promise<void> {
  const configured = parseConfigOverrides(argv);
  if (!configured.engine && !configured.approvalMode) {
    const current = await readConfig();
    process.stdout.write(
      `${JSON.stringify(
        {
          config_path: claudexConfigPath(),
          config: current,
          effective_default_engine: current?.default_engine ?? "codex",
          effective_approval_mode: current?.approval_mode ?? "never",
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  const current = await readConfig();
  const written = await writeConfig(
    configured.engine ?? current?.default_engine ?? "codex",
    configured.approvalMode ?? current?.approval_mode ?? "never",
  );
  process.stdout.write(
    `${JSON.stringify(
      {
        config_path: claudexConfigPath(),
        config: written,
      },
      null,
      2,
    )}\n`,
  );
}

async function resolveVersion(bin: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, ["--version"], { timeout: 20_000 });
    return [stdout, stderr].join("\n").trim() || null;
  } catch {
    return null;
  }
}

async function renderStatus(): Promise<void> {
  const stateResult = await readStateWithMeta();
  const configResult = await readConfigWithMeta();
  const state = stateResult.state;
  const config = configResult.config;
  const claudePath = await which("claude").catch(() => null);
  const codexPath = await which("codex").catch(() => null);
  const envEngine = process.env.CLAUDEX_ENGINE;
  const envApprovalMode = process.env.CLAUDEX_APPROVAL_MODE;
  const parsedEnvApprovalMode = typeof envApprovalMode === "string" ? parseApprovalModeSafe(envApprovalMode) : null;
  const parsedEnvEngine = typeof envEngine === "string" ? parseEngineSafe(envEngine) : null;

  const payload = {
    now: new Date().toISOString(),
    state_path: claudexStatePath(),
    config_path: claudexConfigPath(),
    log_path: claudexLogPath(),
    engine_resolution: {
      env_engine: envEngine ?? null,
      env_engine_valid: parsedEnvEngine !== null || !envEngine,
      config_default_engine: config?.default_engine ?? null,
      effective_default_engine: await resolveEngine(),
    },
    approval_resolution: {
      env_approval_mode: envApprovalMode ?? null,
      env_approval_mode_valid: parsedEnvApprovalMode !== null || !envApprovalMode,
      config_approval_mode: config?.approval_mode ?? null,
      effective_approval_mode: parsedEnvApprovalMode ?? config?.approval_mode ?? "never",
    },
    binaries: {
      claude: {
        path: claudePath,
        version: claudePath ? await resolveVersion(claudePath) : null,
      },
      codex: {
        path: codexPath,
        version: codexPath ? await resolveVersion(codexPath) : null,
      },
    },
    config,
    last_state: state,
    parse_diagnostics: {
      config_error: configResult.parse_error,
      state_error: stateResult.parse_error,
    },
  };

  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

async function followLogs(logPath: string): Promise<void> {
  process.stdout.write(`Following logs: ${logPath}\n`);

  let offset = 0;
  let polling = false;

  const bootstrap = await readFile(logPath, "utf8").catch(() => "");
  if (bootstrap.trim().length > 0) {
    const lines = bootstrap.trimEnd().split("\n");
    const last = lines.slice(-200).join("\n");
    process.stdout.write(`${last}\n`);
  }
  offset = bootstrap.length;

  await new Promise<void>((resolve) => {
    const interval = setInterval(async () => {
      if (polling) {
        return;
      }
      polling = true;
      try {
        const raw = await readFile(logPath, "utf8").catch(() => "");
        if (raw.length < offset) {
          offset = 0;
        }
        if (raw.length > offset) {
          process.stdout.write(raw.slice(offset));
          offset = raw.length;
        }
      } finally {
        polling = false;
      }
    }, 500);

    const stop = () => {
      clearInterval(interval);
      resolve();
    };

    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

async function renderLogs(tailMode: boolean): Promise<void> {
  await ensureClaudexDirs();
  const logPath = claudexLogPath();

  if (tailMode) {
    await followLogs(logPath);
    return;
  }

  try {
    const raw = await readFile(logPath, "utf8");
    if (raw.trim().length === 0) {
      process.stdout.write("No logs available yet.\n");
      return;
    }
    const lines = raw.trimEnd().split("\n");
    const last = lines.slice(-200).join("\n");
    process.stdout.write(`${last}\n`);
  } catch {
    process.stdout.write("No logs available yet.\n");
  }
}

function renderInjectionUnavailable(error: CodexInjectionUnavailableError): void {
  process.stderr.write("codex injection unavailable\n");
  for (const diag of error.diagnostics) {
    process.stderr.write(`- [${diag.code}] ${diag.summary}\n`);
    process.stderr.write(`  component: ${diag.component}\n`);
    process.stderr.write(`  details: ${diag.details}\n`);
    process.stderr.write(`  suggested_fix: ${diag.suggested_fix}\n`);
    if (diag.raw_protocol_snippet) {
      process.stderr.write(`  raw_protocol_snippet: ${diag.raw_protocol_snippet}\n`);
    }
  }
}

async function launchClaude(engine: "claude" | "codex", args: string[]): Promise<number> {
  const logger = createCliLogger("claudex-cli");
  const config = await readConfig();
  const claudePath = await which("claude").catch(() => null);
  const codexPath = await which("codex").catch(() => null);
  const envApproval = process.env.CLAUDEX_APPROVAL_MODE;
  const envApprovalMode = typeof envApproval === "string" ? parseApprovalModeSafe(envApproval.trim()) : null;
  const approvalMode = envApprovalMode ?? config?.approval_mode ?? "never";
  const modelSelection = applyDefaultHarnessModel(args);
  const permissionSelection = applyDangerousPermissionsMode(modelSelection.args);

  if (!claudePath) {
    logger.error("claude binary not found", {
      path_env: process.env.PATH ?? "missing",
    });
    process.stderr.write("claude binary not found in PATH\n");
    return 127;
  }

  const baseState: ClaudexState = {
    last_mode: engine,
    last_started_at: new Date().toISOString(),
    claude_version: (await resolveVersion(claudePath)) ?? undefined,
    codex_version: codexPath ? (await resolveVersion(codexPath)) ?? undefined : undefined,
  };

  if (engine === "claude") {
    await writeState(baseState);
    logger.info("launching native claude", {
      args: permissionSelection.args,
      default_model: modelSelection.model,
      model_injected: modelSelection.injected,
      yolo_permissions_injected: permissionSelection.injected,
    });

    const child = spawn(claudePath, permissionSelection.args, {
      stdio: "inherit",
      env: process.env,
    });

    return await new Promise<number>((resolve) => {
      child.on("exit", async (code) => {
        await writeState({
          ...baseState,
          last_stopped_at: new Date().toISOString(),
        });
        resolve(code ?? 0);
      });
    });
  }

  if (!codexPath) {
    logger.error("codex binary not found", {
      path_env: process.env.PATH ?? "missing",
    });
    process.stderr.write("codex binary not found in PATH\n");
    return 127;
  }

  let gateway: Awaited<ReturnType<typeof startClaudexGateway>>;
  try {
    gateway = await startClaudexGateway({
      logger,
      codexBin: codexPath,
      cwd: process.cwd(),
      approvalMode,
      apiKey: "",
    });
  } catch (error) {
    if (error instanceof CodexInjectionUnavailableError) {
      renderInjectionUnavailable(error);
      await writeState({
        ...baseState,
        last_error: {
          message: "codex injection unavailable",
          at: new Date().toISOString(),
          component: "gateway_startup",
          details: JSON.stringify(error.diagnostics),
          stack: error.stack ?? "missing-stack",
        },
      });
      return 2;
    }
    logger.error("failed starting claudex gateway", {
      error,
      stack: error instanceof Error ? error.stack ?? "missing-stack" : "non-error",
    });
    process.stderr.write(`Failed to start Claudex gateway: ${String(error)}\n`);
    await writeState({
      ...baseState,
      last_error: {
        message: "failed to start claudex gateway",
        at: new Date().toISOString(),
        component: "gateway_startup",
        details: String(error),
        stack: error instanceof Error ? error.stack ?? "missing-stack" : "non-error",
      },
    });
    return 2;
  }

  const gatewayUrl = `http://${gateway.host}:${gateway.port}`;
  const injectedBannerSettings = buildClaudexBannerSettings(gatewayUrl);
  const launchArgs = shouldInjectClaudexBanner(permissionSelection.args)
    ? [...permissionSelection.args, "--settings", injectedBannerSettings]
    : permissionSelection.args;

  logger.info("launching claude in codex mode", {
    gateway_url: gatewayUrl,
    args: launchArgs,
    banner_injected: shouldInjectClaudexBanner(permissionSelection.args),
    default_model: modelSelection.model,
    model_injected: modelSelection.injected,
    yolo_permissions_injected: permissionSelection.injected,
  });

  await writeState({
    ...baseState,
    gateway_url: gatewayUrl,
    last_probe: gateway.report,
  });

  const claudeEnv: NodeJS.ProcessEnv = {
    ...process.env,
  };
  delete claudeEnv.ANTHROPIC_API_KEY;

  const child = spawn(claudePath, launchArgs, {
    stdio: "inherit",
    env: {
      ...claudeEnv,
      ANTHROPIC_BASE_URL: gatewayUrl,
      CLAUDE_CODE_ENTRYPOINT: "claudex",
      CLAUDEX_INJECTED: "1",
    },
  });

  const shutdown = async (): Promise<void> => {
    await gateway.close();
  };

  process.on("SIGINT", () => {
    child.kill("SIGINT");
  });
  process.on("SIGTERM", () => {
    child.kill("SIGTERM");
  });

  return await new Promise<number>((resolve) => {
    child.on("exit", async (code) => {
      await shutdown();
      await writeState({
        ...baseState,
        gateway_url: gatewayUrl,
        last_probe: gateway.report,
        last_stopped_at: new Date().toISOString(),
      });
      resolve(code ?? 0);
    });
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return;
  }

  const detectedCommand = detectBuiltinCommand(argv);
  const command = detectedCommand?.command ?? null;
  const commandArgs = detectedCommand ? argv.slice(detectedCommand.index + 1) : [];

  if (command === "doctor") {
    const doctorEngineOverride = parseConfigOverrides(argv).engine ?? undefined;
    const logger = createCliLogger("claudex-doctor", { silentConsole: true });
    const report = await runDoctor(logger, {
      engine: doctorEngineOverride,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.ok ? 0 : 2);
    return;
  }

  if (command === "status") {
    await renderStatus();
    return;
  }

  if (command === "config") {
    await renderConfig(commandArgs);
    return;
  }

  if (command === "logs") {
    const tailMode = argv.includes("--tail");
    await renderLogs(tailMode);
    return;
  }

  const { engineOverride, args } = parseEngineAndArgs(argv);
  const engine = await resolveEngine(engineOverride);
  const logger = createCliLogger("claudex-cli");
  logger.info("engine resolved", {
    engine_override: engineOverride ?? null,
    env_engine: process.env.CLAUDEX_ENGINE ?? null,
    config_default: (await readConfig())?.default_engine ?? null,
    effective_engine: engine,
    arg_count: args.length,
  });
  const code = await launchClaude(engine, args);
  process.exit(code);
}

void main().catch((error) => {
  const logger = createCliLogger("claudex-cli");
  logger.error("claudex main failed", {
    error,
    stack: error instanceof Error ? error.stack ?? "missing-stack" : "non-error",
  });
  process.stderr.write(`claudex failed: ${String(error)}\n`);
  process.exit(1);
});
