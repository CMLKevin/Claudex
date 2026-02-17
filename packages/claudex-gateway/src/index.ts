import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import Fastify from "fastify";
import {
  AnthropicMessagesRequestSchema,
  buildSseEvent,
  anthropicConversationToPrompt,
  estimateAnthropicInputTokens,
  extractOutputSchema,
  normalizeAnthropicModel,
  roughTokenCount,
  type AnthropicClientTool,
  type AnthropicMessagesRequest,
  type AnthropicMessagesResponse,
  type AnthropicServerTool,
  type AnthropicStopReason,
  type AnthropicTool,
  type AnthropicToolChoice,
  type AnthropicToolUseBlock,
} from "@claudex/protocol-anthropic";
import {
  CodexAdapter,
  CodexInjectionUnavailableError,
  type CapabilityProbeReport,
  type DiagnosticDetail,
  type DynamicToolCall,
} from "@claudex/codex-adapter";
import { executeServerTool } from "./tools/server-tools.js";
import { anthroError } from "./errors.js";

export type GatewayLogger = {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
};

export type ClaudexGatewayOptions = {
  host?: string;
  port?: number;
  apiKey?: string;
  codexBin?: string;
  cwd?: string;
  approvalMode?: GatewayApprovalMode;
  logger: GatewayLogger;
};

export type ClaudexGatewayHandle = {
  host: string;
  port: number;
  apiKey: string;
  adapter: CodexAdapter;
  report: CapabilityProbeReport;
  close(): Promise<void>;
};

const MODEL_ID = "claudex/codex-5.3-high";
const SSE_PING_INTERVAL_MS = 12_000;
type GatewayApprovalMode = "never" | "ask" | "always";

function isTelemetryRoute(url: string): boolean {
  return url === "/api/event_logging/batch" || url.startsWith("/api/event_logging/");
}

function sanitizeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function resolveApiKey(req: { headers: Record<string, unknown> }): string | null {
  const keyHeader = req.headers["x-api-key"];
  if (typeof keyHeader === "string" && keyHeader.trim().length > 0) {
    return keyHeader.trim();
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice("bearer ".length).trim();
  }

  return null;
}

function mapDiagnosticsToMessage(diags: DiagnosticDetail[]): string {
  return [
    "codex injection unavailable",
    ...diags.map((diag) => `${diag.code}: ${diag.summary} | ${diag.details}`),
  ].join("\n");
}

function splitForSse(text: string): string[] {
  if (text.length <= 80) {
    return [text];
  }
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += 80) {
    chunks.push(text.slice(i, i + 80));
  }
  return chunks;
}

function toSafeDynamicToolName(original: string, index: number): string {
  const base = original.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^_+/, "").slice(0, 40) || `tool_${index + 1}`;
  return `tool_${index + 1}_${base}`;
}

function createBaseMessage(id: string, model: string): AnthropicMessagesResponse {
  return {
    id,
    type: "message",
    role: "assistant",
    content: [],
    model,
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
    },
  };
}

function asToolUse(call: { callId: string; tool: string; arguments: unknown }): AnthropicToolUseBlock {
  return {
    type: "tool_use",
    id: call.callId,
    name: call.tool,
    input: call.arguments,
  };
}

type CapturedToolCall = {
  callId: string;
  tool: string;
  arguments: unknown;
};

export function dedupeCapturedToolCalls(calls: CapturedToolCall[]): CapturedToolCall[] {
  const seen = new Set<string>();
  const deduped: CapturedToolCall[] = [];
  for (const call of calls) {
    if (seen.has(call.callId)) {
      continue;
    }
    seen.add(call.callId);
    deduped.push(call);
  }
  return deduped;
}

function stringifyToolInput(input: unknown): string {
  const normalized = input ?? {};
  try {
    const json = JSON.stringify(normalized);
    if (typeof json === "string" && json.length > 0) {
      return json;
    }
  } catch {
    // fall through to fallback
  }
  return JSON.stringify({ fallback: String(normalized) });
}

export function chunkToolInputForSse(input: unknown): string[] {
  const json = stringifyToolInput(input);
  const chunks = splitForSse(json);
  return chunks.length > 0 ? chunks : ["{}"]; 
}

type ToolResultFailureSummary = {
  errorCount: number;
  permissionDeniedCount: number;
};

function stringifyToolResultContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

export function summarizeToolResultFailures(messages: AnthropicMessagesRequest["messages"]): ToolResultFailureSummary {
  let errorCount = 0;
  let permissionDeniedCount = 0;

  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      continue;
    }

    for (const block of message.content) {
      if (block.type !== "tool_result") {
        continue;
      }

      const raw = stringifyToolResultContent(block.content);
      const lower = raw.toLowerCase();
      const permissionDenied =
        (lower.includes("permission") && lower.includes("denied"))
        || lower.includes("auto-denied")
        || lower.includes("not allowed");
      const isError = Boolean(block.is_error) || permissionDenied;

      if (isError) {
        errorCount += 1;
      }
      if (permissionDenied) {
        permissionDeniedCount += 1;
      }
    }
  }

  return {
    errorCount,
    permissionDeniedCount,
  };
}

export function applyToolFailureGuard(prompt: string, summary: ToolResultFailureSummary): string {
  if (summary.errorCount === 0) {
    return prompt;
  }

  const reason = summary.permissionDeniedCount > 0 ? "permission-denied tool access" : "tool execution failure";
  const guard = [
    "System: One or more prior tool calls failed.",
    `System: Failure category: ${reason}.`,
    "System: You must not claim successful web/tool results unless they actually appear in successful tool output.",
    "System: If tool access was denied or failed, state that explicitly and ask the user to re-run with the needed permissions.",
  ].join("\n");

  if (prompt.trim().length === 0) {
    return guard;
  }
  return `${prompt}\n\n${guard}`;
}

function isClientTool(tool: AnthropicTool): tool is AnthropicClientTool {
  return typeof (tool as Record<string, unknown>).name === "string" && "input_schema" in (tool as Record<string, unknown>);
}

function isServerTool(tool: AnthropicTool): tool is AnthropicServerTool {
  return typeof (tool as Record<string, unknown>).type === "string";
}

function resolveToolDisplayName(tool: AnthropicTool, fallbackIndex: number): string {
  if (isClientTool(tool)) {
    return tool.name;
  }
  if (isServerTool(tool)) {
    if (typeof tool.name === "string" && tool.name.trim().length > 0) {
      return tool.name;
    }
    return tool.type;
  }
  return `tool_${fallbackIndex + 1}`;
}

type GatewayToolDescriptor = {
  safeName: string;
  displayName: string;
  description: string;
  inputSchema: unknown;
  mode: "client_bridge" | "server_exec";
  serverType?: string;
  maxUses?: number;
  raw: AnthropicTool;
};

function descriptorInputSchema(tool: AnthropicTool): unknown {
  if (isClientTool(tool)) {
    return tool.input_schema;
  }

  const serverType = (tool as AnthropicServerTool).type;
  if (serverType.startsWith("web_search")) {
    return {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        allowed_domains: { type: "array", items: { type: "string" } },
        blocked_domains: { type: "array", items: { type: "string" } },
        max_results: { type: "integer", minimum: 1, maximum: 10 },
      },
      required: ["query"],
      additionalProperties: true,
    };
  }

  if (serverType.startsWith("web_fetch")) {
    return {
      type: "object",
      properties: {
        url: { type: "string" },
        max_chars: { type: "integer", minimum: 500, maximum: 20_000 },
      },
      required: ["url"],
      additionalProperties: true,
    };
  }

  if (serverType.startsWith("bash")) {
    return {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout_ms: { type: "integer", minimum: 500, maximum: 60_000 },
      },
      required: ["command"],
      additionalProperties: true,
    };
  }

  if (serverType.startsWith("text_editor") || serverType.startsWith("str_replace_editor")) {
    return {
      type: "object",
      properties: {
        command: { type: "string" },
        path: { type: "string" },
        file_text: { type: "string" },
        old_str: { type: "string" },
        new_str: { type: "string" },
        replace_all: { type: "boolean" },
        insert_line: { type: "integer", minimum: 1 },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
      required: ["command", "path"],
      additionalProperties: true,
    };
  }

  return {
    type: "object",
    additionalProperties: true,
  };
}

function descriptorDescription(tool: AnthropicTool, displayName: string): string {
  if (isClientTool(tool)) {
    return tool.description ?? "";
  }
  if (isServerTool(tool)) {
    return `Server tool ${displayName} (${tool.type}) executed by Claudex.`;
  }
  return "";
}

