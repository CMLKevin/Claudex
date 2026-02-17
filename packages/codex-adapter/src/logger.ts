import type { AdapterLogger } from "./types.js";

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
      lower.includes("token")
      || lower.includes("api_key")
      || lower.includes("apikey")
      || lower.includes("authorization")
      || lower.includes("secret")
    ) {
      out[key] = "[REDACTED]";
      continue;
    }
    out[key] = redact(raw);
  }
  return out;
}

export function createStdLogger(prefix = "codex-adapter"): AdapterLogger {
  const verbose = process.env.CLAUDEX_VERBOSE_LOGS === "1" || process.env.CLAUDEX_DEBUG === "1";
  const defaultConsoleLevel: Level = verbose ? "debug" : "warn";
  const consoleLevel = parseConsoleLevel(process.env.CLAUDEX_CONSOLE_LEVEL, defaultConsoleLevel);

  function fmt(level: Level, message: string, data?: Record<string, unknown>): void {
    const envelope = {
      ts: new Date().toISOString(),
      pid: process.pid,
      level,
      component: prefix,
      message,
      ...(data ? { data: redact(data) } : {}),
    };
    const line = JSON.stringify(envelope);
    if (LEVEL_ORDER[level] < LEVEL_ORDER[consoleLevel]) {
      return;
    }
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
    debug: (message, data) => fmt("debug", message, data),
    info: (message, data) => fmt("info", message, data),
    warn: (message, data) => fmt("warn", message, data),
    error: (message, data) => fmt("error", message, data),
  };
}
