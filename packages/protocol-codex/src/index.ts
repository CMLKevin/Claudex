import { randomUUID } from "node:crypto";

export type JsonRpcId = string | number;

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
};

export type JsonRpcNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
};

export type JsonRpcSuccess = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
};

export type JsonRpcFailure = {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
};

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcSuccess | JsonRpcFailure;

export type CodexReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type CodexDynamicToolSpec = {
  name: string;
  description: string;
  inputSchema: unknown;
};

export function makeRpcId(): string {
  return randomUUID();
}

export function isRpcRequest(message: JsonRpcMessage): message is JsonRpcRequest {
  return "id" in message && "method" in message;
}

export function isRpcNotification(message: JsonRpcMessage): message is JsonRpcNotification {
  return "method" in message && !("id" in message);
}

export function isRpcSuccess(message: JsonRpcMessage): message is JsonRpcSuccess {
  return "id" in message && "result" in message;
}

export function isRpcFailure(message: JsonRpcMessage): message is JsonRpcFailure {
  return "error" in message;
}

export function encodeContentLengthMessage(payload: JsonRpcMessage): Buffer {
  return Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
}

export class ContentLengthMessageParser {
  private buffer = Buffer.alloc(0);
  private readonly maxBufferBytes: number;

  constructor(maxBufferBytes = 8 * 1024 * 1024) {
    this.maxBufferBytes = maxBufferBytes;
  }

  push(chunk: Buffer): JsonRpcMessage[] {
    const nextSize = this.buffer.byteLength + chunk.byteLength;
    if (nextSize > this.maxBufferBytes) {
      this.buffer = Buffer.alloc(0);
      throw new Error(`JSON-RPC parser buffer exceeded limit (${this.maxBufferBytes} bytes)`);
    }

    this.buffer = Buffer.concat([this.buffer, chunk]);
    const out: JsonRpcMessage[] = [];

    while (true) {
      const leading = this.buffer.subarray(0, 20).toString("utf8");
      if (leading.startsWith("Content-Length:")) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) {
          break;
        }

        const headerRaw = this.buffer.subarray(0, headerEnd).toString("utf8");
        const headers = this.parseHeaders(headerRaw);
        const contentLengthValue = headers["content-length"];
        if (!contentLengthValue) {
          throw new Error(`Missing Content-Length header. Headers: ${headerRaw}`);
        }
        const contentLength = Number.parseInt(contentLengthValue, 10);
        if (!Number.isFinite(contentLength) || contentLength < 0) {
          throw new Error(`Invalid Content-Length value: ${contentLengthValue}`);
        }

        const totalLength = headerEnd + 4 + contentLength;
        if (this.buffer.byteLength < totalLength) {
          break;
        }

        const body = this.buffer.subarray(headerEnd + 4, totalLength).toString("utf8");
        this.buffer = this.buffer.subarray(totalLength);
        out.push(this.parseJson(body));
        continue;
      }

      const newline = this.buffer.indexOf("\n");
      if (newline < 0) {
        break;
      }

      const line = this.buffer.subarray(0, newline).toString("utf8").trim();
      this.buffer = this.buffer.subarray(newline + 1);
      if (line.length === 0) {
        continue;
      }
      out.push(this.parseJson(line));
    }

    return out;
  }

  private parseJson(body: string): JsonRpcMessage {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch (error) {
      throw new Error(`Failed to parse JSON-RPC body: ${String(error)}. Raw body: ${body}`);
    }
    return parsed as JsonRpcMessage;
  }

  private parseHeaders(raw: string): Record<string, string> {
    const headers: Record<string, string> = {};
    const lines = raw.split("\r\n");
    for (const line of lines) {
      const idx = line.indexOf(":");
      if (idx < 0) {
        continue;
      }
      const key = line.slice(0, idx).trim().toLowerCase();
      const value = line.slice(idx + 1).trim();
      headers[key] = value;
    }
    return headers;
  }
}

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