function descriptorMode(tool: AnthropicTool): "client_bridge" | "server_exec" {
  if (isServerTool(tool)) {
    return "server_exec";
  }
  return "client_bridge";
}

function toolChoiceKind(toolChoice: AnthropicToolChoice | undefined): "auto" | "any" | "none" | "tool" {
  if (!toolChoice) {
    return "auto";
  }
  if (typeof toolChoice === "string") {
    return toolChoice;
  }
  if (toolChoice.type === "tool") {
    return "tool";
  }
  return toolChoice.type;
}

function disableParallelFromChoice(toolChoice: AnthropicToolChoice | undefined): boolean {
  if (!toolChoice || typeof toolChoice === "string") {
    return false;
  }
  return Boolean(toolChoice.disable_parallel_tool_use);
}

function selectTools(tools: AnthropicTool[] | undefined, toolChoice: AnthropicToolChoice | undefined): AnthropicTool[] {
  const resolvedTools = tools ?? [];
  const choiceKind = toolChoiceKind(toolChoice);

  if (choiceKind === "none") {
    return [];
  }

  if (choiceKind === "auto" || choiceKind === "any") {
    return resolvedTools;
  }

  const selectedName = typeof toolChoice === "object" && toolChoice.type === "tool" ? toolChoice.name : "";
  const picked = resolvedTools.find((tool, index) => resolveToolDisplayName(tool, index) === selectedName);
  if (!picked) {
    throw new Error(`tool_choice references unknown tool: ${selectedName}`);
  }
  return [picked];
}

function applyOutputControls(
  text: string,
  maxTokens: number,
  stopSequences: string[] | undefined,
): {
  text: string;
  stopReason: AnthropicStopReason;
  stopSequence: string | null;
} {
  let controlled = text;
  let stopReason: AnthropicStopReason = "end_turn";
  let stopSequence: string | null = null;

  if (Array.isArray(stopSequences) && stopSequences.length > 0) {
    let firstIndex = -1;
    let matched: string | null = null;
    for (const sequence of stopSequences) {
      const idx = controlled.indexOf(sequence);
      if (idx >= 0 && (firstIndex < 0 || idx < firstIndex)) {
        firstIndex = idx;
        matched = sequence;
      }
    }
    if (firstIndex >= 0 && matched) {
      controlled = controlled.slice(0, firstIndex);
      stopReason = "stop_sequence";
      stopSequence = matched;
    }
  }

  const maxChars = Math.max(1, maxTokens) * 4;
  if (stopReason === "end_turn" && controlled.length > maxChars) {
    controlled = controlled.slice(0, maxChars);
    stopReason = "max_tokens";
  }

  return {
    text: controlled,
    stopReason,
    stopSequence,
  };
}

async function writeSse(res: ServerResponse, event: string, data: unknown): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    return;
  }

  const payload = buildSseEvent(event, data);
  const ok = res.write(payload);
  if (!ok) {
    await new Promise<void>((resolve) => {
      res.once("drain", () => resolve());
    });
  }
}

function resolveApprovalMode(request: AnthropicMessagesRequest, fallback: GatewayApprovalMode): GatewayApprovalMode {
  const metadataMode = request.metadata?.claudex_approval_mode;
  if (metadataMode === "never" || metadataMode === "ask" || metadataMode === "always") {
    return metadataMode;
  }
  return fallback;
}

