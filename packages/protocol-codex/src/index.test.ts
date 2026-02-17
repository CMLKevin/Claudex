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

test("throws when parser buffer exceeds configured max bytes", () => {
  const parser = new ContentLengthMessageParser(64);
  assert.throws(
    () => parser.push(Buffer.from("x".repeat(65), "utf8")),
    /buffer exceeded limit/i,
  );
});

test("throws on invalid Content-Length header value", () => {
  const parser = new ContentLengthMessageParser();
  const framed = Buffer.from("Content-Length: nope\r\n\r\n{}", "utf8");
  assert.throws(
    () => parser.push(framed),
    /Invalid Content-Length value/i,
  );
});

test("supports incremental content-length chunks", () => {
  const parser = new ContentLengthMessageParser();
  const payload = JSON.stringify({ jsonrpc: "2.0", id: "p", method: "ping" });
  const framed = Buffer.from(`Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`, "utf8");

  const first = parser.push(framed.subarray(0, 10));
  const second = parser.push(framed.subarray(10, 28));
  const third = parser.push(framed.subarray(28));

  assert.equal(first.length, 0);
  assert.equal(second.length, 0);
  assert.equal(third.length, 1);
  assert.deepEqual(third[0], { jsonrpc: "2.0", id: "p", method: "ping" });
});
