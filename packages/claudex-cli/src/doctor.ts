import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CodexAdapter, type CapabilityProbeReport } from "@claudex/codex-adapter";
import which from "which";
import type { CliLogger } from "./logger.js";

const execFileAsync = promisify(execFile);

export type DoctorReport = {
  ok: boolean;
  claude_path: string | null;
  codex_path: string | null;
  claude_version: string | null;
  codex_version: string | null;
  probe: CapabilityProbeReport | null;
  diagnostics: string[];
};

async function getVersion(bin: string, args: string[] = ["--version"]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 20_000 });
    return [stdout, stderr].join("\n").trim() || null;
  } catch {
    return null;
  }
}

export async function runDoctor(logger: CliLogger): Promise<DoctorReport> {
  const diagnostics: string[] = [];

  const claudePath = await which("claude").catch(() => null);
  const codexPath = await which("codex").catch(() => null);

  const claudeVersion = claudePath ? await getVersion(claudePath) : null;
  const codexVersion = codexPath ? await getVersion(codexPath) : null;

  if (!claudePath) {
    diagnostics.push("Claude binary not found in PATH.");
  }
  if (!codexPath) {
    diagnostics.push("Codex binary not found in PATH.");
  }

  let probe: CapabilityProbeReport | null = null;
  if (codexPath) {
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
    probe,
    diagnostics,
  };
}
