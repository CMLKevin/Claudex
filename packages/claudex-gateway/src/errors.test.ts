import assert from "node:assert/strict";
import test from "node:test";

import { anthroError } from "./errors.js";

test("anthroError includes code and request id when provided", () => {
  const envelope = anthroError(
    "api_error",
    "boom",
    "UPSTREAM_RUNTIME_ERROR",
    "req_123",
    { retryable: true },
  );

  assert.equal(envelope.type, "error");
  assert.equal(envelope.error.type, "api_error");
  assert.equal(envelope.error.message, "boom");
  assert.equal(envelope.error.code, "UPSTREAM_RUNTIME_ERROR");
  assert.equal(envelope.error.request_id, "req_123");
  assert.deepEqual(envelope.error.details, { retryable: true });
});
