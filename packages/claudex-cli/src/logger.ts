import { appendFile } from "node:fs/promises";
import { claudexLogPath, ensureClaudexDirs } from "./state.js";

type Level = "debug" | "info" | "warn" | "error";

function redact(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redact);
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (
      lower.includes("token") ||
      lower.includes("api_key") ||
      lower.includes("apikey") ||
      lower.includes("authorization") ||
      lower.includes("secret")
    ) {
      out[key] = "[REDACTED]";
      continue;
    }
    out[key] = redact(raw);
  }
  return out;
}

export type CliLogger = {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
};

export function createCliLogger(component = "claudex"): CliLogger {
  async function write(level: Level, message: string, data?: Record<string, unknown>): Promise<void> {
    const redactedData = data ? (redact(data) as Record<string, unknown>) : undefined;
    const event = {
      ts: new Date().toISOString(),
      level,
      component,
      message,
      ...(redactedData ? { data: redactedData } : {}),
    };

    await ensureClaudexDirs();
    await appendFile(claudexLogPath(), `${JSON.stringify(event)}\n`);

    const suffix = redactedData ? ` ${JSON.stringify(redactedData).slice(0, 400)}` : "";
    const line = `[${event.ts}] ${level.toUpperCase()} ${message}${suffix}`;
    if (level === "debug") {
      return;
    }
    if (level === "error") {
      process.stderr.write(`${line}\n`);
      return;
    }
    process.stdout.write(`${line}\n`);
  }

  return {
    debug: (message, data) => {
      void write("debug", message, data);
    },
    info: (message, data) => {
      void write("info", message, data);
    },
    warn: (message, data) => {
      void write("warn", message, data);
    },
    error: (message, data) => {
      void write("error", message, data);
    },
  };
}
