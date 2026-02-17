import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ContentLengthMessageParser,
  encodeContentLengthMessage,
  isRpcFailure,
  isRpcRequest,
  isRpcSuccess,
  makeRpcId,
  safeJson,
  type CodexDynamicToolSpec,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type JsonRpcSuccess,
} from "@claudex/protocol-codex";
import { CodexInjectionUnavailableError } from "./errors.js";
import { createStdLogger } from "./logger.js";
import type {
  AdapterApprovalMode,
  AdapterApprovalRequest,
  AdapterApprovalResponse,
  AdapterLogger,
  AdapterSandboxMode,
  AdapterUserInputRequest,
  CapabilityProbeReport,
  CodexAdapterOptions,
  DiagnosticDetail,
  DynamicToolCall,
  DynamicToolResult,
  RunTurnOptions,
  RunTurnResult,
} from "./types.js";

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: NodeJS.Timeout;
  method: string;
};

type ActiveTurn = {
  threadId: string;
  turnId: string;
  text: string;
  capturedToolCalls: DynamicToolCall[];
  rawItems: unknown[];
  onTextDelta?: (delta: string) => void;
  onDynamicToolCall?: (call: DynamicToolCall) => Promise<DynamicToolResult>;
  onRequestUserInput?: (request: AdapterUserInputRequest) => Promise<Record<string, string>>;
  onApprovalRequest?: (request: AdapterApprovalRequest) => Promise<AdapterApprovalResponse | null>;
  defaultUserInputAnswers: Record<string, string>;
  approvalMode: AdapterApprovalMode;
  shouldCaptureToolCall?: (call: DynamicToolCall) => boolean;
  captureToolCalls: boolean;
  maxCapturedToolCalls: number;
  notificationFamily?: "item" | "legacy";
  timeout: NodeJS.Timeout;
  abortCleanup?: () => void;
  listener?: NotificationListener;
  finished: boolean;
  resolve: (value: RunTurnResult) => void;
  reject: (reason: unknown) => void;
};

type NotificationListener = (method: string, params: unknown) => void;

function notificationFamilyForMethod(method: string): "item" | "legacy" | null {
  if (method === "item/agentMessage/delta" || method === "item/completed") {
    return "item";
  }
  if (method === "codex/event/agent_message_delta" || method === "codex/event/item_completed") {
    return "legacy";
  }
  return null;
}

type ResolvedAdapterOptions = Required<
  Pick<
    CodexAdapterOptions,
    | "codexBin"
    | "cwd"
    | "model"
    | "reasoningEffort"
    | "requestTimeoutMs"
    | "maxConcurrentTurns"
    | "approvalMode"
    | "sandboxMode"
    | "defaultUserInputAnswers"
  >
> &
  Omit<
    CodexAdapterOptions,
    | "codexBin"
    | "cwd"
    | "model"
    | "reasoningEffort"
    | "requestTimeoutMs"
    | "maxConcurrentTurns"
    | "approvalMode"
    | "sandboxMode"
    | "defaultUserInputAnswers"
  >;

const DEFAULT_BASE_INSTRUCTIONS = [
  "You are serving as a model backend for Claude Code through a compatibility bridge.",
  "Never fabricate tool outputs, web results, URLs, citations, or current-event facts.",
  "Treat tool output as authoritative: if a tool call fails, is denied, or is unavailable, explicitly say so and ask for permission/tool changes.",
  "If dynamic tools are provided by the client, use those tools when needed.",
  "Do not invoke local shell, apply_patch, or filesystem mutation tools directly.",
  "Return concise, direct answers unless a tool call is required.",
].join("\n");

function redactProtocolValue(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack ?? "missing-stack",
    };
  }
  if (Array.isArray(value)) {
    return value.map(redactProtocolValue);
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  const redacted: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (
      lower.includes("token")
      || lower.includes("secret")
      || lower.includes("authorization")
      || lower.includes("api_key")
      || lower.includes("apikey")
    ) {
      redacted[key] = "[REDACTED]";
      continue;
    }
    redacted[key] = redactProtocolValue(raw);
  }
  return redacted;
}

function parseTurnRefs(params: unknown): { threadId?: string; turnId?: string } {
  const record = (params && typeof params === "object") ? (params as Record<string, unknown>) : {};
  const msg = (record.msg && typeof record.msg === "object") ? (record.msg as Record<string, unknown>) : {};

  const threadIdCandidates = [
    record.threadId,
    record.thread_id,
    msg.threadId,
    msg.thread_id,
  ];
  const turnIdCandidates = [
    record.turnId,
    record.turn_id,
    msg.turnId,
    msg.turn_id,
  ];

  const threadId = threadIdCandidates.find((value) => typeof value === "string");
  const turnId = turnIdCandidates.find((value) => typeof value === "string");
  return {
    threadId: typeof threadId === "string" ? threadId : undefined,
    turnId: typeof turnId === "string" ? turnId : undefined,
  };
}