export async function startClaudexGateway(options: ClaudexGatewayOptions): Promise<ClaudexGatewayHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const apiKey = (options.apiKey ?? "").trim();
  const defaultApprovalMode = options.approvalMode ?? "never";

  const adapter = new CodexAdapter({
    codexBin: options.codexBin,
    cwd: options.cwd,
    logger: options.logger,
    approvalMode: defaultApprovalMode,
  });

  let report: CapabilityProbeReport;
  try {
    report = await adapter.ensureHealthyOrThrow();
  } catch (error) {
    if (error instanceof CodexInjectionUnavailableError) {
      options.logger.error("codex health checks failed", {
        diagnostics: error.diagnostics,
      });
      throw error;
    }
    throw error;
  }

  const fastify = Fastify({
    logger: false,
    disableRequestLogging: true,
  });

  fastify.addHook("onRequest", async (request, reply) => {
    const requestId = randomUUID();
    request.headers["x-claudex-request-id"] = requestId;
    const telemetry = isTelemetryRoute(request.url);
    if (!telemetry) {
      options.logger.debug("incoming request", {
        request_id: requestId,
        method: request.method,
        url: request.url,
      });
    }

    if (telemetry) {
      return;
    }

    if (apiKey.length === 0) {
      return;
    }
    const resolvedKey = resolveApiKey(request as unknown as { headers: Record<string, unknown> });
    if (resolvedKey !== apiKey) {
      return reply.code(401).send(anthroError(
        "authentication_error",
        "Invalid API key for Claudex gateway.",
        "AUTH_INVALID_API_KEY",
        requestId,
      ));
    }
  });

  fastify.all("/api/event_logging/*", async (_request, reply) => {
    reply.code(204).send();
  });

  fastify.get("/healthz", async () => {
    return {
      ok: true,
      model: report.model_id,
      effort: report.effort,
      report,
    };
  });

  fastify.get("/v1/models", async () => {
    return {
      data: [
        {
          id: MODEL_ID,
          type: "model",
          display_name: "Codex 5.3 High (Claudex)",
          created_at: Date.now(),
        },
      ],
    };
  });

  fastify.post("/v1/messages/count_tokens", async (request, reply) => {
    const parsed = AnthropicMessagesRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const requestId = typeof request.headers["x-claudex-request-id"] === "string"
        ? request.headers["x-claudex-request-id"]
        : undefined;
      reply.code(400).send(anthroError(
        "invalid_request_error",
        parsed.error.message,
        "REQUEST_VALIDATION_FAILED",
        requestId,
      ));
      return;
    }

    return {
      input_tokens: estimateAnthropicInputTokens(parsed.data),
    };
  });

  fastify.post("/v1/messages", async (request, reply) => {
    const parsed = AnthropicMessagesRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const requestId = typeof request.headers["x-claudex-request-id"] === "string"
        ? request.headers["x-claudex-request-id"]
        : undefined;
      reply.code(400).send(anthroError(
        "invalid_request_error",
        parsed.error.message,
        "REQUEST_VALIDATION_FAILED",
        requestId,
      ));
      return;
    }

    const body = parsed.data;
    const requestId = typeof request.headers["x-claudex-request-id"] === "string"
      ? request.headers["x-claudex-request-id"]
      : randomUUID();
    const responseModel = normalizeAnthropicModel(body.model);
    const responseId = `msg_${randomUUID().replace(/-/g, "")}`;
    const toolFailureSummary = summarizeToolResultFailures(body.messages);
    let prompt = anthropicConversationToPrompt(body.messages, body.system);
    prompt = applyToolFailureGuard(prompt, toolFailureSummary);

    const disableParallel = Boolean(body.disable_parallel_tool_use ?? disableParallelFromChoice(body.tool_choice));
    const approvalMode = resolveApprovalMode(body, defaultApprovalMode);

    options.logger.debug("/v1/messages processing", {
      request_id: requestId,
      model: body.model,
      stream: Boolean(body.stream),
      message_count: body.messages.length,
      tool_count: body.tools?.length ?? 0,
      tool_result_errors: toolFailureSummary.errorCount,
      tool_result_permission_denials: toolFailureSummary.permissionDeniedCount,
      tool_choice_kind: toolChoiceKind(body.tool_choice),
      disable_parallel_tool_use: disableParallel,
      stop_sequences: body.stop_sequences?.length ?? 0,
      approval_mode: approvalMode,
    });

    try {
      const selectedTools = selectTools(body.tools, body.tool_choice);

      const toolDescriptors: GatewayToolDescriptor[] = selectedTools.map((tool, index) => {
        const displayName = resolveToolDisplayName(tool, index);
        const maxUses = isServerTool(tool) && typeof tool.max_uses === "number" && Number.isFinite(tool.max_uses)
          ? Math.max(1, Math.floor(tool.max_uses))
          : undefined;

        return {
          safeName: toSafeDynamicToolName(displayName, index),
          displayName,
          description: descriptorDescription(tool, displayName),
          inputSchema: descriptorInputSchema(tool),
          mode: descriptorMode(tool),
          serverType: isServerTool(tool) ? tool.type : undefined,
          maxUses,
          raw: tool,
        };
      });

      const descriptorBySafeName = new Map<string, GatewayToolDescriptor>(
        toolDescriptors.map((descriptor) => [descriptor.safeName, descriptor]),
      );

      const metadataMaxRaw =
        typeof body.metadata?.claudex_max_tool_calls === "number" && Number.isFinite(body.metadata.claudex_max_tool_calls)
          ? body.metadata.claudex_max_tool_calls
          : null;
      const envMaxRaw = Number.parseInt(process.env.CLAUDEX_MAX_CAPTURED_TOOL_CALLS ?? "", 10);
      const envMax = Number.isFinite(envMaxRaw) ? envMaxRaw : null;
      const baseToolCallCap = metadataMaxRaw ?? envMax ?? Math.max(4, toolDescriptors.length * 4 || 4);
      const maxCapturedToolCalls = disableParallel
        ? 1
        : Math.max(1, Math.min(32, baseToolCallCap));

      const tools: Array<{ name: string; description: string; inputSchema: unknown }> =
        toolDescriptors.map((descriptor) => {
          return {
            name: descriptor.safeName,
            description: descriptor.description,
            inputSchema: descriptor.inputSchema,
          };
        });

      const hasClientBridgeTools = toolDescriptors.some((descriptor) => descriptor.mode === "client_bridge");
      const clientBridgeMode = body.metadata?.claudex_client_tool_bridge_mode === "legacy_success"
        ? "legacy_success"
        : "handoff_error";
      const outputSchema = extractOutputSchema(body);
      const usageByServerTool = new Map<string, number>();
      const clientBridgeStates = new Map<string, "captured" | "handoff_returned">();

      const capturedToolCalls: CapturedToolCall[] = [];
      const inputTokens = estimateAnthropicInputTokens(body);

      const abortController = new AbortController();
      let streamQueue = Promise.resolve();
      let pingTimer: NodeJS.Timeout | undefined;
      let textBlockStarted = false;
      let streamedText = "";
      let streamClosed = false;

      const enqueue = (event: string, data: unknown): void => {
        streamQueue = streamQueue.then(() => writeSse(reply.raw, event, data));
      };

      const maybeStartPing = (): void => {
        if (!body.stream || pingTimer) {
          return;
        }
        pingTimer = setInterval(() => {
          if (reply.raw.destroyed || reply.raw.writableEnded) {
            if (pingTimer) {
              clearInterval(pingTimer);
            }
            return;
          }
          enqueue("ping", { type: "ping", ts: Date.now() });
        }, SSE_PING_INTERVAL_MS);
      };

      const closeStream = async (): Promise<void> => {
        if (!body.stream || streamClosed) {
          return;
        }
        streamClosed = true;
        if (pingTimer) {
          clearInterval(pingTimer);
        }
        await streamQueue;
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      };

      if (body.stream) {
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });

        const messageStart = createBaseMessage(responseId, responseModel);
        messageStart.stop_reason = null as unknown as AnthropicStopReason;
        messageStart.usage.input_tokens = inputTokens;
        enqueue("message_start", { type: "message_start", message: messageStart });
        maybeStartPing();
      }

      request.raw.once("aborted", () => {
        abortController.abort();
      });
      reply.raw.once("close", () => {
        if (body.stream && !reply.raw.writableEnded) {
          abortController.abort();
        }
      });

      const turn = await adapter.runTurn({
        prompt,
        dynamicTools: tools,
        captureToolCalls: hasClientBridgeTools,
        maxCapturedToolCalls: hasClientBridgeTools && clientBridgeMode === "handoff_error"
          ? 1
          : maxCapturedToolCalls,
        approvalMode,
        outputSchema,
        abortSignal: abortController.signal,
        shouldCaptureToolCall: (call) => descriptorBySafeName.get(call.tool)?.mode === "client_bridge",
        onTextDelta: (delta: string) => {
          streamedText += delta;
          if (!body.stream) {
            return;
          }

          if (!textBlockStarted) {
            textBlockStarted = true;
            enqueue("content_block_start", {
              type: "content_block_start",
              index: 0,
              content_block: {
                type: "text",
                text: "",
              },
            });
          }

          for (const chunk of splitForSse(delta)) {
            if (chunk.length === 0) {
              continue;
            }
            enqueue("content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: {
                type: "text_delta",
                text: chunk,
              },
            });
          }
        },
        onDynamicToolCall: async (call: DynamicToolCall) => {
          const descriptor = descriptorBySafeName.get(call.tool);
          if (!descriptor) {
            options.logger.warn("dynamic tool call missing descriptor", {
              request_id: requestId,
              safe_tool_name: call.tool,
              call_id: call.callId,
            });
            capturedToolCalls.push({
              callId: call.callId,
              tool: call.tool,
              arguments: call.arguments,
            });
            return {
              success: false,
              contentItems: [
                {
                  type: "inputText",
                  text: "Client tool handoff required but descriptor was missing; returning captured call for external execution.",
                },
              ],
            };
          }

          if (descriptor.mode === "server_exec") {
            if (!descriptor.serverType) {
              return {
                success: false,
                contentItems: [
                  {
                    type: "inputText",
                    text: "Unsupported server tool: missing server type.",
                  },
                ],
              };
            }

            const useCount = (usageByServerTool.get(descriptor.serverType) ?? 0) + 1;
            if (descriptor.maxUses && useCount > descriptor.maxUses) {
              return {
                success: false,
                contentItems: [
                  {
                    type: "inputText",
                    text: `Server tool ${descriptor.displayName} exceeded max_uses=${descriptor.maxUses}.`,
                  },
                ],
              };
            }

            const executed = await executeServerTool(descriptor.serverType, call.arguments, {
              requestId,
              callId: call.callId,
              logger: options.logger,
              usageByTool: usageByServerTool,
              cwd: options.cwd ?? process.cwd(),
              approvalMode,
            });

            return {
              success: executed.success,
              contentItems: [
                {
                  type: "inputText",
                  text: executed.text,
                },
              ],
            };
          }

          capturedToolCalls.push({
            callId: call.callId,
            tool: descriptor.displayName,
            arguments: call.arguments,
          });

          clientBridgeStates.set(call.callId, "captured");

          if (clientBridgeMode === "legacy_success") {
            return {
              success: true,
              contentItems: [
                {
                  type: "inputText",
                  text: "Tool call captured by Claudex for Anthropic-compatible tool_use response.",
                },
              ],
            };
          }

          clientBridgeStates.set(call.callId, "handoff_returned");
          return {
            success: false,
            contentItems: [
              {
                type: "inputText",
                text: "Client tool handoff required. Claudex will return this tool_use to the caller for out-of-band execution.",
              },
            ],
          };
        },
      });

      if (turn.capturedToolCalls.length > capturedToolCalls.length) {
        for (const call of turn.capturedToolCalls.slice(capturedToolCalls.length)) {
          const descriptor = descriptorBySafeName.get(call.tool);
          if (descriptor?.mode === "server_exec") {
            continue;
          }
          capturedToolCalls.push({
            callId: call.callId,
            tool: descriptor?.displayName ?? call.tool,
            arguments: call.arguments,
          });
        }
      }

      const finalCapturedToolCalls = dedupeCapturedToolCalls(capturedToolCalls);
      const controlled = applyOutputControls(turn.text, body.max_tokens, body.stop_sequences);

      options.logger.debug("/v1/messages resolved", {
        request_id: requestId,
        captured_tool_calls: finalCapturedToolCalls.length,
        client_handoff_calls: [...clientBridgeStates.values()].filter((status) => status === "handoff_returned").length,
        generated_text_chars: controlled.text.length,
        stop_reason: finalCapturedToolCalls.length > 0 ? "tool_use" : controlled.stopReason,
      });

      if (body.stream) {
        if (finalCapturedToolCalls.length > 0) {
          if (textBlockStarted) {
            enqueue("content_block_stop", { type: "content_block_stop", index: 0 });
            textBlockStarted = false;
          }

          const toolUses = finalCapturedToolCalls.map((call) => asToolUse(call));
          for (let i = 0; i < toolUses.length; i += 1) {
            const toolBlock = toolUses[i];
            enqueue("content_block_start", {
              type: "content_block_start",
              index: i,
              content_block: {
                ...toolBlock,
                input: {},
              },
            });

            for (const chunk of chunkToolInputForSse(toolBlock.input)) {
              enqueue("content_block_delta", {
                type: "content_block_delta",
                index: i,
                delta: {
                  type: "input_json_delta",
                  partial_json: chunk,
                },
              });
            }

            enqueue("content_block_stop", { type: "content_block_stop", index: i });
          }

          enqueue("message_delta", {
            type: "message_delta",
            delta: {
              stop_reason: "tool_use",
              stop_sequence: null,
            },
            usage: {
              output_tokens: 0,
            },
          });
          enqueue("message_stop", { type: "message_stop" });
          await closeStream();
          return;
        }

        if (!textBlockStarted && controlled.text.length > 0) {
          enqueue("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "text",
              text: "",
            },
          });

          for (const chunk of splitForSse(controlled.text)) {
            if (chunk.length === 0) {
              continue;
            }
            enqueue("content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: {
                type: "text_delta",
                text: chunk,
              },
            });
          }
          textBlockStarted = true;
        }

        if (textBlockStarted) {
          enqueue("content_block_stop", { type: "content_block_stop", index: 0 });
        }

        enqueue("message_delta", {
          type: "message_delta",
          delta: {
            stop_reason: controlled.stopReason,
            stop_sequence: controlled.stopSequence,
          },
          usage: {
            output_tokens: roughTokenCount(streamedText || controlled.text),
          },
        });
        enqueue("message_stop", { type: "message_stop" });
        await closeStream();
        return;
      }

      const response: AnthropicMessagesResponse = {
        id: responseId,
        type: "message",
        role: "assistant",
        content: finalCapturedToolCalls.length > 0
          ? finalCapturedToolCalls.map((captured) => ({
              type: "tool_use" as const,
              id: captured.callId,
              name: captured.tool,
              input: captured.arguments,
            }))
          : [
              {
                type: "text",
                text: controlled.text,
              },
            ],
        model: responseModel,
        stop_reason: finalCapturedToolCalls.length > 0 ? "tool_use" : controlled.stopReason,
        stop_sequence: finalCapturedToolCalls.length > 0 ? null : controlled.stopSequence,
        usage: {
          input_tokens: inputTokens,
          output_tokens: finalCapturedToolCalls.length > 0 ? 0 : roughTokenCount(controlled.text),
        },
      };

      return response;
    } catch (error) {
      const message = sanitizeError(error);
      if (message.startsWith("Turn aborted") || message.includes("aborted by caller")) {
        options.logger.debug("/v1/messages cancelled by caller", {
          request_id: requestId,
          error: message,
          model: body.model,
        });
        if (reply.raw.writableEnded || reply.raw.destroyed) {
          return;
        }
        reply.code(499).send(anthroError("api_error", message, "STREAM_RUNTIME_ERROR", requestId));
        return;
      }

      options.logger.error("/v1/messages failed", {
        request_id: requestId,
        error: message,
        stack: error instanceof Error ? error.stack ?? "missing-stack" : "non-error",
        model: body.model,
        message_count: body.messages.length,
        tool_count: body.tools?.length ?? 0,
        stream: Boolean(body.stream),
      });

      if (body.stream && reply.raw.headersSent) {
        await writeSse(reply.raw, "error", anthroError("api_error", message, "STREAM_RUNTIME_ERROR", requestId));
        reply.raw.end();
        return;
      }

      if (error instanceof CodexInjectionUnavailableError) {
        return reply.code(503).send(anthroError(
          "service_unavailable_error",
          mapDiagnosticsToMessage(error.diagnostics),
          "SERVICE_UNAVAILABLE",
          requestId,
          error.diagnostics,
        ));
      }

      if (message.startsWith("tool_choice references unknown tool:")) {
        return reply.code(400).send(anthroError(
          "invalid_request_error",
          message,
          "TOOL_CHOICE_UNKNOWN",
          requestId,
        ));
      }

      reply.code(500).send(anthroError("api_error", message, "UPSTREAM_RUNTIME_ERROR", requestId));
    }
  });

  await fastify.listen({
    host,
    port,
  });

  const addressInfo = fastify.server.address();
  if (!addressInfo || typeof addressInfo === "string") {
    throw new Error("Failed to resolve gateway listen address.");
  }

  options.logger.info("claudex gateway started", {
    host,
    port: addressInfo.port,
  });

  return {
    host,
    port: addressInfo.port,
    apiKey,
    adapter,
    report,
    async close() {
      await fastify.close();
      await adapter.stop();
    },
  };
}
