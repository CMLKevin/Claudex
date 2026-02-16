import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";

const execFileAsync = promisify(execFile);

test("claudex status command returns JSON", async () => {
  const cliPath = resolve(process.cwd(), "../claudex-cli/dist/index.js");
  const { stdout } = await execFileAsync("node", [cliPath, "status"], {
    timeout: 60_000,
  });

  const parsed = JSON.parse(stdout);
  assert.equal(typeof parsed.now, "string");
  assert.equal(typeof parsed.state_path, "string");
  assert.equal(typeof parsed.log_path, "string");
});