function normalizeApprovalMode(mode: AdapterApprovalMode | undefined): AdapterApprovalMode {
  return mode ?? "never";
}

function toApprovalPolicy(mode: AdapterApprovalMode): string {
  if (mode === "always") {
    return "always";
  }
  if (mode === "ask") {
    return "on-request";
  }
  return "never";
}

function toThreadSandbox(mode: AdapterSandboxMode): string {
  if (mode === "read-only") {
    return "read-only";
  }
  if (mode === "workspace-write") {
    return "workspace-write";
  }
  return "danger-full-access";
}

function toTurnSandboxPolicy(mode: AdapterSandboxMode, cwd: string): unknown {
  if (mode === "read-only") {
    return {
      type: "readOnly",
    };
  }
  if (mode === "workspace-write") {
    return {
      type: "workspaceWrite",
      writableRoots: [cwd],
    };
  }
  return {
    type: "dangerFullAccess",
  };
}

function jitterDelayMs(attempt: number): number {
  const base = Math.min(1_500, 150 * 2 ** (attempt - 1));
  return base + Math.floor(Math.random() * 120);
}

export class CodexAdapter {
  private readonly options: ResolvedAdapterOptions;

  private readonly logger: AdapterLogger;
  private process?: ChildProcessWithoutNullStreams;
  private parser = new ContentLengthMessageParser();
  private pending = new Map<JsonRpcId, PendingRequest>();
  private listeners = new Set<NotificationListener>();
  private activeTurns = new Map<string, ActiveTurn>();
  private initialized = false;
  private protocolTrace: string[] = [];
  private inFlightTurns = 0;
  private turnSlotWaiters: Array<() => void> = [];
  private lastCodexStderrText?: string;
  private lastCodexStderrAt = 0;
  private shutdownRequested = false;

  constructor(options: CodexAdapterOptions = {}) {
    this.options = {
      codexBin: options.codexBin ?? "codex",
      model: options.model ?? "gpt-5.3-codex",
      reasoningEffort: options.reasoningEffort ?? "high",
      requestTimeoutMs: options.requestTimeoutMs ?? 90_000,
      maxConcurrentTurns: Math.max(1, Math.min(16, options.maxConcurrentTurns ?? 4)),
      approvalMode: normalizeApprovalMode(options.approvalMode),
      sandboxMode: options.sandboxMode ?? "danger-full-access",
      defaultUserInputAnswers: options.defaultUserInputAnswers ?? {},
      appServerArgs: options.appServerArgs,
      cwd: options.cwd ?? process.cwd(),
      logger: options.logger,
    };
    this.logger = options.logger ?? createStdLogger();
  }

  async start(): Promise<void> {
    if (this.process) {
      return;
    }
    this.shutdownRequested = false;

    const args = this.options.appServerArgs ?? [
      "-c",
      `model=\"${this.options.model}\"`,
      "-c",
      `model_reasoning_effort=\"${this.options.reasoningEffort}\"`,
      "app-server",
      "--listen",
      "stdio://",
    ];

    this.logger.info("starting codex app-server", {
      bin: this.options.codexBin,
      args,
      cwd: this.options.cwd,
    });

    this.process = spawn(this.options.codexBin, args, {
      cwd: this.options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    this.process.stdout.on("data", (chunk: Buffer) => {
      try {
        const messages = this.parser.push(chunk);
        for (const message of messages) {
          this.recordProtocolTrace("in", message);
          this.handleMessage(message);
        }
      } catch (error) {
        this.recordProtocolTrace("parse_error", {
          error: String(error),
          chunk_preview: chunk.toString("utf8").slice(0, 800),
        });
        this.logger.error("failed to parse codex protocol message", {
          error: String(error),
          protocol_snippet: this.latestProtocolSnippet(),
        });
        this.failAllActiveTurns(new Error(`Codex parser error: ${String(error)}`));
      }
    });

    this.process.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text.length > 0) {
        const now = Date.now();
        if (this.lastCodexStderrText === text && now - this.lastCodexStderrAt < 10_000) {
          return;
        }
        this.lastCodexStderrText = text;
        this.lastCodexStderrAt = now;

        if (text.includes("state db missing rollout path") || text.includes("state db record_discrepancy")) {
          this.logger.debug("codex app-server stderr", { text });
          return;
        }

        const forceVerboseStderr = process.env.CLAUDEX_LOG_CODEX_STDERR === "1";
        const isErrorLine = /\berror\b/i.test(text);

        if (forceVerboseStderr || isErrorLine) {
          this.logger.warn("codex app-server stderr", { text });
          return;
        }

        this.logger.debug("codex app-server stderr", { text });
      }
    });

