import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CapabilityProbeReport } from "@claudex/codex-adapter";

export type ClaudexState = {
  last_mode: "claude" | "codex";
  last_started_at: string;
  last_stopped_at?: string;
  gateway_url?: string;
  claude_version?: string;
  codex_version?: string;
  last_probe?: CapabilityProbeReport;
  last_error?: {
    message: string;
    at: string;
  };
};

export function claudexHome(): string {
  return join(homedir(), ".claudex");
}

export function claudexLogsDir(): string {
  return join(claudexHome(), "logs");
}

export function claudexStatePath(): string {
  return join(claudexHome(), "state.json");
}

export function claudexLogPath(): string {
  return join(claudexLogsDir(), "claudex.jsonl");
}

export async function ensureClaudexDirs(): Promise<void> {
  await mkdir(claudexHome(), { recursive: true });
  await mkdir(claudexLogsDir(), { recursive: true });
}

export async function readState(): Promise<ClaudexState | null> {
  try {
    const raw = await readFile(claudexStatePath(), "utf8");
    return JSON.parse(raw) as ClaudexState;
  } catch {
    return null;
  }
}

export async function writeState(state: ClaudexState): Promise<void> {
  await ensureClaudexDirs();
  await writeFile(claudexStatePath(), JSON.stringify(state, null, 2));
}
