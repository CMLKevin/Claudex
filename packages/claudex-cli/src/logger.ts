import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { claudexHome, claudexLogPath, claudexLogsDir } from "./state.js";

type Level = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function parseConsoleLevel(value: string | undefined, fallback: Level): Level {
  if (!value) {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "debug" || normalized === "info" || normalized === "warn" || normalized === "error") {
    return normalized;
  }
  return fallback;
}

function redact(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack ?? "missing-stack",
    };
  }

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

export type CliLoggerOptions = {
  silentConsole?: boolean;
};

export function createCliLogger(component = "claudex", options: CliLoggerOptions = {}): CliLogger {
  const verbose = process.env.CLAUDEX_VERBOSE_LOGS === "1" || process.env.CLAUDEX_DEBUG === "1";
  const silentConsole = options.silentConsole ?? false;
  const defaultConsoleLevel: Level = verbose ? "debug" : "warn";
  const consoleLevel = parseConsoleLevel(process.env.CLAUDEX_CONSOLE_LEVEL, defaultConsoleLevel);
  let ensuredPaths = false;

  function write(level: Level, message: string, data?: Record<string, unknown>): void {
    const redactedData = data ? (redact(data) as Record<string, unknown>) : undefined;
    const event = {
      event_id: randomUUID(),
      ts: new Date().toISOString(),
      pid: process.pid,
      level,
      component,
      message,
      ...(redactedData ? { data: redactedData } : {}),
    };

    try {
      if (!ensuredPaths) {
        mkdirSync(claudexHome(), { recursive: true });
        mkdirSync(claudexLogsDir(), { recursive: true });
        ensuredPaths = true;
      }
      appendFileSync(claudexLogPath(), `${JSON.stringify(event)}\n`, "utf8");
    } catch (error) {
      process.stderr.write(`[${event.ts}] WARN failed writing claudex log: ${String(error)}\n`);
    }

    if (silentConsole) {
      return;
    }
    if (LEVEL_ORDER[level] < LEVEL_ORDER[consoleLevel]) {
      return;
    }
    const suffix = redactedData ? ` ${JSON.stringify(redactedData).slice(0, 1000)}` : "";
    const line = `[${event.ts}] ${level.toUpperCase()} ${message}${suffix}`;
    if (level === "error") {
      process.stderr.write(`${line}\n`);
      return;
    }
    if (level === "warn") {
      process.stderr.write(`${line}\n`);
      return;
    }
    process.stdout.write(`${line}\n`);
  }

  return {
    debug: (message, data) => {
      write("debug", message, data);
    },
    info: (message, data) => {
      write("info", message, data);
    },
    warn: (message, data) => {
      write("warn", message, data);
    },
    error: (message, data) => {
      write("error", message, data);
    },
  };
}
