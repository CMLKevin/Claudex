import type { AdapterLogger } from "./types.js";

export function createStdLogger(prefix = "codex-adapter"): AdapterLogger {
  function fmt(level: string, message: string, data?: Record<string, unknown>): void {
    const envelope = {
      ts: new Date().toISOString(),
      level,
      component: prefix,
      message,
      ...(data ? { data } : {}),
    };
    const line = JSON.stringify(envelope);
    if (level === "error") {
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
