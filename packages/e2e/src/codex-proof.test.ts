import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";

import { startClaudexGateway } from "@claudex/claudex-gateway";

const execFileAsync = promisify(execFile);

const quietLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

type HealthPayload = {
  ok: boolean;
  model: string;
  effort: string;
  report: {
    model_id: string;
    effort: string;
    auth_ok: boolean;
    model_ok: boolean;
    dynamic_tools_ok: boolean;
    stream_ok: boolean;
    supports_reasoning_high: boolean;
  };
};

async function codexBinaryAvailable(): Promise<boolean> {
  try {
    await execFileAsync("codex", ["--version"], { timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

test("live codex proof: gateway health and roundtrip are backed by codex", { timeout: 240_000 }, async (t) => {
  if (process.env.CLAUDEX_LIVE_PROOF !== "1") {
    t.skip("Set CLAUDEX_LIVE_PROOF=1 to run live Codex proof test.");
    return;
  }

  if (!(await codexBinaryAvailable())) {
    t.skip("codex binary not found in PATH.");
    return;
  }

  const gateway = await startClaudexGateway({
    logger: quietLogger,
    codexBin: "codex",
    cwd: process.cwd(),
    apiKey: "",
  });

  try {
    assert.equal(gateway.report.model_id, "gpt-5.3-codex");
    assert.equal(gateway.report.effort, "high");
    assert.equal(gateway.report.auth_ok, true);
    assert.equal(gateway.report.model_ok, true);
    assert.equal(gateway.report.dynamic_tools_ok, true);
    assert.equal(gateway.report.stream_ok, true);
    assert.equal(gateway.report.supports_reasoning_high, true);

    const baseUrl = `http://${gateway.host}:${gateway.port}`;

    const healthResponse = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthResponse.status, 200);
    const health = (await healthResponse.json()) as HealthPayload;
    assert.equal(health.ok, true);
    assert.equal(health.report.model_id, "gpt-5.3-codex");
    assert.equal(health.report.effort, "high");

    const sentinel = "CX_PROOF_SENTINEL_91A2";
    const messageResponse = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-opus-4-6",
        max_tokens: 64,
        messages: [
          {
            role: "user",
            content: `Return exactly this token and nothing else: ${sentinel}`,
          },
        ],
      }),
    });

    assert.equal(messageResponse.status, 200);
    const messagePayload = (await messageResponse.json()) as {
      type: string;
      role: string;
      content: Array<{ type?: string; text?: string }>;
    };

    assert.equal(messagePayload.type, "message");
    assert.equal(messagePayload.role, "assistant");
    assert.ok(Array.isArray(messagePayload.content));
    assert.equal(messagePayload.content[0]?.type, "text");

    const text = (messagePayload.content[0]?.text ?? "").trim();
    assert.ok(text.includes(sentinel), `expected assistant text to include sentinel ${sentinel}, got: ${text}`);
  } finally {
    await gateway.close();
  }
});
