import type { CodexDynamicToolSpec, CodexReasoningEffort } from "@claudex/protocol-codex";

export type DiagnosticDetail = {
  code: string;
  component: string;
  summary: string;
  details: string;
  suggested_fix: string;
  raw_protocol_snippet?: string;
};

export type CapabilityProbeReport = {
  auth_ok: boolean;
  model_ok: boolean;
  dynamic_tools_ok: boolean;
  stream_ok: boolean;
  supports_v2_turn_start: boolean;
  supports_dynamic_tools: boolean;
  supports_reasoning_high: boolean;
  model_id: string;
  effort: CodexReasoningEffort;
  checked_at: string;
  diagnostics: DiagnosticDetail[];
};

export type DynamicToolCall = {
  threadId: string;
  turnId: string;
  callId: string;
  tool: string;
  arguments: unknown;
};

export type DynamicToolResult = {
  success: boolean;
  contentItems: Array<
    | {
        type: "inputText";
        text: string;
      }
    | {
        type: "inputImage";
        imageUrl: string;
      }
  >;
};

export type AdapterApprovalMode = "never" | "ask" | "always";

export type AdapterSandboxMode = "danger-full-access" | "workspace-write" | "read-only";

export type AdapterUserInputRequest = {
  method: "item/tool/requestUserInput";
  params: unknown;
  threadId?: string;
  turnId?: string;
};

export type AdapterApprovalRequest = {
  method:
    | "item/commandExecution/requestApproval"
    | "item/fileChange/requestApproval"
    | "execCommandApproval"
    | "applyPatchApproval";
  params: unknown;
  threadId?: string;
  turnId?: string;
};

export type AdapterApprovalResponse = {
  decision: string;
  [key: string]: unknown;
};

export type RunTurnOptions = {
  prompt: string;
  dynamicTools?: CodexDynamicToolSpec[];
  captureToolCalls?: boolean;
  maxCapturedToolCalls?: number;
  approvalMode?: AdapterApprovalMode;
  sandboxMode?: AdapterSandboxMode;
  outputSchema?: unknown;
  summary?: string | null;
  collaborationMode?: unknown;
  abortSignal?: AbortSignal;
  defaultUserInputAnswers?: Record<string, string>;
  onRequestUserInput?: (request: AdapterUserInputRequest) => Promise<Record<string, string>>;
  onApprovalRequest?: (request: AdapterApprovalRequest) => Promise<AdapterApprovalResponse | null>;
  shouldCaptureToolCall?: (call: DynamicToolCall) => boolean;
  onDynamicToolCall?: (call: DynamicToolCall) => Promise<DynamicToolResult>;
  onTextDelta?: (delta: string) => void;
};

export type RunTurnResult = {
  threadId: string;
  turnId: string;
  text: string;
  capturedToolCalls: DynamicToolCall[];
  rawItems: unknown[];
};

export type AdapterLogger = {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
};

export type CodexAdapterOptions = {
  codexBin?: string;
  appServerArgs?: string[];
  cwd?: string;
  model?: string;
  reasoningEffort?: CodexReasoningEffort;
  logger?: AdapterLogger;
  requestTimeoutMs?: number;
  maxConcurrentTurns?: number;
  approvalMode?: AdapterApprovalMode;
  sandboxMode?: AdapterSandboxMode;
  defaultUserInputAnswers?: Record<string, string>;
};
