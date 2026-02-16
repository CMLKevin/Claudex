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
  AdapterLogger,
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
  capturedToolCall?: DynamicToolCall;
  rawItems: unknown[];
  onTextDelta?: (delta: string) => void;
  onDynamicToolCall?: (call: DynamicToolCall) => Promise<DynamicToolResult>;
  captureFirstToolCall: boolean;
  finished: boolean;
  resolve: (value: RunTurnResult) => void;
  reject: (reason: unknown) => void;
};

type NotificationListener = (method: string, params: unknown) => void;

const DEFAULT_BASE_INSTRUCTIONS = [
  "You are serving as a model backend for Claude Code through a compatibility bridge.",
  "If dynamic tools are provided by the client, use those tools when needed.",
  "Do not invoke local shell, apply_patch, or filesystem mutation tools directly.",
  "Return concise, direct answers unless a tool call is required.",
].join("\n");

export class CodexAdapter {
  private readonly options: Required<Pick<CodexAdapterOptions, "codexBin" | "model" | "reasoningEffort" | "requestTimeoutMs">> &
    Omit<CodexAdapterOptions, "codexBin" | "model" | "reasoningEffort" | "requestTimeoutMs">;

  private readonly logger: AdapterLogger;
  private process?: ChildProcessWithoutNullStreams;
  private parser = new ContentLengthMessageParser();
  private pending = new Map<JsonRpcId, PendingRequest>();
  private listeners = new Set<NotificationListener>();
  private activeTurn?: ActiveTurn;
  private turnQueue: Promise<void> = Promise.resolve();
  private initialized = false;

  constructor(options: CodexAdapterOptions = {}) {
    this.options = {
      codexBin: options.codexBin ?? "codex",
      model: options.model ?? "gpt-5.3-codex",
      reasoningEffort: options.reasoningEffort ?? "high",
      requestTimeoutMs: options.requestTimeoutMs ?? 90_000,
      cwd: options.cwd ?? process.cwd(),
      logger: options.logger,
    };
    this.logger = options.logger ?? createStdLogger();
  }

