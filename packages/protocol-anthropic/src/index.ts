import { z } from "zod";

export const AnthropicTextBlockSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
});

export const AnthropicToolUseBlockSchema = z.object({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: z.unknown(),
});

export const AnthropicToolResultBlockSchema = z.object({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  content: z.union([z.string(), z.array(z.unknown())]),
  is_error: z.boolean().optional(),
});

export const AnthropicContentBlockSchema = z.union([
  AnthropicTextBlockSchema,
  AnthropicToolUseBlockSchema,
  AnthropicToolResultBlockSchema,
]);

export const AnthropicMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.union([z.string(), z.array(AnthropicContentBlockSchema)]),
});

export const AnthropicClientToolSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  input_schema: z.unknown(),
}).passthrough();

export const AnthropicServerToolSchema = z.object({
  type: z.string(),
  name: z.string().optional(),
}).passthrough();

export const AnthropicToolSchema = z.union([AnthropicClientToolSchema, AnthropicServerToolSchema]);

export const AnthropicToolChoiceObjectSchema = z.union([
  z.object({
    type: z.literal("auto"),
    disable_parallel_tool_use: z.boolean().optional(),
  }).passthrough(),
  z.object({
    type: z.literal("any"),
    disable_parallel_tool_use: z.boolean().optional(),
  }).passthrough(),
  z.object({
    type: z.literal("none"),
    disable_parallel_tool_use: z.boolean().optional(),
  }).passthrough(),
  z.object({
    type: z.literal("tool"),
    name: z.string(),
    disable_parallel_tool_use: z.boolean().optional(),
  }).passthrough(),
]);

export const AnthropicToolChoiceSchema = z.union([
  z.literal("auto"),
  z.literal("any"),
  z.literal("none"),
  AnthropicToolChoiceObjectSchema,
]);

export const AnthropicOutputConfigSchema = z
  .object({
    type: z.string().optional(),
    name: z.string().optional(),
    strict: z.boolean().optional(),
    schema: z.unknown().optional(),
    json_schema: z.unknown().optional(),
  })
  .passthrough();

