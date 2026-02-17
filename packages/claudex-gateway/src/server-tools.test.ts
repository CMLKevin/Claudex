import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";

import { executeServerTool } from "./tools/server-tools.js";

const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

test("bash server tool is blocked when approval_mode is not always", async () => {
  const result = await executeServerTool("bash_20250124", { command: "echo hi" }, {
    requestId: "req",
    callId: "call",
    logger,
    usageByTool: new Map(),
    cwd: process.cwd(),
    approvalMode: "never",
  });

  assert.equal(result.success, false);
  assert.match(result.text, /approval_mode=never/);
});

test("bash server tool executes command when approval_mode is always", async () => {
  const result = await executeServerTool("bash_20250124", { command: "printf 'ok'" }, {
    requestId: "req",
    callId: "call",
    logger,
    usageByTool: new Map(),
    cwd: process.cwd(),
    approvalMode: "always",
  });

  assert.equal(result.success, true);
  assert.match(result.text, /stdout: ok/);
});

test("text_editor create and view work within cwd", async () => {
  const dir = await mkdtemp(resolve(tmpdir(), "claudex-text-editor-"));
  const target = "notes/test.txt";

  const created = await executeServerTool("text_editor_20250124", {
    command: "create",
    path: target,
    file_text: "line-a\nline-b",
  }, {
    requestId: "req",
    callId: "call1",
    logger,
    usageByTool: new Map(),
    cwd: dir,
    approvalMode: "always",
  });

  assert.equal(created.success, true);

  const viewed = await executeServerTool("text_editor_20250124", {
    command: "view",
    path: target,
    start_line: 1,
    end_line: 2,
  }, {
    requestId: "req",
    callId: "call2",
    logger,
    usageByTool: new Map(),
    cwd: dir,
    approvalMode: "never",
  });

  assert.equal(viewed.success, true);
  assert.match(viewed.text, /1: line-a/);
  assert.match(viewed.text, /2: line-b/);

  const raw = await readFile(resolve(dir, target), "utf8");
  assert.equal(raw, "line-a\nline-b");
});