  async start(): Promise<void> {
    if (this.process) {
      return;
    }

    const args = [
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
          this.handleMessage(message);
        }
      } catch (error) {
        this.logger.error("failed to parse codex protocol message", {
          error: String(error),
        });
      }
    });

    this.process.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text.length > 0) {
        if (text.includes("state db missing rollout path") || text.includes("state db record_discrepancy")) {
          this.logger.debug("codex app-server stderr", { text });
          return;
        }
        this.logger.warn("codex app-server stderr", { text });
      }
    });

    this.process.on("exit", (code, signal) => {
      this.logger.warn("codex app-server exited", { code: code ?? null, signal: signal ?? null });
      this.initialized = false;
      this.process = undefined;

      for (const [id, pending] of this.pending.entries()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`codex app-server exited while waiting for ${String(id)} (${pending.method})`));
        this.pending.delete(id);
      }

      if (this.activeTurn && !this.activeTurn.finished) {
        this.activeTurn.reject(new Error("codex app-server exited during active turn"));
        this.activeTurn = undefined;
      }
    });

    await this.initialize();
  }

  async stop(): Promise<void> {
    if (!this.process) {
      return;
    }

    this.logger.info("stopping codex app-server");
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
    const queuedRun = async (): Promise<RunTurnResult> => {
      await this.start();

      if (this.activeTurn) {
        throw new Error("Unexpected concurrent active turn while queue lock is held");
      }

      const thread = await this.startThread(options.dynamicTools ?? []);
      const threadId = thread.thread.id as string;

      const turnStarted = (await this.request("turn/start", {
        threadId,
        input: [
          {
            type: "text",
            text: options.prompt,
            text_elements: [],
          },
        ],
        cwd: this.options.cwd,
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "dangerFullAccess",
        },
        model: this.options.model,
        effort: this.options.reasoningEffort,
        summary: "auto",
        outputSchema: null,
        collaborationMode: null,
      })) as { turn: { id: string } };

      const turnId = turnStarted.turn.id;

      return await new Promise<RunTurnResult>((resolve, reject) => {
        const active: ActiveTurn = {
          threadId,
          turnId,
          text: "",
          rawItems: [],
          onTextDelta: options.onTextDelta,
          onDynamicToolCall: options.onDynamicToolCall,
          captureFirstToolCall: options.captureFirstToolCall ?? false,
          finished: false,
          resolve,
          reject,
        };

        this.activeTurn = active;

        const timeout = setTimeout(() => {
          if (this.activeTurn && this.activeTurn.turnId === turnId) {
            this.activeTurn = undefined;
            reject(new Error(`Timed out waiting for turn completion: ${turnId}`));
          }
        }, this.options.requestTimeoutMs);

        const listener: NotificationListener = (method, params) => {
          if (!this.activeTurn || this.activeTurn.turnId !== turnId) {
            return;
          }

          this.handleTurnNotification(this.activeTurn, method, params);

          if (method === "turn/completed") {
            clearTimeout(timeout);
            const current = this.activeTurn;
            if (!current) {
              return;
            }

            const status = (params as { turn?: { status?: string } }).turn?.status;
            if (status === "failed") {
              const error = (params as { turn?: { error?: unknown } }).turn?.error;
              this.activeTurn = undefined;
              current.finished = true;
              current.reject(new Error(`Turn failed: ${safeJson(error)}`));
              this.listeners.delete(listener);
              return;
            }

            this.activeTurn = undefined;
            current.finished = true;
            current.resolve({
              threadId,
              turnId,
              text: current.text,
              capturedToolCall: current.capturedToolCall,
              rawItems: current.rawItems,
            });
            this.listeners.delete(listener);
          }
        };

        this.listeners.add(listener);
      });
    };

    const runPromise = this.turnQueue.then(queuedRun, queuedRun);
    this.turnQueue = runPromise.then(
      () => undefined,
      () => undefined,
    );
    return await runPromise;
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
      });
    }

    try {
      await this.start();
      const modelList = (await this.request("model/list", {
        cursor: null,
        limit: 200,
      })) as {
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
        });
      }

      if (!supportsReasoningHigh) {
        diagnostics.push({
          code: "REASONING_EFFORT_UNSUPPORTED",
          component: "model/list",
          summary: `Reasoning effort ${this.options.reasoningEffort} not supported for model ${this.options.model}`,
          details: safeJson(match ?? {}),
          suggested_fix: "Use a supported reasoning effort or update Codex CLI.",
        });
      }
    } catch (error) {
      diagnostics.push({
        code: "MODEL_LIST_FAILED",
        component: "codex-protocol",
        summary: "Failed to call model/list",
        details: String(error),
        suggested_fix: "Run `codex --version`, update Codex, and re-run doctor.",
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
        });
      }
    } catch (error) {
      diagnostics.push({
        code: "STREAM_PROBE_FAILED",
        component: "turn/start",
        summary: "Failed to run stream probe turn",
        details: String(error),
        suggested_fix: "Ensure codex app-server can start and run a normal turn.",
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
        });
      } else if (!dynamicToolsOk) {
        diagnostics.push({
          code: "DYNAMIC_TOOL_OUTPUT_MISMATCH",
          component: "item/tool/call",
          summary: "Dynamic tool was called but final text did not confirm successful continuation",
          details: toolResult.text,
          suggested_fix: "Check dynamic tool output shape and tool result mapping.",
        });
      }
    } catch (error) {
      diagnostics.push({
        code: "DYNAMIC_TOOL_PROBE_FAILED",
        component: "item/tool/call",
        summary: "Failed running dynamic tool probe",
        details: String(error),
        suggested_fix: "Verify Codex app-server supports dynamicTools and item/tool/call server requests.",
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

  private async startThread(dynamicTools: CodexDynamicToolSpec[]): Promise<{ thread: { id: string } }> {
    const params: Record<string, unknown> = {
      model: this.options.model,
      modelProvider: null,
      cwd: this.options.cwd,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      config: null,
      baseInstructions: DEFAULT_BASE_INSTRUCTIONS,
      developerInstructions: null,
      personality: null,
      ephemeral: true,
      dynamicTools: dynamicTools.length > 0 ? dynamicTools : null,
      mockExperimentalField: null,
      experimentalRawEvents: false,
    };

    return (await this.request("thread/start", params)) as { thread: { id: string } };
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

    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for response to ${method}`));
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

  private handleMessage(message: JsonRpcMessage): void {
    if (isRpcSuccess(message) || isRpcFailure(message)) {
      this.handleRpcResponse(message);
      return;
    }

    if (isRpcRequest(message)) {
      this.handleServerRequest(message).catch((error) => {
        this.logger.error("failed handling server request", {
          method: message.method,
          error: String(error),
        });
      });
      return;
    }

    this.emitNotification(message.method, message.params);
  }

  private handleRpcResponse(message: JsonRpcSuccess | { jsonrpc: "2.0"; id: JsonRpcId | null; error: { code: number; message: string; data?: unknown } }): void {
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

  private async handleServerRequest(request: JsonRpcRequest): Promise<void> {
    const send = (payload: unknown): void => {
      if (!this.process?.stdin.writable) {
        return;
      }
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
        send({ answers: {} });
        return;
      }
      case "item/commandExecution/requestApproval": {
        send({ decision: "decline" });
        return;
      }
      case "item/fileChange/requestApproval": {
        send({ decision: "decline" });
        return;
      }
      case "execCommandApproval": {
        send({ decision: "denied" });
        return;
      }
      case "applyPatchApproval": {
        send({ decision: "denied" });
        return;
      }
      case "item/tool/call": {
        if (!this.activeTurn) {
          send({ success: false, contentItems: [{ type: "inputText", text: "No active turn." }] });
          return;
        }

        const params = request.params as {
          threadId: string;
          turnId: string;
          callId: string;
          tool: string;
          arguments: unknown;
        };

        const call: DynamicToolCall = {
          threadId: params.threadId,
          turnId: params.turnId,
          callId: params.callId,
          tool: params.tool,
          arguments: params.arguments,
        };

        this.activeTurn.rawItems.push({ type: "dynamic_tool_call_request", call });

        if (this.activeTurn.captureFirstToolCall && !this.activeTurn.capturedToolCall) {
          this.activeTurn.capturedToolCall = call;
        }

        let response: DynamicToolResult;
        if (this.activeTurn.onDynamicToolCall) {
          response = await this.activeTurn.onDynamicToolCall(call);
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

        if (this.activeTurn.captureFirstToolCall && this.activeTurn.capturedToolCall) {
          void this.request("turn/interrupt", {
            threadId: this.activeTurn.threadId,
            turnId: this.activeTurn.turnId,
          }).catch((error) => {
            this.logger.warn("turn/interrupt failed after tool-call capture", {
              error: String(error),
            });
          });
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
}
