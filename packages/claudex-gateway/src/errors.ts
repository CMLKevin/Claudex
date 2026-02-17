export type GatewayErrorCode =
  | "AUTH_INVALID_API_KEY"
  | "REQUEST_VALIDATION_FAILED"
  | "TOOL_CHOICE_UNKNOWN"
  | "SERVICE_UNAVAILABLE"
  | "UPSTREAM_RUNTIME_ERROR"
  | "STREAM_RUNTIME_ERROR";

export type GatewayErrorEnvelope = {
  type: "error";
  error: {
    type: string;
    message: string;
    code?: GatewayErrorCode;
    request_id?: string;
    details?: unknown;
  };
};

export function anthroError(
  type: string,
  message: string,
  code?: GatewayErrorCode,
  requestId?: string,
  details?: unknown,
): GatewayErrorEnvelope {
  return {
    type: "error",
    error: {
      type,
      message,
      ...(code ? { code } : {}),
      ...(requestId ? { request_id: requestId } : {}),
      ...(details !== undefined ? { details } : {}),
    },
  };
}
