import test from "node:test";
import assert from "node:assert/strict";
import { anthropicConversationToPrompt, roughTokenCount } from "./index.js";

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
