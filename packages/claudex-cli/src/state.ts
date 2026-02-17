import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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
    component?: string;
    details?: string;
    stack?: string;
  };
};

export type ClaudexStateReadResult = {
  state: ClaudexState | null;
  parse_error: string | null;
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

export function claudexConfigPath(): string {
  return join(claudexHome(), "config.json");
}

export function claudexLogPath(): string {
  return join(claudexLogsDir(), "claudex.jsonl");
}

export async function ensureClaudexDirs(): Promise<void> {
  await mkdir(claudexHome(), { recursive: true });
  await mkdir(claudexLogsDir(), { recursive: true });
}

export async function readState(): Promise<ClaudexState | null> {
  const result = await readStateWithMeta();
  return result.state;
}

export async function readStateWithMeta(): Promise<ClaudexStateReadResult> {
  try {
    const raw = await readFile(claudexStatePath(), "utf8");
    return {
      state: JSON.parse(raw) as ClaudexState,
      parse_error: null,
    };
  } catch (error) {
    const message = String(error);
    if (message.includes("ENOENT")) {
      return {
        state: null,
        parse_error: null,
      };
    }
    return {
      state: null,
      parse_error: message,
    };
  }
}

export async function writeState(state: ClaudexState): Promise<void> {
  await ensureClaudexDirs();
  const targetPath = claudexStatePath();
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, JSON.stringify(state, null, 2), "utf8");
    await rename(tmpPath, targetPath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}
