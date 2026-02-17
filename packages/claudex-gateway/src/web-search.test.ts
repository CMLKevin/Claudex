import assert from "node:assert";
import test from "node:test";

import { normalizeWebSearchInput, validateWebSearchInput } from "./tools/web-search.js";

test("validateWebSearchInput rejects conflicting domain filters", () => {
  const input = normalizeWebSearchInput({
    query: "climate change",
    allowed_domains: ["example.com"],
    blocked_domains: ["news.example.com"],
  });

  assert.throws(() => validateWebSearchInput(input), /cannot both be set/i);
});

test("normalizeWebSearchInput clamps max_results and trims query", () => {
  const input = normalizeWebSearchInput({
    query: "   latest codex release   ",
    max_results: 999,
  });

  assert.equal(input.query, "latest codex release");
  assert.equal(input.maxResults, 10);
});
