import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { normalizeWebSearchInput, renderWebSearchResultText, runWebSearch } from "./web-search.js";

const execFileAsync = promisify(execFile);

export type ServerToolLogger = {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
};

export type ServerToolExecutionContext = {
  requestId: string;
  callId: string;
  logger: ServerToolLogger;
  usageByTool: Map<string, number>;
  cwd: string;
  approvalMode: "never" | "ask" | "always";
};

export type ServerToolExecutionResult = {
  success: boolean;
  text: string;
};

type WebFetchInput = {
  url: string;
  maxChars: number;
};

type BashInput = {
  command: string;
  timeoutMs: number;
};

type TextEditorCommand = "view" | "create" | "str_replace" | "insert";

type TextEditorInput = {
  command: TextEditorCommand;
  path: string;
  fileText: string;
  oldStr: string;
  newStr: string;
  replaceAll: boolean;
  insertLine: number;
  startLine: number;
  endLine: number;
};

function stripHtml(text: string): string {
  return text.replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeWebFetchInput(input: unknown): WebFetchInput {
  const record = (input && typeof input === "object") ? (input as Record<string, unknown>) : {};
  const urlRaw = record.url;
  const maxCharsRaw = record.max_chars ?? record.maxChars ?? 6000;
  const maxChars = Number.isFinite(maxCharsRaw) ? Math.max(500, Math.min(20_000, Number(maxCharsRaw))) : 6000;
  const url = typeof urlRaw === "string" ? urlRaw.trim() : "";
  return {
    url,
    maxChars,
  };
}

function normalizeBashInput(input: unknown): BashInput {
  const record = (input && typeof input === "object") ? (input as Record<string, unknown>) : {};
  const commandCandidate = record.command ?? record.cmd ?? record.input;
  const timeoutRaw = record.timeout_ms ?? record.timeoutMs ?? 15_000;
  const timeoutMs = Number.isFinite(timeoutRaw) ? Math.max(500, Math.min(60_000, Number(timeoutRaw))) : 15_000;
  return {
    command: typeof commandCandidate === "string" ? commandCandidate.trim() : "",
    timeoutMs,
  };
}

function normalizeTextEditorInput(input: unknown): TextEditorInput {
  const record = (input && typeof input === "object") ? (input as Record<string, unknown>) : {};
  const commandRaw = record.command;
  const command: TextEditorCommand =
    commandRaw === "view" || commandRaw === "create" || commandRaw === "str_replace" || commandRaw === "insert"
      ? commandRaw
      : "view";

  const insertLineRaw = record.insert_line ?? record.insertLine ?? 1;
  const startLineRaw = record.start_line ?? record.startLine ?? 1;
  const endLineRaw = record.end_line ?? record.endLine ?? 200;

  return {
    command,
    path: typeof record.path === "string" ? record.path.trim() : "",
    fileText: typeof record.file_text === "string" ? record.file_text : (typeof record.fileText === "string" ? record.fileText : ""),
    oldStr: typeof record.old_str === "string" ? record.old_str : (typeof record.oldStr === "string" ? record.oldStr : ""),
    newStr: typeof record.new_str === "string" ? record.new_str : (typeof record.newStr === "string" ? record.newStr : ""),
    replaceAll: Boolean(record.replace_all ?? record.replaceAll),
    insertLine: Number.isFinite(insertLineRaw) ? Math.max(1, Math.floor(Number(insertLineRaw))) : 1,
    startLine: Number.isFinite(startLineRaw) ? Math.max(1, Math.floor(Number(startLineRaw))) : 1,
    endLine: Number.isFinite(endLineRaw) ? Math.max(1, Math.floor(Number(endLineRaw))) : 200,
  };
}

function incrementUsage(key: string, usageByTool: Map<string, number>): number {
  const next = (usageByTool.get(key) ?? 0) + 1;
  usageByTool.set(key, next);
  return next;
}

function denyByApprovalMode(toolType: string, ctx: ServerToolExecutionContext): ServerToolExecutionResult {
  if (ctx.approvalMode === "always") {
    return {
      success: true,
      text: "",
    };
  }

  return {
    success: false,
    text: `${toolType} execution blocked by approval_mode=${ctx.approvalMode}; set approval mode to always to allow this server tool.`,
  };
}

function resolvePathInCwd(rawPath: string, cwd: string): string {
  const absolute = resolve(cwd, rawPath);
  const rel = relative(cwd, absolute);
  if (rel.startsWith("..") || rel.includes(`..${process.platform === "win32" ? "\\" : "/"}`)) {
    throw new Error(`path escapes cwd: ${rawPath}`);
  }
  return absolute;
}

async function executeBash(callArguments: unknown, ctx: ServerToolExecutionContext): Promise<ServerToolExecutionResult> {
  const approval = denyByApprovalMode("bash", ctx);
  if (!approval.success) {
    return approval;
  }

  const normalized = normalizeBashInput(callArguments);
  if (normalized.command.length === 0) {
    return {
      success: false,
      text: "bash execution failed: missing command",
    };
  }

  try {
    const result = await execFileAsync("bash", ["-lc", normalized.command], {
      cwd: ctx.cwd,
      timeout: normalized.timeoutMs,
      maxBuffer: 1024 * 1024,
    });

    return {
      success: true,
      text: [
        "bash execution succeeded",
        `command: ${normalized.command}`,
        `stdout: ${result.stdout.trim() || "(empty)"}`,
        `stderr: ${result.stderr.trim() || "(empty)"}`,
      ].join("\n"),
    };
  } catch (error) {
    const asError = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      success: false,
      text: [
        "bash execution failed",
        `command: ${normalized.command}`,
        `error: ${asError.message ?? String(error)}`,
        `exit: ${asError.code ?? "unknown"}`,
        `stdout: ${(asError.stdout ?? "").trim() || "(empty)"}`,
        `stderr: ${(asError.stderr ?? "").trim() || "(empty)"}`,
      ].join("\n"),
    };
  }
}

