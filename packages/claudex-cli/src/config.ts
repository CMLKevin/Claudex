import { randomUUID } from "node:crypto";
import { rename, rm, readFile, writeFile } from "node:fs/promises";
import { claudexConfigPath, ensureClaudexDirs } from "./state.js";

export type ClaudexEngine = "claude" | "codex";
export type ClaudexApprovalMode = "never" | "ask" | "always";

export type ClaudexConfig = {
  default_engine: ClaudexEngine;
  approval_mode: ClaudexApprovalMode;
  updated_at: string;
};

export type ClaudexConfigReadResult = {
  config: ClaudexConfig | null;
  parse_error: string | null;
};

function isEngine(value: unknown): value is ClaudexEngine {
  return value === "claude" || value === "codex";
}

function isApprovalMode(value: unknown): value is ClaudexApprovalMode {
  return value === "never" || value === "ask" || value === "always";
}

export async function readConfig(): Promise<ClaudexConfig | null> {
  const result = await readConfigWithMeta();
  return result.config;
}

export async function readConfigWithMeta(): Promise<ClaudexConfigReadResult> {
  try {
    const raw = await readFile(claudexConfigPath(), "utf8");
    const parsed = JSON.parse(raw) as { default_engine?: unknown; approval_mode?: unknown; updated_at?: unknown };
    if (!isEngine(parsed.default_engine)) {
      return {
        config: null,
        parse_error: "Invalid config file: default_engine must be 'claude' or 'codex'.",
      };
    }
    return {
      config: {
        default_engine: parsed.default_engine,
        approval_mode: isApprovalMode(parsed.approval_mode) ? parsed.approval_mode : "never",
        updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : new Date(0).toISOString(),
      },
      parse_error: null,
    };
  } catch (error) {
    const message = String(error);
    if (message.includes("ENOENT")) {
      return {
        config: null,
        parse_error: null,
      };
    }
    return {
      config: null,
      parse_error: message,
    };
  }
}

export async function writeConfig(defaultEngine: ClaudexEngine, approvalMode: ClaudexApprovalMode): Promise<ClaudexConfig> {
  await ensureClaudexDirs();
  const config: ClaudexConfig = {
    default_engine: defaultEngine,
    approval_mode: approvalMode,
    updated_at: new Date().toISOString(),
  };
  const targetPath = claudexConfigPath();
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, JSON.stringify(config, null, 2), "utf8");
    await rename(tmpPath, targetPath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
  return config;
}
