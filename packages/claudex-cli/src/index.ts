#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { startClaudexGateway } from "@claudex/claudex-gateway";
import { CodexInjectionUnavailableError } from "@claudex/codex-adapter";
import which from "which";
import { runDoctor } from "./doctor.js";
import { createCliLogger } from "./logger.js";
import {
  claudexLogPath,
  claudexStatePath,
  ensureClaudexDirs,
  readState,
  writeState,
  type ClaudexState,
} from "./state.js";

const execFileAsync = promisify(execFile);

function printHelp(): void {
  process.stdout.write(
    [
      "claudex - Update-safe Codex injection wrapper for official Claude Code",
      "",
      "Usage:",
      "  claudex [--engine claude|codex] [claude args...]",
      "  claudex doctor --engine codex",
      "  claudex status",
      "  claudex logs [--tail]",
      "",
      "Defaults:",
      "  Engine defaults to native Claude.",
      "",
    ].join("\n"),
  );
}

function parseEngineAndArgs(argv: string[]): { engine: "claude" | "codex"; args: string[] } {
  let engine: "claude" | "codex" = "claude";
  const args: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (token === "--engine") {
      const next = argv[i + 1];
      if (next === "codex" || next === "claude") {
        engine = next;
        i += 1;
        continue;
      }
      throw new Error(`Invalid --engine value: ${next ?? "<missing>"}`);
    }

    if (token.startsWith("--engine=")) {
      const value = token.slice("--engine=".length);
      if (value === "codex" || value === "claude") {
        engine = value;
        continue;
      }
      throw new Error(`Invalid --engine value: ${value}`);
    }

    args.push(token);
  }

  return { engine, args };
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
  const state = await readState();
  const claudePath = await which("claude").catch(() => null);
  const codexPath = await which("codex").catch(() => null);

  const payload = {
    now: new Date().toISOString(),
    state_path: claudexStatePath(),
    log_path: claudexLogPath(),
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
    last_state: state,
  };

  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

async function renderLogs(tailMode: boolean): Promise<void> {
  await ensureClaudexDirs();
  const logPath = claudexLogPath();

  if (tailMode) {
    const tail = spawn("tail", ["-f", logPath], {
      stdio: "inherit",
    });

    tail.on("exit", (code) => {
      process.exit(code ?? 0);
    });
    return;
  }

  try {
    const raw = await readFile(logPath, "utf8");
    const lines = raw.trim().split("\n");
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
  const claudePath = await which("claude").catch(() => null);
  const codexPath = await which("codex").catch(() => null);

  if (!claudePath) {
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
    logger.info("launching native claude", { args });

    const child = spawn(claudePath, args, {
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
    process.stderr.write("codex binary not found in PATH\n");
    return 127;
  }

  let gateway: Awaited<ReturnType<typeof startClaudexGateway>>;
  try {
    gateway = await startClaudexGateway({
      logger,
      codexBin: codexPath,
      cwd: process.cwd(),
    });
  } catch (error) {
    if (error instanceof CodexInjectionUnavailableError) {
      renderInjectionUnavailable(error);
      await writeState({
        ...baseState,
        last_error: {
          message: "codex injection unavailable",
          at: new Date().toISOString(),
        },
      });
      return 2;
    }
    process.stderr.write(`Failed to start Claudex gateway: ${String(error)}\n`);
    return 2;
  }

  const gatewayUrl = `http://${gateway.host}:${gateway.port}`;
  logger.info("launching claude in codex mode", {
    gateway_url: gatewayUrl,
    args,
  });

  await writeState({
    ...baseState,
    gateway_url: gatewayUrl,
    last_probe: gateway.report,
  });

  const child = spawn(claudePath, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      ANTHROPIC_BASE_URL: gatewayUrl,
      ANTHROPIC_API_KEY: gateway.apiKey,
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

  const command = argv[0];

  if (command === "doctor") {
    const logger = createCliLogger("claudex-doctor");
    const report = await runDoctor(logger);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.ok ? 0 : 2);
    return;
  }

  if (command === "status") {
    await renderStatus();
    return;
  }

  if (command === "logs") {
    const tailMode = argv.includes("--tail");
    await renderLogs(tailMode);
    return;
  }

  const { engine, args } = parseEngineAndArgs(argv);
  const code = await launchClaude(engine, args);
  process.exit(code);
}

void main().catch((error) => {
  process.stderr.write(`claudex failed: ${String(error)}\n`);
  process.exit(1);
});