function renderViewWithLines(content: string, startLine: number, endLine: number): string {
  const lines = content.split("\n");
  const start = Math.max(1, startLine);
  const end = Math.max(start, endLine);
  const selected = lines.slice(start - 1, end);
  return selected.map((line, index) => `${start + index}: ${line}`).join("\n");
}

async function executeTextEditor(callArguments: unknown, ctx: ServerToolExecutionContext): Promise<ServerToolExecutionResult> {
  const normalized = normalizeTextEditorInput(callArguments);
  if (normalized.path.length === 0) {
    return {
      success: false,
      text: "text_editor execution failed: missing path",
    };
  }

  const absolutePath = resolvePathInCwd(normalized.path, ctx.cwd);

  if (normalized.command === "view") {
    try {
      const content = await readFile(absolutePath, "utf8");
      const rendered = renderViewWithLines(content, normalized.startLine, normalized.endLine);
      return {
        success: true,
        text: [
          `text_editor view: ${normalized.path}`,
          rendered || "(empty)",
        ].join("\n"),
      };
    } catch (error) {
      return {
        success: false,
        text: `text_editor view failed: ${String(error)}`,
      };
    }
  }

  const approval = denyByApprovalMode("text_editor", ctx);
  if (!approval.success) {
    return approval;
  }

  if (normalized.command === "create") {
    try {
      await mkdir(dirname(absolutePath), { recursive: true });
      await writeFile(absolutePath, normalized.fileText, "utf8");
      return {
        success: true,
        text: `text_editor create succeeded: ${normalized.path}`,
      };
    } catch (error) {
      return {
        success: false,
        text: `text_editor create failed: ${String(error)}`,
      };
    }
  }

  if (normalized.command === "str_replace") {
    try {
      const content = await readFile(absolutePath, "utf8");
      if (normalized.oldStr.length === 0) {
        return {
          success: false,
          text: "text_editor str_replace failed: missing old_str",
        };
      }

      const occurrences = content.split(normalized.oldStr).length - 1;
      if (occurrences === 0) {
        return {
          success: false,
          text: "text_editor str_replace failed: old_str not found",
        };
      }

      if (!normalized.replaceAll && occurrences > 1) {
        return {
          success: false,
          text: "text_editor str_replace failed: old_str appears multiple times; set replace_all=true",
        };
      }

      const next = normalized.replaceAll
        ? content.split(normalized.oldStr).join(normalized.newStr)
        : content.replace(normalized.oldStr, normalized.newStr);

      await writeFile(absolutePath, next, "utf8");
      return {
        success: true,
        text: `text_editor str_replace succeeded: ${normalized.path}`,
      };
    } catch (error) {
      return {
        success: false,
        text: `text_editor str_replace failed: ${String(error)}`,
      };
    }
  }

  if (normalized.command === "insert") {
    try {
      const fileExists = await stat(absolutePath).then(() => true).catch(() => false);
      const content = fileExists ? await readFile(absolutePath, "utf8") : "";
      const lines = content.split("\n");
      const index = Math.max(0, Math.min(lines.length, normalized.insertLine - 1));
      lines.splice(index, 0, normalized.newStr);
      await writeFile(absolutePath, lines.join("\n"), "utf8");
      return {
        success: true,
        text: `text_editor insert succeeded: ${normalized.path}:${normalized.insertLine}`,
      };
    } catch (error) {
      return {
        success: false,
        text: `text_editor insert failed: ${String(error)}`,
      };
    }
  }

  return {
    success: false,
    text: `text_editor execution failed: unsupported command ${normalized.command}`,
  };
}

