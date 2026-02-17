import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";

import { CodexAdapter } from "./adapter.js";

const quietLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

async function createFakeServerScript(): Promise<string> {
  const dir = await mkdtemp(resolve(tmpdir(), "claudex-codex-adapter-test-"));
  const scriptPath = resolve(dir, "fake-codex-server.mjs");

  const script = `
import { existsSync, writeFileSync } from "node:fs";
import readline from "node:readline";

const mode = process.argv[2] ?? "ok";
const markerPath = process.argv[3] ?? "";

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-1" } } });
    return;
  }

  if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } });

    if (mode === "exit_first_turn") {
      const first = markerPath ? !existsSync(markerPath) : true;
      if (first) {
        if (markerPath) writeFileSync(markerPath, "1", "utf8");
        setTimeout(() => process.exit(42), 5);
        return;
      }
    }

    if (mode === "timeout") {
      return;
    }

    setTimeout(() => {
      if (mode === "dual_delta") {
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thread-1", turnId: "turn-1", delta: "ok" } });
        send({ jsonrpc: "2.0", method: "codex/event/agent_message_delta", params: { msg: { threadId: "thread-1", turnId: "turn-1", delta: "ok" } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread-1", turnId: "turn-1", turn: { status: "completed" } } });
        return;
      }

      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thread-1", turnId: "turn-1", delta: "ok" } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread-1", turnId: "turn-1", turn: { status: "completed" } } });
    }, 8);
    return;
  }

  if (msg.method === "turn/interrupt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }

  if (msg.method === "model/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        data: [{ id: "gpt-5.3-codex", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
      },
    });
    return;
  }

  send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

  await writeFile(scriptPath, script, "utf8");
  return scriptPath;
}

test("runTurn restarts runtime once when app-server exits mid-turn", async () => {
  const scriptPath = await createFakeServerScript();
  const markerDir = await mkdtemp(resolve(tmpdir(), "claudex-codex-adapter-marker-"));
  const markerPath = resolve(markerDir, "first-run.marker");

  const adapter = new CodexAdapter({
    codexBin: process.execPath,
    appServerArgs: [scriptPath, "exit_first_turn", markerPath],
    requestTimeoutMs: 200,
    logger: quietLogger,
    maxConcurrentTurns: 1,
  });

  try {
    const result = await adapter.runTurn({
      prompt: "say ok",
    });
    assert.match(result.text, /ok/);
  } finally {
    await adapter.stop();
  }
});

test("runTurn times out when server never completes turn", async () => {
  const scriptPath = await createFakeServerScript();

  const adapter = new CodexAdapter({
    codexBin: process.execPath,
    appServerArgs: [scriptPath, "timeout"],
    requestTimeoutMs: 120,
    logger: quietLogger,
    maxConcurrentTurns: 1,
  });

  try {
    await assert.rejects(
      () => adapter.runTurn({ prompt: "this will timeout" }),
      /Timed out waiting for turn completion/i,
    );
  } finally {
    await adapter.stop();
  }
});

test("runTurn does not duplicate text when both notification families emit deltas", async () => {
  const scriptPath = await createFakeServerScript();

  const adapter = new CodexAdapter({
    codexBin: process.execPath,
    appServerArgs: [scriptPath, "dual_delta"],
    requestTimeoutMs: 200,
    logger: quietLogger,
    maxConcurrentTurns: 1,
  });

  try {
    const result = await adapter.runTurn({
      prompt: "say ok once",
    });
    assert.equal(result.text, "ok");
  } finally {
    await adapter.stop();
  }
});
