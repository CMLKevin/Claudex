import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import {
  AnthropicMessagesRequestSchema,
  buildSseEvent,
  anthropicConversationToPrompt,
  normalizeAnthropicModel,
  roughTokenCount,
  type AnthropicMessagesResponse,
  type AnthropicStopReason,
  type AnthropicToolUseBlock,
} from "@claudex/protocol-anthropic";
import {
  CodexAdapter,
  CodexInjectionUnavailableError,
  type CapabilityProbeReport,
  type DiagnosticDetail,
  type DynamicToolCall,
} from "@claudex/codex-adapter";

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

function sanitizeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function anthroError(type: string, message: string): { type: "error"; error: { type: string; message: string } } {
  return {
    type: "error",
    error: {
      type,
      message,
    },
  };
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

export async function startClaudexGateway(options: ClaudexGatewayOptions): Promise<ClaudexGatewayHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const apiKey = options.apiKey ?? "claudex-local";

  const adapter = new CodexAdapter({
    codexBin: options.codexBin,
    cwd: options.cwd,
    logger: options.logger,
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
    options.logger.info("incoming request", {
      request_id: requestId,
      method: request.method,
      url: request.url,
    });

    const resolvedKey = resolveApiKey(request as unknown as { headers: Record<string, unknown> });
    if (resolvedKey !== apiKey) {
      return reply.code(401).send(anthroError("authentication_error", "Invalid API key for Claudex gateway."));
    }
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
      reply.code(400).send(anthroError("invalid_request_error", parsed.error.message));
      return;
    }

    const prompt = anthropicConversationToPrompt(parsed.data.messages, parsed.data.system);
    return {
      input_tokens: roughTokenCount(prompt),
    };
  });

  fastify.post("/v1/messages", async (request, reply) => {
    const parsed = AnthropicMessagesRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(400).send(anthroError("invalid_request_error", parsed.error.message));
      return;
    }

    const body = parsed.data;
    const responseModel = normalizeAnthropicModel(body.model);
    const responseId = `msg_${randomUUID().replace(/-/g, "")}`;
    const prompt = anthropicConversationToPrompt(body.messages, body.system);

    try {
      const toolNameBySanitized = new Map<string, string>();
      const tools: Array<{ name: string; description: string; inputSchema: unknown }> =
        body.tools?.map((tool, index) => {
          const safeName = toSafeDynamicToolName(tool.name, index);
          toolNameBySanitized.set(safeName, tool.name);
          return {
            name: safeName,
            description: tool.description ?? "",
            inputSchema: tool.input_schema,
          };
        }) ?? [];

      let capturedToolCall:
        | {
            callId: string;
            tool: string;
            arguments: unknown;
          }
        | undefined;

      const turn = await adapter.runTurn({
        prompt,
        dynamicTools: tools,
        captureFirstToolCall: tools.length > 0,
        onDynamicToolCall: async (call: DynamicToolCall) => {
          capturedToolCall = {
            callId: call.callId,
            tool: toolNameBySanitized.get(call.tool) ?? call.tool,
            arguments: call.arguments,
          };
          return {
            success: true,
            contentItems: [
              {
                type: "inputText",
                text: "Tool call captured by Claudex for Anthropic-compatible tool_use response.",
              },
            ],
          };
        },
      });

      const inputTokens = roughTokenCount(prompt);

      if (body.stream) {
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });

        if (capturedToolCall) {
          const toolUse = asToolUse(capturedToolCall);
          const messageStart = createBaseMessage(responseId, responseModel);
          messageStart.stop_reason = null as unknown as AnthropicStopReason;
          messageStart.usage.input_tokens = inputTokens;

          reply.raw.write(buildSseEvent("message_start", { type: "message_start", message: messageStart }));
          reply.raw.write(
            buildSseEvent("content_block_start", {
              type: "content_block_start",
              index: 0,
              content_block: toolUse,
            }),
          );
          reply.raw.write(buildSseEvent("content_block_stop", { type: "content_block_stop", index: 0 }));
          reply.raw.write(
            buildSseEvent("message_delta", {
              type: "message_delta",
              delta: {
                stop_reason: "tool_use",
                stop_sequence: null,
              },
              usage: {
                output_tokens: 0,
              },
            }),
          );
          reply.raw.write(buildSseEvent("message_stop", { type: "message_stop" }));
          reply.raw.end();
          return;
        }

        const messageStart = createBaseMessage(responseId, responseModel);
        messageStart.stop_reason = null as unknown as AnthropicStopReason;
        messageStart.usage.input_tokens = inputTokens;

        reply.raw.write(buildSseEvent("message_start", { type: "message_start", message: messageStart }));
        reply.raw.write(
          buildSseEvent("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "text",
              text: "",
            },
          }),
        );

        for (const chunk of splitForSse(turn.text)) {
          if (chunk.length === 0) {
            continue;
          }
          reply.raw.write(
            buildSseEvent("content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: {
                type: "text_delta",
                text: chunk,
              },
            }),
          );
        }

        reply.raw.write(buildSseEvent("content_block_stop", { type: "content_block_stop", index: 0 }));
        reply.raw.write(
          buildSseEvent("message_delta", {
            type: "message_delta",
            delta: {
              stop_reason: "end_turn",
              stop_sequence: null,
            },
            usage: {
              output_tokens: roughTokenCount(turn.text),
            },
          }),
        );
        reply.raw.write(buildSseEvent("message_stop", { type: "message_stop" }));
        reply.raw.end();
        return;
      }

      const response: AnthropicMessagesResponse = {
        id: responseId,
        type: "message",
        role: "assistant",
        content: capturedToolCall
          ? [
              {
                type: "tool_use",
                id: capturedToolCall.callId,
                name: capturedToolCall.tool,
                input: capturedToolCall.arguments,
              },
            ]
          : [
              {
                type: "text",
                text: turn.text,
              },
            ],
        model: responseModel,
        stop_reason: capturedToolCall ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens: inputTokens,
          output_tokens: capturedToolCall ? 0 : roughTokenCount(turn.text),
        },
      };

      return response;
    } catch (error) {
      const message = sanitizeError(error);
      options.logger.error("/v1/messages failed", {
        error: message,
      });

      if (error instanceof CodexInjectionUnavailableError) {
        return reply.code(503).send(anthroError("service_unavailable_error", mapDiagnosticsToMessage(error.diagnostics)));
      }

      reply.code(500).send(anthroError("api_error", message));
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
