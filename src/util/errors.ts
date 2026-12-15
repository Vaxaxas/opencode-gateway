export type ErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "not_found_error"
  | "rate_limit_error"
  | "api_error"
  | "overloaded_error"
  | "unsupported_error";

export class GatewayError extends Error {
  readonly status: number;
  readonly type: ErrorType;
  readonly code?: string;
  readonly param?: string | null;
  readonly retryAfterMs?: number;
  readonly expose: boolean;

  constructor(opts: {
    status: number;
    type?: ErrorType;
    message: string;
    code?: string;
    param?: string | null;
    retryAfterMs?: number;
    expose?: boolean;
  }) {
    super(opts.message);
    this.name = "GatewayError";
    this.status = opts.status;
    this.type = opts.type ?? (opts.status >= 500 ? "api_error" : "invalid_request_error");
    this.code = opts.code;
    this.param = opts.param ?? null;
    this.retryAfterMs = opts.retryAfterMs;
    this.expose = opts.expose ?? opts.status < 500;
  }
}

export function badRequest(message: string, param?: string, code = "invalid_request"): GatewayError {
  return new GatewayError({ status: 400, message, param: param ?? null, code });
}

export function unsupported(message: string, param?: string): GatewayError {
  return new GatewayError({
    status: 400,
    type: "unsupported_error",
    message,
    param: param ?? null,
    code: "unsupported_feature",
  });
}

export function unauthorized(message = "Missing or invalid API key"): GatewayError {
  return new GatewayError({ status: 401, type: "authentication_error", message, code: "invalid_api_key" });
}

export function notFound(message: string): GatewayError {
  return new GatewayError({ status: 404, type: "not_found_error", message, code: "not_found" });
}

export function rateLimited(
  message: string,
  retryAfterMs?: number,
  code = "rate_limit_exceeded",
): GatewayError {
  return new GatewayError({
    status: 429,
    type: "rate_limit_error",
    message,
    code,
    retryAfterMs,
  });
}

export function upstreamError(message: string, status = 502, retryAfterMs?: number): GatewayError {
  return new GatewayError({
    status,
    type: status === 529 ? "overloaded_error" : "api_error",
    message,
    code: "upstream_error",
    retryAfterMs,
    expose: status < 500,
  });
}

export function toGatewayError(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/abort/i.test(message)) {
    return new GatewayError({ status: 499, type: "api_error", message: "Request cancelled", code: "cancelled" });
  }
  return new GatewayError({ status: 500, type: "api_error", message, code: "internal_error", expose: false });
}

export function openAIErrorBody(err: GatewayError): object {
  return {
    error: {
      message: err.expose ? err.message : "Internal server error",
      type: err.type === "unsupported_error" ? "invalid_request_error" : err.type,
      param: err.param ?? null,
      code: err.code ?? null,
    },
  };
}

export function anthropicErrorBody(err: GatewayError): object {
  const type =
    err.type === "unsupported_error"
      ? "invalid_request_error"
      : err.type === "not_found_error"
        ? "not_found_error"
        : err.type;
  return {
    type: "error",
    error: {
      type,
      message: err.expose ? err.message : "Internal server error",
    },
  };
}

export function errorResponse(err: GatewayError, dialect: "openai" | "anthropic", requestId: string): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-request-id": requestId,
    ...(dialect === "anthropic" ? { "request-id": requestId } : {}),
  };
  if (err.retryAfterMs && err.retryAfterMs > 0) {
    headers["retry-after"] = String(Math.max(1, Math.ceil(err.retryAfterMs / 1000)));
  }
  const body = dialect === "anthropic" ? anthropicErrorBody(err) : openAIErrorBody(err);
  return new Response(JSON.stringify(body), { status: err.status, headers });
}
