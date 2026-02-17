import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CodexAdapter, type CapabilityProbeReport } from "@claudex/codex-adapter";
import which from "which";
import type { ClaudexEngine } from "./config.js";
import type { CliLogger } from "./logger.js";

const execFileAsync = promisify(execFile);

export type DoctorReport = {
  ok: boolean;
  claude_path: string | null;
  codex_path: string | null;
  claude_version: string | null;
  codex_version: string | null;
  latest: {
    checked_at: string;
    claude_code_tag: string | null;
    codex_tag: string | null;
    claude_is_latest: boolean | null;
    codex_is_latest: boolean | null;
  };
  probe: CapabilityProbeReport | null;
  diagnostics: string[];
};

export type DoctorRunOptions = {
  engine?: ClaudexEngine;
};

async function getVersion(bin: string, args: string[] = ["--version"]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 20_000 });
    return [stdout, stderr].join("\n").trim() || null;
  } catch {
    return null;
  }
}

async function fetchLatestTag(owner: string, repo: string): Promise<string | null> {
  const endpoint = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
  const retries = 2;

  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(endpoint, {
        signal: controller.signal,
        headers: {
          "accept": "application/vnd.github+json",
        },
      });

      if (!response.ok) {
        const retryable = response.status >= 500 || response.status === 429;
        if (!retryable || attempt > retries) {
          return null;
        }
        continue;
      }

      const payload = (await response.json()) as { tag_name?: unknown };
      return typeof payload.tag_name === "string" ? payload.tag_name : null;
    } catch {
      if (attempt > retries) {
        return null;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return null;
}

function normalizeClaudeTag(version: string | null): string | null {
  if (!version) {
    return null;
  }
  const match = version.match(/(\d+\.\d+\.\d+)/);
  if (!match) {
    return null;
  }
  return `v${match[1]}`;
}

function normalizeCodexTag(version: string | null): string | null {
  if (!version) {
    return null;
  }
  const match = version.match(/(\d+\.\d+\.\d+)/);
  if (!match) {
    return null;
  }
  return `rust-v${match[1]}`;
}

export async function runDoctor(logger: CliLogger, options: DoctorRunOptions = {}): Promise<DoctorReport> {
  const diagnostics: string[] = [];
  const shouldCheckClaude = !options.engine || options.engine === "claude";
  const shouldCheckCodex = !options.engine || options.engine === "codex";

  const claudePath = shouldCheckClaude ? await which("claude").catch(() => null) : null;
  const codexPath = shouldCheckCodex ? await which("codex").catch(() => null) : null;

  const claudeVersion = claudePath ? await getVersion(claudePath) : null;
  const codexVersion = codexPath ? await getVersion(codexPath) : null;
  const latestClaudeTag = shouldCheckClaude ? await fetchLatestTag("anthropics", "claude-code") : null;
  const latestCodexTag = shouldCheckCodex ? await fetchLatestTag("openai", "codex") : null;
  const localClaudeTag = normalizeClaudeTag(claudeVersion);
  const localCodexTag = normalizeCodexTag(codexVersion);
  const claudeIsLatest =
    latestClaudeTag && localClaudeTag ? latestClaudeTag === localClaudeTag : null;
  const codexIsLatest =
    latestCodexTag && localCodexTag ? latestCodexTag === localCodexTag : null;

  if (shouldCheckClaude && !claudePath) {
    diagnostics.push("Claude binary not found in PATH.");
  }
  if (shouldCheckCodex && !codexPath) {
    diagnostics.push("Codex binary not found in PATH.");
  }
  if (claudeIsLatest === false) {
    diagnostics.push(
      `Claude Code is not latest. local=${localClaudeTag ?? "unknown"} latest=${latestClaudeTag ?? "unknown"}`,
    );
  }
  if (codexIsLatest === false) {
    diagnostics.push(
      `Codex CLI is not latest. local=${localCodexTag ?? "unknown"} latest=${latestCodexTag ?? "unknown"}`,
    );
  }

  let probe: CapabilityProbeReport | null = null;
  if (shouldCheckCodex && codexPath) {
    const adapter = new CodexAdapter({
      codexBin: codexPath,
      logger,
    });
    try {
      probe = await adapter.probeCapabilities();
      if (!(probe.auth_ok && probe.model_ok && probe.dynamic_tools_ok && probe.stream_ok)) {
        diagnostics.push("Codex capability probes did not fully pass.");
      }
      if (probe.diagnostics.length > 0) {
        for (const diag of probe.diagnostics) {
          diagnostics.push(`${diag.code}: ${diag.summary}`);
        }
      }
    } catch (error) {
      diagnostics.push(`Codex probe failed: ${String(error)}`);
    } finally {
      await adapter.stop();
    }
  }

  return {
    ok: diagnostics.length === 0,
    claude_path: claudePath,
    codex_path: codexPath,
    claude_version: claudeVersion,
    codex_version: codexVersion,
    latest: {
      checked_at: new Date().toISOString(),
      claude_code_tag: latestClaudeTag,
      codex_tag: latestCodexTag,
      claude_is_latest: claudeIsLatest,
      codex_is_latest: codexIsLatest,
    },
    probe,
    diagnostics,
  };
}
