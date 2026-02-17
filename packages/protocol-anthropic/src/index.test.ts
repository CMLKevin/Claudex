import test from "node:test";
import assert from "node:assert/strict";
import {
  AnthropicMessagesRequestSchema,
  anthropicConversationToPrompt,
  estimateAnthropicInputTokens,
  extractOutputSchema,
  roughTokenCount,
} from "./index.js";

test("renders anthropic conversation into prompt text", () => {
  const prompt = anthropicConversationToPrompt([
    { role: "user", content: "Hello" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Hi" },
        { type: "tool_use", id: "t1", name: "lookup", input: { q: "x" } },
      ],
    },
  ]);

  assert.match(prompt, /User: Hello/);
  assert.match(prompt, /Assistant: Hi/);
  assert.match(prompt, /tool_use/);
});

test("roughTokenCount is deterministic", () => {
  assert.equal(roughTokenCount(""), 0);
  assert.equal(roughTokenCount("abcd"), 1);
  assert.equal(roughTokenCount("abcdefgh"), 2);
});

test("schema accepts anthropic tool controls", () => {
  const parsed = AnthropicMessagesRequestSchema.safeParse({
    model: "claudex/codex-5.3-high",
    max_tokens: 128,
    stop_sequences: ["DONE"],
    disable_parallel_tool_use: true,
    tool_choice: {
      type: "tool",
      name: "echo",
    },
    tools: [
      {
        name: "echo",
        input_schema: { type: "object" },
      },
    ],
    messages: [{ role: "user", content: "hello" }],
  });

  assert.equal(parsed.success, true);
});

test("schema accepts object tool-choice controls and output config", () => {
  const parsed = AnthropicMessagesRequestSchema.safeParse({
    model: "claudex/codex-5.3-high",
    max_tokens: 128,
    tool_choice: {
      type: "auto",
      disable_parallel_tool_use: true,
    },
    output_config: {
      type: "json_schema",
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
      strict: true,
    },
    messages: [{ role: "user", content: "hello" }],
  });

  assert.equal(parsed.success, true);
});

test("schema accepts server-side tool shape", () => {
  const parsed = AnthropicMessagesRequestSchema.safeParse({
    model: "claudex/codex-5.3-high",
    max_tokens: 128,
    tools: [
      {
        type: "web_search_20250305",
        name: "web_search",
        max_uses: 3,
      },
    ],
    messages: [{ role: "user", content: "hello" }],
  });

  assert.equal(parsed.success, true);
});

test("extractOutputSchema resolves output field precedence", () => {
  const fromLegacy = extractOutputSchema({
    output_schema: {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
    },
  });
  assert.deepEqual(fromLegacy, {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
  });

  const fromOutputConfig = extractOutputSchema({
    output_config: {
      type: "json_schema",
      schema: {
        type: "object",
        properties: { done: { type: "boolean" } },
      },
    },
  });
  assert.deepEqual(fromOutputConfig, {
    type: "object",
    properties: { done: { type: "boolean" } },
  });

  const fromResponseFormat = extractOutputSchema({
    response_format: {
      json_schema: {
        type: "object",
        properties: { value: { type: "number" } },
      },
    },
  });
  assert.deepEqual(fromResponseFormat, {
    type: "object",
    properties: { value: { type: "number" } },
  });
});

test("system arrays are rendered and token estimation includes tools", () => {
  const prompt = anthropicConversationToPrompt(
    [
      {
        role: "user",
        content: [
          { type: "text", text: "Hello" },
          { type: "tool_result", tool_use_id: "call_1", content: [{ message: "ok" }] },
        ],
      },
    ],
    [{ type: "text", text: "System array content" }],
  );
  assert.match(prompt, /System:/);
  assert.match(prompt, /<tool_result/);

  const count = estimateAnthropicInputTokens({
    system: [{ type: "text", text: "a" }],
    messages: [{ role: "user", content: "b" }],
    tools: [{ name: "echo", input_schema: { type: "object" } }],
  });
  assert.equal(typeof count, "number");
  assert.equal(count > 0, true);
});