export const AnthropicMessagesRequestSchema = z.object({
  model: z.string(),
  max_tokens: z.number().int().positive().default(4096),
  system: z.union([z.string(), z.array(z.unknown())]).optional(),
  messages: z.array(AnthropicMessageSchema),
  tools: z.array(AnthropicToolSchema).optional(),
  tool_choice: AnthropicToolChoiceSchema.optional(),
  disable_parallel_tool_use: z.boolean().optional(),
  stop_sequences: z.array(z.string()).optional(),
  thinking: z.unknown().optional(),
  temperature: z.number().min(0).max(1).optional(),
  top_p: z.number().min(0).max(1).optional(),
  top_k: z.number().int().positive().optional(),
  output_config: AnthropicOutputConfigSchema.optional(),
  response_format: AnthropicOutputConfigSchema.optional(),
  output_schema: z.unknown().optional(),
  stream: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type AnthropicTextBlock = z.infer<typeof AnthropicTextBlockSchema>;
export type AnthropicToolUseBlock = z.infer<typeof AnthropicToolUseBlockSchema>;
export type AnthropicToolResultBlock = z.infer<typeof AnthropicToolResultBlockSchema>;
export type AnthropicContentBlock = z.infer<typeof AnthropicContentBlockSchema>;
export type AnthropicMessage = z.infer<typeof AnthropicMessageSchema>;
export type AnthropicClientTool = z.infer<typeof AnthropicClientToolSchema>;
export type AnthropicServerTool = z.infer<typeof AnthropicServerToolSchema>;
export type AnthropicTool = z.infer<typeof AnthropicToolSchema>;
export type AnthropicToolChoice = z.infer<typeof AnthropicToolChoiceSchema>;
export type AnthropicOutputConfig = z.infer<typeof AnthropicOutputConfigSchema>;
export type AnthropicMessagesRequest = z.infer<typeof AnthropicMessagesRequestSchema>;

export type AnthropicStopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "stop_sequence"
  | "pause_turn"
  | "refusal"
  | "model_context_window_exceeded"
  | "error";

export type AnthropicMessagesResponse = {
  id: string;
  type: "message";
  role: "assistant";
  content: Array<AnthropicTextBlock | AnthropicToolUseBlock>;
  model: string;
  stop_reason: AnthropicStopReason;
  stop_sequence: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
  };
};

export type AnthropicErrorResponse = {
  type: "error";
  error: {
    type: string;
    message: string;
  };
};

function safeStructuredString(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function renderContentBlock(prefix: string, block: AnthropicContentBlock): string {
  if (block.type === "text") {
    return `${prefix}: ${block.text}`;
  }
  if (block.type === "tool_result") {
    const content = typeof block.content === "string" ? block.content : safeStructuredString(block.content);
    return `${prefix} <tool_result id="${block.tool_use_id}" is_error="${Boolean(block.is_error)}">${content}</tool_result>`;
  }
  return `${prefix} <tool_use id="${block.id}" name="${block.name}">${safeStructuredString(block.input)}</tool_use>`;
}

export function toAnthropicInputText(message: AnthropicMessage): string {
  const parts: string[] = [];
  const prefix = message.role === "user" ? "User" : "Assistant";

  if (typeof message.content === "string") {
    parts.push(`${prefix}: ${message.content}`);
    return parts.join("\n");
  }

  for (const block of message.content) {
    parts.push(renderContentBlock(prefix, block));
  }

  return parts.join("\n");
}

export function anthropicConversationToPrompt(
  messages: AnthropicMessage[],
  system?: AnthropicMessagesRequest["system"],
): string {
  const lines: string[] = [];
  if (typeof system === "string" && system.trim().length > 0) {
    lines.push(`System: ${system}`);
  } else if (Array.isArray(system) && system.length > 0) {
    lines.push(`System: ${JSON.stringify(system)}`);
  }

  for (const msg of messages) {
    const rendered = toAnthropicInputText(msg);
    if (rendered.trim().length > 0) {
      lines.push(rendered);
    }
  }

  return lines.join("\n\n");
}

function outputConfigToSchema(outputConfig: AnthropicOutputConfig | undefined): unknown | null {
  if (!outputConfig) {
    return null;
  }
  if (outputConfig.schema !== undefined) {
    return outputConfig.schema;
  }
  if (outputConfig.json_schema !== undefined) {
    return outputConfig.json_schema;
  }
  return null;
}

export function extractOutputSchema(request: Pick<AnthropicMessagesRequest, "output_schema" | "output_config" | "response_format">): unknown | null {
  if (request.output_schema !== undefined) {
    return request.output_schema;
  }
  const fromOutputConfig = outputConfigToSchema(request.output_config);
  if (fromOutputConfig !== null) {
    return fromOutputConfig;
  }
  return outputConfigToSchema(request.response_format);
}

export function estimateAnthropicInputTokens(request: Pick<AnthropicMessagesRequest, "system" | "messages" | "tools">): number {
  return roughTokenCount(
    JSON.stringify({
      system: request.system ?? null,
      messages: request.messages,
      tools: request.tools ?? [],
    }),
  );
}

export function extractLastUserText(request: AnthropicMessagesRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i];
    if (message.role !== "user") {
      continue;
    }

    if (typeof message.content === "string") {
      return message.content;
    }

    const textParts = message.content
      .filter((block): block is AnthropicTextBlock => block.type === "text")
      .map((block) => block.text);

    if (textParts.length > 0) {
      return textParts.join("\n");
    }
  }

  return "";
}

export function buildSseEvent(event: string, data: unknown): string {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  return `event: ${event}\ndata: ${payload}\n\n`;
}

export function roughTokenCount(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function normalizeAnthropicModel(requested: string): string {
  if (requested.trim().length === 0) {
    return "claudex/codex-5.3-high";
  }
  return requested;
}