    this.process.on("exit", (code, signal) => {
      const expected = this.shutdownRequested;
      this.shutdownRequested = false;
      const cleanExit = code === 0 && (signal === null || signal === undefined);
      if (expected || cleanExit) {
        this.logger.debug("codex app-server exited", { code: code ?? null, signal: signal ?? null });
      } else {
        this.logger.warn("codex app-server exited", { code: code ?? null, signal: signal ?? null });
      }
      this.initialized = false;
      this.process = undefined;

      for (const [id, pending] of this.pending.entries()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`codex app-server exited while waiting for ${String(id)} (${pending.method})`));
        this.pending.delete(id);
      }

      this.failAllActiveTurns(new Error("codex app-server exited during active turn"));
    });

    await this.initialize();
  }

  async stop(): Promise<void> {
    if (!this.process) {
      return;
    }

    this.logger.info("stopping codex app-server");
    this.shutdownRequested = true;
    this.process.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (this.process) {
          this.process.kill("SIGKILL");
        }
        resolve();
      }, 2_000);

      this.process?.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async runTurn(options: RunTurnOptions): Promise<RunTurnResult> {
    let attempt = 0;
    const maxAttempts = 2;

    while (attempt < maxAttempts) {
      attempt += 1;
      try {
        return await this.runTurnOnce(options);
      } catch (error) {
        const recoverable = this.isRecoverableTurnError(error);
        if (!recoverable || attempt >= maxAttempts) {
          throw error;
        }

        this.logger.warn("runTurn failed with recoverable error; restarting codex runtime once", {
          attempt,
          error: String(error),
        });
        await this.restartRuntime("run_turn_recovery");
      }
    }

    throw new Error("Unreachable: runTurn attempts exhausted");
  }

  private async runTurnOnce(options: RunTurnOptions): Promise<RunTurnResult> {
    await this.start();
    const releaseSlot = await this.acquireTurnSlot();

    try {
      const approvalMode = normalizeApprovalMode(options.approvalMode ?? this.options.approvalMode);
      const sandboxMode = options.sandboxMode ?? this.options.sandboxMode;

      const thread = await this.startThread(options.dynamicTools ?? [], approvalMode, sandboxMode);
      const threadId = thread.thread.id as string;

      const turnStarted = (await this.requestWithRetry(
        "turn/start",
        {
          threadId,
          input: [
            {
              type: "text",
              text: options.prompt,
              text_elements: [],
            },
          ],
          cwd: this.options.cwd,
          approvalPolicy: toApprovalPolicy(approvalMode),
          sandboxPolicy: toTurnSandboxPolicy(sandboxMode, this.options.cwd),
          model: this.options.model,
          effort: this.options.reasoningEffort,
          summary: options.summary ?? "auto",
          outputSchema: options.outputSchema ?? null,
          collaborationMode: options.collaborationMode ?? null,
        },
        {
          retries: 1,
          retryOnTimeout: true,
        },
      )) as { turn: { id: string } };

      const turnId = turnStarted.turn.id;

      return await new Promise<RunTurnResult>((resolve, reject) => {
        const timeout = setTimeout(() => {
          this.logger.warn("turn timeout reached; issuing interrupt", {
            thread_id: threadId,
            turn_id: turnId,
          });
          void this.interruptTurn(threadId, turnId, "timeout");
          this.finishTurn(turnId, new Error(`Timed out waiting for turn completion: ${turnId}`));
        }, this.options.requestTimeoutMs);

        let abortCleanup: (() => void) | undefined;
        if (options.abortSignal) {
          const abortHandler = () => {
            this.logger.debug("turn abort signal received", {
              thread_id: threadId,
              turn_id: turnId,
            });
            void this.interruptTurn(threadId, turnId, "abort");
            this.finishTurn(turnId, new Error(`Turn aborted by caller: ${turnId}`));
          };

          if (options.abortSignal.aborted) {
            abortHandler();
            clearTimeout(timeout);
            reject(new Error(`Turn aborted before start: ${turnId}`));
            return;
          }

          options.abortSignal.addEventListener("abort", abortHandler, { once: true });
          abortCleanup = () => options.abortSignal?.removeEventListener("abort", abortHandler);
        }

        const active: ActiveTurn = {
          threadId,
          turnId,
          text: "",
          capturedToolCalls: [],
          rawItems: [],
          onTextDelta: options.onTextDelta,
          onDynamicToolCall: options.onDynamicToolCall,
          onRequestUserInput: options.onRequestUserInput,
          onApprovalRequest: options.onApprovalRequest,
          defaultUserInputAnswers: options.defaultUserInputAnswers ?? this.options.defaultUserInputAnswers,
          approvalMode,
          shouldCaptureToolCall: options.shouldCaptureToolCall,
          captureToolCalls: options.captureToolCalls ?? false,
          maxCapturedToolCalls: options.maxCapturedToolCalls ?? 1,
          timeout,
          abortCleanup,
          finished: false,
          resolve,
          reject,
        };

        this.activeTurns.set(turnId, active);

        const listener: NotificationListener = (method, params) => {
          const current = this.activeTurns.get(turnId);
          if (!current || current.finished) {
            return;
          }

          const refs = parseTurnRefs(params);
          if (refs.turnId && refs.turnId !== current.turnId) {
            return;
          }
          if (refs.threadId && refs.threadId !== current.threadId) {
            return;
          }

          if (!refs.turnId && this.activeTurns.size > 1 && method.startsWith("codex/event/")) {
            return;
          }

          this.handleTurnNotification(current, method, params);

          if (method === "turn/completed") {
            const status = (params as { turn?: { status?: string } }).turn?.status;
            if (status === "failed") {
              const error = (params as { turn?: { error?: unknown } }).turn?.error;
              this.finishTurn(current.turnId, new Error(`Turn failed: ${safeJson(error)}`));
              return;
            }

            this.finishTurn(current.turnId, {
              threadId: current.threadId,
              turnId: current.turnId,
              text: current.text,
              capturedToolCalls: current.capturedToolCalls,
              rawItems: current.rawItems,
            });
          }
        };

        active.listener = listener;
        this.listeners.add(listener);
      });
    } finally {
      releaseSlot();
    }
  }

  async probeCapabilities(): Promise<CapabilityProbeReport> {
    const diagnostics: DiagnosticDetail[] = [];
    let authOk = false;
    let modelOk = false;
    let dynamicToolsOk = false;
    let streamOk = false;
    let supportsV2TurnStart = false;
    let supportsDynamicTools = false;
    let supportsReasoningHigh = false;

    try {
      const auth = await this.readChatgptAuthTokens();
      authOk = Boolean(auth.accessToken && auth.chatgptAccountId);
    } catch (error) {
      diagnostics.push({
        code: "AUTH_READ_FAILED",
        component: "codex-auth",
        summary: "Could not read Codex ChatGPT auth tokens",
        details: String(error),
        suggested_fix: "Run `codex login` and ensure auth mode is chatgpt.",
        raw_protocol_snippet: this.latestProtocolSnippet(),
      });
    }

    try {
      await this.start();
      const modelList = (await this.requestWithRetry(
        "model/list",
        {
          cursor: null,
          limit: 200,
        },
        {
          retries: 2,
          retryOnTimeout: true,
        },
      )) as {
        data: Array<{
          model?: string;
          id?: string;
          supportedReasoningEfforts?: Array<{ reasoningEffort: string }>;
        }>;
      };

      const match = modelList.data.find((m) => m.model === this.options.model || m.id === this.options.model);
      modelOk = Boolean(match);
      supportsReasoningHigh =
        match?.supportedReasoningEfforts?.some((opt) => opt.reasoningEffort === this.options.reasoningEffort) ?? false;

      if (!modelOk) {
        diagnostics.push({
          code: "MODEL_NOT_FOUND",
          component: "model/list",
          summary: `Model ${this.options.model} not present in Codex model/list`,
          details: safeJson(modelList),
          suggested_fix: "Upgrade Codex CLI and verify subscription access to gpt-5.3-codex.",
          raw_protocol_snippet: this.latestProtocolSnippet(),
        });
      }

      if (!supportsReasoningHigh) {
        diagnostics.push({
          code: "REASONING_EFFORT_UNSUPPORTED",
          component: "model/list",
          summary: `Reasoning effort ${this.options.reasoningEffort} not supported for model ${this.options.model}`,
          details: safeJson(match ?? {}),
          suggested_fix: "Use a supported reasoning effort or update Codex CLI.",
          raw_protocol_snippet: this.latestProtocolSnippet(),
        });
      }
    } catch (error) {
      diagnostics.push({
        code: "MODEL_LIST_FAILED",
        component: "codex-protocol",
        summary: "Failed to call model/list",
        details: String(error),
        suggested_fix: "Run `codex --version`, update Codex, and re-run doctor.",
        raw_protocol_snippet: this.latestProtocolSnippet(),
      });
    }

    try {
      const turn = await this.runTurn({
        prompt: "Reply with exactly: stream-ok",
      });
      supportsV2TurnStart = true;
      streamOk = turn.text.toLowerCase().includes("stream-ok");
      if (!streamOk) {
        diagnostics.push({
          code: "STREAM_PROBE_MISMATCH",
          component: "turn/start",
          summary: "Stream probe completed but output did not contain expected marker",
          details: turn.text,
          suggested_fix: "Re-run doctor; if persistent, inspect logs for response-item compatibility issues.",
          raw_protocol_snippet: this.latestProtocolSnippet(),
        });
      }
    } catch (error) {
      diagnostics.push({
        code: "STREAM_PROBE_FAILED",
        component: "turn/start",
        summary: "Failed to run stream probe turn",
        details: String(error),
        suggested_fix: "Ensure codex app-server can start and run a normal turn.",
        raw_protocol_snippet: this.latestProtocolSnippet(),
      });
    }

    try {
      let called = false;
      const toolResult = await this.runTurn({
        prompt:
          "Call the tool named echo_tool exactly once with input {\"value\":\"probe\"}. After receiving tool output, reply with exactly: dynamic-tool-ok probe",
        dynamicTools: [
          {
            name: "echo_tool",
            description: "Echoes input back to the model.",
            inputSchema: {
              type: "object",
              properties: {
                value: { type: "string" },
              },
              required: ["value"],
              additionalProperties: false,
            },
          },
        ],
        onDynamicToolCall: async () => {
          called = true;
          return {
            success: true,
            contentItems: [
              {
                type: "inputText",
                text: "probe",
              },
            ],
          };
        },
      });

      supportsDynamicTools = called;
      dynamicToolsOk = called && toolResult.text.toLowerCase().includes("dynamic-tool-ok probe");

      if (!supportsDynamicTools) {
        diagnostics.push({
          code: "DYNAMIC_TOOL_NOT_CALLED",
          component: "item/tool/call",
          summary: "Dynamic tool probe turn completed without a tool-call request",
          details: toolResult.text,
          suggested_fix: "Protocol may have changed; inspect raw protocol logs and update adapter mapping.",
          raw_protocol_snippet: this.latestProtocolSnippet(),
        });
      } else if (!dynamicToolsOk) {
        diagnostics.push({
          code: "DYNAMIC_TOOL_OUTPUT_MISMATCH",
          component: "item/tool/call",
          summary: "Dynamic tool was called but final text did not confirm successful continuation",
          details: toolResult.text,
          suggested_fix: "Check dynamic tool output shape and tool result mapping.",
          raw_protocol_snippet: this.latestProtocolSnippet(),
        });
      }
    } catch (error) {
      diagnostics.push({
        code: "DYNAMIC_TOOL_PROBE_FAILED",
        component: "item/tool/call",
        summary: "Failed running dynamic tool probe",
        details: String(error),
        suggested_fix: "Verify Codex app-server supports dynamicTools and item/tool/call server requests.",
        raw_protocol_snippet: this.latestProtocolSnippet(),
      });
    }

    return {
      auth_ok: authOk,
      model_ok: modelOk,
      dynamic_tools_ok: dynamicToolsOk,
      stream_ok: streamOk,
      supports_v2_turn_start: supportsV2TurnStart,
      supports_dynamic_tools: supportsDynamicTools,
      supports_reasoning_high: supportsReasoningHigh,
      model_id: this.options.model,
      effort: this.options.reasoningEffort,
      checked_at: new Date().toISOString(),
      diagnostics,
    };
  }

  async ensureHealthyOrThrow(): Promise<CapabilityProbeReport> {
    const report = await this.probeCapabilities();
    const ok = report.auth_ok && report.model_ok && report.dynamic_tools_ok && report.stream_ok;
    if (!ok) {
      throw new CodexInjectionUnavailableError("codex injection unavailable", report.diagnostics);
    }
    return report;
  }

  private async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    await this.request("initialize", {
      clientInfo: {
        name: "claudex",
        title: "Claudex",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
        optOutNotificationMethods: null,
      },
    });

    this.initialized = true;
  }

  private async startThread(
    dynamicTools: CodexDynamicToolSpec[],
    approvalMode: AdapterApprovalMode,
    sandboxMode: AdapterSandboxMode,
  ): Promise<{ thread: { id: string } }> {
    const params: Record<string, unknown> = {
      model: this.options.model,
      modelProvider: null,
      cwd: this.options.cwd,
      approvalPolicy: toApprovalPolicy(approvalMode),
      sandbox: toThreadSandbox(sandboxMode),
      config: null,
      baseInstructions: DEFAULT_BASE_INSTRUCTIONS,
      developerInstructions: null,
      personality: null,
      ephemeral: true,
      dynamicTools: dynamicTools.length > 0 ? dynamicTools : null,
      mockExperimentalField: null,
      experimentalRawEvents: false,
    };

    return (await this.requestWithRetry("thread/start", params, {
      retries: 1,
      retryOnTimeout: true,
    })) as { thread: { id: string } };
  }

  private async request(method: string, params: unknown): Promise<unknown> {
    if (!this.process?.stdin.writable) {
      throw new Error(`Cannot send request; codex app-server stdin is not writable: ${method}`);
    }

    const id = makeRpcId();
    const request: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };

    const payload = encodeContentLengthMessage(request);
    this.recordProtocolTrace("out", request);

    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Timed out waiting for response to ${method}. protocol_snippet=${this.latestProtocolSnippet() ?? "none"}`,
          ),
        );
      }, this.options.requestTimeoutMs);

      this.pending.set(id, {
        resolve,
        reject,
        timer,
        method,
      });
    });

    this.process.stdin.write(payload);
    return await promise;
  }

  private async requestWithRetry(
    method: string,
    params: unknown,
    opts: { retries: number; retryOnTimeout: boolean },
  ): Promise<unknown> {
    let attempt = 0;

    while (true) {
      attempt += 1;
      try {
        return await this.request(method, params);
      } catch (error) {
        const message = String(error);
        const retryable = opts.retryOnTimeout && message.includes("Timed out waiting for response");
        if (!retryable || attempt > opts.retries + 1) {
          throw error;
        }

        const delay = jitterDelayMs(attempt);
        this.logger.warn("retrying codex rpc request after transient failure", {
          method,
          attempt,
          delay_ms: delay,
          error: message,
        });

        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  private handleMessage(message: JsonRpcMessage): void {
    if (isRpcSuccess(message) || isRpcFailure(message)) {
      this.handleRpcResponse(message);
      return;
    }

    if (isRpcRequest(message)) {
      this.handleServerRequest(message).catch((error) => {
        this.recordProtocolTrace("handler_error", {
          method: message.method,
          error: String(error),
        });
        this.logger.error("failed handling server request", {
          method: message.method,
          error: String(error),
          protocol_snippet: this.latestProtocolSnippet(),
        });
      });
      return;
    }

    this.emitNotification(message.method, message.params);
  }

  private handleRpcResponse(
    message: JsonRpcSuccess | { jsonrpc: "2.0"; id: JsonRpcId | null; error: { code: number; message: string; data?: unknown } },
  ): void {
    const pending = this.pending.get(message.id as JsonRpcId);
    if (!pending) {
      return;
    }

    this.pending.delete(message.id as JsonRpcId);
    clearTimeout(pending.timer);

    if (isRpcFailure(message as JsonRpcMessage)) {
      pending.reject(
        new Error(
          `RPC ${pending.method} failed: ${safeJson(
            (message as { jsonrpc: "2.0"; id: JsonRpcId | null; error: { code: number; message: string; data?: unknown } }).error,
          )}`,
        ),
      );
      return;
    }

    pending.resolve((message as JsonRpcSuccess).result);
  }

  private emitNotification(method: string, params: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener(method, params);
      } catch (error) {
        this.logger.error("notification listener failed", {
          method,
          error: String(error),
        });
      }
    }
  }

  private findTurnByParams(params: unknown): ActiveTurn | undefined {
    const refs = parseTurnRefs(params);
    if (refs.turnId) {
      return this.activeTurns.get(refs.turnId);
    }

    if (!refs.threadId) {
      if (this.activeTurns.size === 1) {
        return [...this.activeTurns.values()][0];
      }
      return undefined;
    }

    const candidates = [...this.activeTurns.values()].filter((turn) => turn.threadId === refs.threadId);
    if (candidates.length === 1) {
      return candidates[0];
    }

    return undefined;
  }

  private defaultApprovalDecision(method: AdapterApprovalRequest["method"], approvalMode: AdapterApprovalMode): AdapterApprovalResponse {
    const allow = approvalMode === "always";

    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      return { decision: allow ? "accept" : "decline" };
    }

    return { decision: allow ? "approved" : "denied" };
  }

  private async resolveApprovalResponse(
    request: AdapterApprovalRequest,
    turn: ActiveTurn | undefined,
  ): Promise<AdapterApprovalResponse> {
    if (turn?.onApprovalRequest) {
      const response = await turn.onApprovalRequest(request);
      if (response) {
        return response;
      }
    }

    if (turn?.approvalMode === "ask") {
      this.logger.warn("approval requested in ask mode but no callback configured; denying", {
        method: request.method,
        thread_id: request.threadId ?? null,
        turn_id: request.turnId ?? null,
      });
    }

    return this.defaultApprovalDecision(request.method, turn?.approvalMode ?? this.options.approvalMode);
  }

  private async handleServerRequest(request: JsonRpcRequest): Promise<void> {
    const send = (payload: unknown): void => {
      if (!this.process?.stdin.writable) {
        return;
      }
      this.recordProtocolTrace("out", {
        jsonrpc: "2.0",
        id: request.id,
        result: payload,
      });
      this.process.stdin.write(
        encodeContentLengthMessage({
          jsonrpc: "2.0",
          id: request.id,
          result: payload,
        }),
      );
    };

    const sendError = (code: number, message: string, data?: unknown): void => {
      if (!this.process?.stdin.writable) {
        return;
      }
      this.recordProtocolTrace("out", {
        jsonrpc: "2.0",
        id: request.id,
        error: { code, message, data },
      });
      this.process.stdin.write(
        encodeContentLengthMessage({
          jsonrpc: "2.0",
          id: request.id,
          error: { code, message, data },
        }),
      );
    };

    switch (request.method) {
      case "account/chatgptAuthTokens/refresh": {
        try {
          const auth = await this.readChatgptAuthTokens();
          send(auth);
        } catch (error) {
          sendError(-32001, "Failed to refresh ChatGPT tokens", String(error));
        }
        return;
      }
      case "item/tool/requestUserInput": {
        const turn = this.findTurnByParams(request.params);
        const userInputRequest: AdapterUserInputRequest = {
          method: "item/tool/requestUserInput",
          params: request.params,
          threadId: turn?.threadId,
          turnId: turn?.turnId,
        };

        let answers: Record<string, string> = turn?.defaultUserInputAnswers ?? this.options.defaultUserInputAnswers;
        if (turn?.onRequestUserInput) {
          try {
            answers = await turn.onRequestUserInput(userInputRequest);
          } catch (error) {
            this.logger.warn("requestUserInput callback failed; falling back to defaults", {
              error: String(error),
              turn_id: turn?.turnId ?? null,
            });
          }
        }

        send({ answers });
        return;
      }
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
      case "execCommandApproval":
      case "applyPatchApproval": {
        const turn = this.findTurnByParams(request.params);
        const approvalRequest: AdapterApprovalRequest = {
          method: request.method,
          params: request.params,
          threadId: turn?.threadId,
          turnId: turn?.turnId,
        };

        const response = await this.resolveApprovalResponse(approvalRequest, turn);
        send(response);
        return;
      }
      case "item/tool/call": {
        const params = request.params as {
          threadId: string;
          turnId: string;
          callId: string;
          tool: string;
          arguments: unknown;
        };

        const turn = this.activeTurns.get(params.turnId);
        if (!turn || turn.threadId !== params.threadId) {
          send({ success: false, contentItems: [{ type: "inputText", text: "No active turn." }] });
          return;
        }

        const call: DynamicToolCall = {
          threadId: params.threadId,
          turnId: params.turnId,
          callId: params.callId,
          tool: params.tool,
          arguments: params.arguments,
        };

        turn.rawItems.push({ type: "dynamic_tool_call_request", call });

        const shouldCapture =
          turn.captureToolCalls
          && (turn.shouldCaptureToolCall ? turn.shouldCaptureToolCall(call) : true);

        if (shouldCapture) {
          turn.capturedToolCalls.push(call);
        }

        let response: DynamicToolResult;
        if (turn.onDynamicToolCall) {
          response = await turn.onDynamicToolCall(call);
        } else {
          response = {
            success: false,
            contentItems: [
              {
                type: "inputText",
                text: "Dynamic tool handler not configured in Claudex adapter.",
              },
            ],
          };
        }

        send(response);

        if (shouldCapture && turn.capturedToolCalls.length >= turn.maxCapturedToolCalls) {
          void this.interruptTurn(turn.threadId, turn.turnId, "capture-limit");
        }

        return;
      }
      default: {
        this.logger.warn("unhandled server request", {
          method: request.method,
          params: request.params as Record<string, unknown>,
        });
        sendError(-32601, `Unhandled method ${request.method}`);
      }
    }
  }

  private handleTurnNotification(active: ActiveTurn, method: string, params: unknown): void {
    const family = notificationFamilyForMethod(method);
    if (family) {
      if (!active.notificationFamily) {
        active.notificationFamily = family;
      } else if (active.notificationFamily !== family) {
        return;
      }
    }

    if (method === "item/agentMessage/delta") {
      const payload = params as { threadId?: string; turnId?: string; delta?: string };
      if (payload.threadId === active.threadId && payload.turnId === active.turnId && typeof payload.delta === "string") {
        active.text += payload.delta;
        active.onTextDelta?.(payload.delta);
      }
      return;
    }

    if (method === "item/completed") {
      const payload = params as {
        threadId?: string;
        turnId?: string;
        item?: {
          type?: string;
          text?: string;
        };
      };

      if (payload.threadId !== active.threadId || payload.turnId !== active.turnId) {
        return;
      }

      active.rawItems.push(payload.item ?? {});
      if (payload.item?.type === "agentMessage" && typeof payload.item.text === "string") {
        active.text = payload.item.text;
      }
      return;
    }

    if (method === "codex/event/agent_message_delta") {
      const payload = params as { msg?: { delta?: string } };
      const delta = payload.msg?.delta;
      if (typeof delta === "string") {
        active.text += delta;
        active.onTextDelta?.(delta);
      }
      return;
    }

    if (method === "codex/event/item_completed") {
      const payload = params as {
        msg?: {
          item?: {
            type?: string;
            content?: Array<{ text?: string }>;
          };
        };
      };

      const item = payload.msg?.item;
      if (item?.type === "AgentMessage" && Array.isArray(item.content)) {
        const text = item.content.map((v) => v.text ?? "").join("");
        if (text.trim().length > 0) {
          active.text = text;
        }
      }
    }
  }

  private async readChatgptAuthTokens(): Promise<{
    accessToken: string;
    chatgptAccountId: string;
    chatgptPlanType: string | null;
  }> {
    const authPath = join(homedir(), ".codex", "auth.json");
    const raw = await readFile(authPath, "utf8");
    const parsed = JSON.parse(raw) as {
      auth_mode?: string;
      tokens?: {
        access_token?: string | { value?: string };
        account_id?: string | { value?: string };
      };
    };

    if (parsed.auth_mode !== "chatgpt") {
      throw new Error(`Expected auth_mode=chatgpt, received ${parsed.auth_mode ?? "missing"}`);
    }

    const accessToken =
      typeof parsed.tokens?.access_token === "string"
        ? parsed.tokens.access_token
        : parsed.tokens?.access_token?.value;
    const chatgptAccountId =
      typeof parsed.tokens?.account_id === "string" ? parsed.tokens.account_id : parsed.tokens?.account_id?.value;

    if (!accessToken || !chatgptAccountId) {
      throw new Error("Missing access_token/account_id in ~/.codex/auth.json");
    }

    return {
      accessToken,
      chatgptAccountId,
      chatgptPlanType: null,
    };
  }

  private recordProtocolTrace(direction: "in" | "out" | "parse_error" | "handler_error", payload: unknown): void {
    const entry = {
      ts: new Date().toISOString(),
      direction,
      payload: redactProtocolValue(payload),
    };
    this.protocolTrace.push(safeJson(entry));
    if (this.protocolTrace.length > 120) {
      this.protocolTrace.splice(0, this.protocolTrace.length - 120);
    }
  }

  private latestProtocolSnippet(): string | undefined {
    if (this.protocolTrace.length === 0) {
      return undefined;
    }
    return this.protocolTrace.slice(-12).join("\n");
  }

  private async acquireTurnSlot(): Promise<() => void> {
    if (this.inFlightTurns < this.options.maxConcurrentTurns) {
      this.inFlightTurns += 1;
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        this.releaseTurnSlot();
      };
    }

    await new Promise<void>((resolve) => {
      this.turnSlotWaiters.push(resolve);
    });

    this.inFlightTurns += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.releaseTurnSlot();
    };
  }

  private releaseTurnSlot(): void {
    this.inFlightTurns = Math.max(0, this.inFlightTurns - 1);
    const next = this.turnSlotWaiters.shift();
    if (next) {
      next();
    }
  }

  private isRecoverableTurnError(error: unknown): boolean {
    const message = String(error);
    return (
      message.includes("Timed out waiting for turn completion")
      || message.includes("codex app-server exited during active turn")
      || message.includes("Cannot send request; codex app-server stdin is not writable")
    );
  }

  private async restartRuntime(reason: string): Promise<void> {
    this.logger.warn("restarting codex runtime", { reason });
    await this.stop().catch((error) => {
      this.logger.warn("failed stopping codex runtime during restart", {
        reason,
        error: String(error),
      });
    });
    await this.start();
  }

  private async interruptTurn(threadId: string, turnId: string, reason: string): Promise<void> {
    try {
      await this.requestWithRetry(
        "turn/interrupt",
        {
          threadId,
          turnId,
          reason,
        },
        {
          retries: 0,
          retryOnTimeout: false,
        },
      );
    } catch (error) {
      const details = {
        thread_id: threadId,
        turn_id: turnId,
        reason,
        error: String(error),
      };
      if (reason === "abort") {
        this.logger.debug("turn/interrupt failed", details);
      } else {
        this.logger.warn("turn/interrupt failed", details);
      }
    }
  }

  private finishTurn(turnId: string, resultOrError: RunTurnResult | Error): void {
    const active = this.activeTurns.get(turnId);
    if (!active || active.finished) {
      return;
    }

    active.finished = true;
    clearTimeout(active.timeout);
    active.abortCleanup?.();
    if (active.listener) {
      this.listeners.delete(active.listener);
    }
    this.activeTurns.delete(turnId);

    if (resultOrError instanceof Error) {
      active.reject(resultOrError);
      return;
    }

    active.resolve(resultOrError);
  }

  private failAllActiveTurns(error: Error): void {
    const turnIds = [...this.activeTurns.keys()];
    for (const turnId of turnIds) {
      this.finishTurn(turnId, error);
    }
  }
}