export async function executeServerTool(
  serverType: string,
  callArguments: unknown,
  ctx: ServerToolExecutionContext,
): Promise<ServerToolExecutionResult> {
  if (serverType.startsWith("web_search")) {
    const normalized = normalizeWebSearchInput(callArguments);
    const useCount = incrementUsage(serverType, ctx.usageByTool);

    try {
      const results = await runWebSearch(normalized, {
        timeoutMs: 12_000,
        retries: 2,
        retryBaseDelayMs: 250,
      });

      ctx.logger.info("server web_search executed", {
        request_id: ctx.requestId,
        call_id: ctx.callId,
        query: normalized.query,
        result_count: results.length,
        use_count: useCount,
      });

      return {
        success: true,
        text: renderWebSearchResultText(normalized.query, results),
      };
    } catch (error) {
      return {
        success: false,
        text: `web_search execution failed: ${String(error)}`,
      };
    }
  }

  if (serverType.startsWith("web_fetch")) {
    const normalized = normalizeWebFetchInput(callArguments);
    if (normalized.url.length === 0) {
      return {
        success: false,
        text: "web_fetch execution failed: missing url",
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);

    try {
      const response = await fetch(normalized.url, {
        signal: controller.signal,
        headers: {
          "user-agent": "claudex-gateway/0.1.0",
          accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5",
        },
      });

      if (!response.ok) {
        return {
          success: false,
          text: `web_fetch execution failed: upstream ${response.status} ${response.statusText}`,
        };
      }

      const body = await response.text();
      const rendered = stripHtml(body).slice(0, normalized.maxChars);
      const type = response.headers.get("content-type") ?? "unknown";

      return {
        success: true,
        text: [
          `web_fetch result: ${normalized.url}`,
          `content_type: ${type}`,
          `content_preview: ${rendered || "(empty)"}`,
        ].join("\n"),
      };
    } catch (error) {
      return {
        success: false,
        text: `web_fetch execution failed: ${String(error)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (serverType.startsWith("bash")) {
    return await executeBash(callArguments, ctx);
  }

  if (serverType.startsWith("text_editor") || serverType.startsWith("str_replace_editor")) {
    return await executeTextEditor(callArguments, ctx);
  }

  return {
    success: false,
    text: `Unsupported server tool type: ${serverType}`,
  };
}
