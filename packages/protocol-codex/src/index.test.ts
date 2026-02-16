import test from "node:test";
import assert from "node:assert/strict";
import { ContentLengthMessageParser, encodeContentLengthMessage } from "./index.js";

test("parses newline-delimited JSON-RPC", () => {
  const parser = new ContentLengthMessageParser();
  const messageA = encodeContentLengthMessage({ jsonrpc: "2.0", id: "1", method: "ping" });
  const messageB = encodeContentLengthMessage({ jsonrpc: "2.0", id: "2", result: { ok: true } });

  const out = parser.push(Buffer.concat([messageA, messageB]));
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { jsonrpc: "2.0", id: "1", method: "ping" });
  assert.deepEqual(out[1], { jsonrpc: "2.0", id: "2", result: { ok: true } });
});

test("parses content-length framed JSON-RPC fallback", () => {
  const parser = new ContentLengthMessageParser();
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "x", method: "pong" }), "utf8");
  const framed = Buffer.concat([
    Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "utf8"),
    body,
  ]);

  const out = parser.push(framed);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], { jsonrpc: "2.0", id: "x", method: "pong" });
});
