import assert from "node:assert";
import test from "node:test";
import type { AnthropicMessagesRequest } from "@claudex/protocol-anthropic";

import { applyToolFailureGuard, chunkToolInputForSse, dedupeCapturedToolCalls, summarizeToolResultFailures } from "./index.js";

test("dedupeCapturedToolCalls preserves first occurrences", () => {
  const calls = [
    { callId: "a", tool: "search", arguments: { q: "first" } },
    { callId: "b", tool: "lookup", arguments: { id: 2 } },
    { callId: "a", tool: "search", arguments: { q: "second" } },
  ];

  const deduped = dedupeCapturedToolCalls(calls);

  assert.deepStrictEqual(deduped.map((call) => call.callId), ["a", "b"]);
  assert.deepStrictEqual(deduped[0].arguments, { q: "first" });
  assert.deepStrictEqual(deduped[1].arguments, { id: 2 });
});

test("chunkToolInputForSse produces reconstructable JSON chunks", () => {
  const payload = {
    foo: "bar".repeat(32),
    nested: { value: 42, items: Array.from({ length: 10 }, (_, index) => index) },
  };

  const chunks = chunkToolInputForSse(payload);
  const combined = chunks.join("");

  assert.strictEqual(combined, JSON.stringify(payload));
  assert.ok(chunks.length >= 2);
});

test("summarizeToolResultFailures detects permission-denied tool_result blocks", () => {
  const messages: AnthropicMessagesRequest["messages"] = [
    {
      role: "user",
      content: [
        { type: "text", text: "search the web" },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          is_error: true,
          content: "Permission to use WebSearch has been auto-denied in dontAsk mode.",
        },
      ],
    },
  ];

  const summary = summarizeToolResultFailures(messages);
  assert.equal(summary.errorCount, 1);
  assert.equal(summary.permissionDeniedCount, 1);
});

test("applyToolFailureGuard appends guard text when tool failures exist", () => {
  const guarded = applyToolFailureGuard("User: latest news please", {
    errorCount: 1,
    permissionDeniedCount: 1,
  });

  assert.match(guarded, /One or more prior tool calls failed/i);
  assert.match(guarded, /must not claim successful web\/tool results/i);
});
