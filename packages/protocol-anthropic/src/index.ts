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

export const AnthropicToolSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  input_schema: z.unknown(),
});

export const AnthropicMessagesRequestSchema = z.object({
  model: z.string(),
  max_tokens: z.number().int().positive().default(4096),
  system: z.union([z.string(), z.array(z.unknown())]).optional(),
  messages: z.array(AnthropicMessageSchema),
  tools: z.array(AnthropicToolSchema).optional(),
  stream: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type AnthropicTextBlock = z.infer<typeof AnthropicTextBlockSchema>;
export type AnthropicToolUseBlock = z.infer<typeof AnthropicToolUseBlockSchema>;
export type AnthropicToolResultBlock = z.infer<typeof AnthropicToolResultBlockSchema>;
export type AnthropicContentBlock = z.infer<typeof AnthropicContentBlockSchema>;
export type AnthropicMessage = z.infer<typeof AnthropicMessageSchema>;
export type AnthropicTool = z.infer<typeof AnthropicToolSchema>;
export type AnthropicMessagesRequest = z.infer<typeof AnthropicMessagesRequestSchema>;

export type AnthropicStopReason = "end_turn" | "tool_use" | "max_tokens" | "stop_sequence" | "error";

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

export function toAnthropicInputText(message: AnthropicMessage): string {
  const parts: string[] = [];
  const prefix = message.role === "user" ? "User" : "Assistant";

  if (typeof message.content === "string") {
    parts.push(`${prefix}: ${message.content}`);
    return parts.join("\n");
  }

  for (const block of message.content) {
    if (block.type === "text") {
      parts.push(`${prefix}: ${block.text}`);
      continue;
    }
    if (block.type === "tool_result") {
      const content = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
      parts.push(`${prefix} tool_result (${block.tool_use_id}): ${content}`);
      continue;
    }
    if (block.type === "tool_use") {
      parts.push(`${prefix} tool_use (${block.name}, ${block.id}): ${JSON.stringify(block.input)}`);
    }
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
  }

  for (const msg of messages) {
    const rendered = toAnthropicInputText(msg);
    if (rendered.trim().length > 0) {
      lines.push(rendered);
    }
  }

  return lines.join("\n\n");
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
