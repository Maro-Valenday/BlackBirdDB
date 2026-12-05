/**
 * Normalized, safe error information for the Memory Proxy.
 *
 * This module deliberately does not change the HTTP gateway.  It provides a
 * bounded classification layer that can be adopted by callers without
 * exposing provider bodies, credentials, or request contents.
 */

export type ProxyErrorCategory =
  | "CLIENT_REQUEST_INVALID"
  | "LOCAL_REQUEST_BODY_TOO_LARGE"
  | "LOCAL_METADATA_TOO_LARGE"
  | "WORKSPACE_REDACTION"
  | "WORKSPACE_PAYLOAD_TOO_LARGE"
  | "LOCAL_RATE_LIMIT"
  | "LOCAL_CONCURRENCY_LIMIT"
  | "UPSTREAM_RATE_LIMIT"
  | "UPSTREAM_CONCURRENCY_LIMIT"
  | "UPSTREAM_QUOTA_EXHAUSTED"
  | "UPSTREAM_AUTH_ERROR"
  | "UPSTREAM_PAYLOAD_TOO_LARGE"
  | "UPSTREAM_REQUEST_REJECTED"
  | "UPSTREAM_UNAVAILABLE"
  | "UPSTREAM_TIMEOUT"
  | "NETWORK_DISCONNECTED"
  | "SSE_MALFORMED"
  | "SSE_INCOMPLETE"
  | "SSE_PAYLOAD_TOO_LARGE"
  | "DATABASE_BUSY"
  | "DATABASE_ERROR"
  | "CONTEXT_COMPILATION_ERROR"
  | "DELIVERY_RECORD_FAILED"
  | "INTERNAL_ERROR";

export type ProxyErrorOrigin = "client" | "proxy" | "workspace" | "upstream" | "network" | "stream" | "database" | "delivery" | "internal";

export interface ProxyErrorEnvelope {
  readonly category: ProxyErrorCategory;
  /** Safe public code; never contains provider response text. */
  readonly publicCode: string;
  readonly httpStatus: number;
  readonly origin: ProxyErrorOrigin;
  readonly retryable: boolean;
  readonly upstreamStatus?: number;
  /** Stable reason label for aggregate diagnostics. */
  readonly reasonCode: string;
}

function envelope(category: ProxyErrorCategory, publicCode: string, httpStatus: number, origin: ProxyErrorOrigin, retryable: boolean, reasonCode: string, upstreamStatus?: number): ProxyErrorEnvelope {
  return {
    category,
    publicCode,
    httpStatus,
    origin,
    retryable,
    reasonCode,
    ...(upstreamStatus === undefined ? {} : { upstreamStatus }),
  };
}

function statusFor(upstreamStatus: number | undefined, fallback: number): number {
  return upstreamStatus !== undefined && Number.isInteger(upstreamStatus) && upstreamStatus >= 400 && upstreamStatus <= 599 ? upstreamStatus : fallback;
}

/** Classify a bounded error code/message without retaining the original text. */
export function classifyProxyError(message: string, upstreamStatus?: number): ProxyErrorEnvelope {
  const raw = typeof message === "string" ? message : "";
  const code = raw.slice(0, 160).toUpperCase();
  const lower = raw.slice(0, 512).toLowerCase();

  if (code === "REQUEST_BODY_TOO_LARGE") return envelope("LOCAL_REQUEST_BODY_TOO_LARGE", "REQUEST_BODY_TOO_LARGE", 413, "client", false, "local_body_limit");
  if (code === "REQUEST_METADATA_TOO_LARGE") return envelope("LOCAL_METADATA_TOO_LARGE", "REQUEST_METADATA_TOO_LARGE", 413, "client", false, "local_metadata_limit");
  if (code === "WORKSPACE_PAYLOAD_TOO_LARGE") return envelope("WORKSPACE_PAYLOAD_TOO_LARGE", "WORKSPACE_PAYLOAD_TOO_LARGE", 413, "workspace", false, "workspace_payload_limit");
  if (code === "REQUEST_METADATA_RESTRICTED" || code === "WORKSPACE_REDACTION") return envelope("WORKSPACE_REDACTION", code === "WORKSPACE_REDACTION" ? code : "REQUEST_METADATA_RESTRICTED", 400, "workspace", false, "restricted_data");
  if (code === "REQUEST_CONTENT_ENCODING_UNSUPPORTED") return envelope("CLIENT_REQUEST_INVALID", code, 415, "client", false, "unsupported_content_encoding");
  if (code === "REQUEST_BODY_INVALID" || code === "REQUEST_CONTENT_LENGTH_INVALID" || code === "REQUEST_BODY_LENGTH_MISMATCH" || code === "REQUEST_METADATA_INVALID" || code === "GLOBAL_IDENTITY_REQUIRED" || code === "SESSION_IDENTITY_CONFLICT") return envelope("CLIENT_REQUEST_INVALID", code, 400, "client", false, "request_validation");
  if (code === "LOCAL_RATE_LIMIT" || lower.includes("local rate limit")) return envelope("LOCAL_RATE_LIMIT", "LOCAL_RATE_LIMIT", 429, "proxy", true, "local_rate_limit");
  if (code === "LOCAL_CONCURRENCY_LIMIT" || lower.includes("proxy concurrency limit")) return envelope("LOCAL_CONCURRENCY_LIMIT", "LOCAL_CONCURRENCY_LIMIT", 429, "proxy", true, "local_concurrency_limit");

  if (code === "SSE_MALFORMED" || code === "UPSTREAM_SSE_MALFORMED" || lower.includes("malformed sse") || lower.includes("sse_malformed")) return envelope("SSE_MALFORMED", "SSE_MALFORMED", 502, "stream", false, "malformed_event", upstreamStatus);
  if (code === "SSE_INCOMPLETE" || lower.includes("stream_incomplete") || lower.includes("stream incomplete")) return envelope("SSE_INCOMPLETE", "SSE_INCOMPLETE", 502, "stream", false, "terminal_event_missing", upstreamStatus);
  if (code === "SSE_PAYLOAD_TOO_LARGE" || code === "UPSTREAM_SSE_EVENT_TOO_LARGE" || code === "UPSTREAM_SSE_BUFFER_TOO_LARGE" || lower.includes("sse") && lower.includes("too large")) return envelope("SSE_PAYLOAD_TOO_LARGE", code === "SSE_PAYLOAD_TOO_LARGE" ? code : "SSE_PAYLOAD_TOO_LARGE", 502, "stream", false, "stream_buffer_limit", upstreamStatus);
  if (code === "UPSTREAM_RESPONSE_TOO_LARGE") return envelope("UPSTREAM_PAYLOAD_TOO_LARGE", "UPSTREAM_RESPONSE_TOO_LARGE", 502, "upstream", false, "upstream_response_limit", upstreamStatus);
  if (code === "DATABASE_LOCKED" || lower.includes("sqlite_locked") || lower.includes("database table is locked")) return envelope("DATABASE_BUSY", "DATABASE_LOCKED", 503, "database", true, "database_locked");
  if (code === "DATABASE_BUSY" || lower.includes("sqlite_busy") || lower.includes("database is locked")) return envelope("DATABASE_BUSY", "DATABASE_BUSY", 503, "database", true, "database_busy");
  if (code === "DATABASE_ERROR" || lower.includes("sqlite") || lower.includes("database")) return envelope("DATABASE_ERROR", "DATABASE_ERROR", 503, "database", false, "database_failure");
  if (code === "DELIVERY_RECORD_FAILED" || code === "DURABLE_DELIVERY_STATE_FAILED" || lower.includes("delivery record")) return envelope("DELIVERY_RECORD_FAILED", code === "DURABLE_DELIVERY_STATE_FAILED" ? code : "DELIVERY_RECORD_FAILED", 502, "delivery", false, "delivery_state_failure");
  if (code === "CONTEXT_COMPILATION_ERROR" || lower.includes("context compilation")) return envelope("CONTEXT_COMPILATION_ERROR", "CONTEXT_COMPILATION_ERROR", 502, "workspace", false, "context_compilation_failure");
  if (code === "UPSTREAM_STREAM_IDLE_TIMEOUT" || code === "UPSTREAM_TIMEOUT" || code === "REQUEST_TIMEOUT" || lower.includes("timeout")) return envelope("UPSTREAM_TIMEOUT", "UPSTREAM_TIMEOUT", statusFor(upstreamStatus, 504), "upstream", true, "upstream_timeout", upstreamStatus);
  // Undici/Node's fetch implementation reports several transport failures as
  // the generic `TypeError: fetch failed`.  Treat that as an upstream network
  // outcome and expose only our stable public code.  The caller may already
  // have submitted the request, so recovery code records UNKNOWN separately.
  if (code === "NETWORK_DISCONNECTED" || lower.includes("fetch failed") || lower.includes("network error") || lower.includes("econnreset") || lower.includes("econnrefused") || lower.includes("network disconnected")) return envelope("NETWORK_DISCONNECTED", "NETWORK_DISCONNECTED", 502, "network", true, "network_disconnect", upstreamStatus);

  if (upstreamStatus === 413) return envelope("UPSTREAM_PAYLOAD_TOO_LARGE", "UPSTREAM_REQUEST_BODY_TOO_LARGE", 413, "upstream", false, "upstream_body_limit", upstreamStatus);
  if (upstreamStatus === 429 || code === "UPSTREAM_RATE_LIMIT" || lower.includes("too many requests") || lower.includes("rate limit")) {
    if (lower.includes("quota") || lower.includes("balance") || lower.includes("billing") || lower.includes("insufficient")) return envelope("UPSTREAM_QUOTA_EXHAUSTED", "UPSTREAM_QUOTA_EXHAUSTED", 429, "upstream", false, "quota_exhausted", upstreamStatus ?? 429);
    if (lower.includes("concurr") || lower.includes("parallel")) return envelope("UPSTREAM_CONCURRENCY_LIMIT", "UPSTREAM_CONCURRENCY_LIMIT", 429, "upstream", true, "upstream_concurrency_limit", upstreamStatus ?? 429);
    return envelope("UPSTREAM_RATE_LIMIT", "UPSTREAM_RATE_LIMIT", 429, "upstream", true, "upstream_rate_limit", upstreamStatus ?? 429);
  }
  if (upstreamStatus === 401 || upstreamStatus === 403 || code === "UPSTREAM_AUTH_ERROR") return envelope("UPSTREAM_AUTH_ERROR", "UPSTREAM_AUTH_ERROR", statusFor(upstreamStatus, 502), "upstream", false, "upstream_auth", upstreamStatus);
  if (upstreamStatus === 400 || upstreamStatus === 409 || code === "UPSTREAM_REQUEST_REJECTED") return envelope("UPSTREAM_REQUEST_REJECTED", "UPSTREAM_REQUEST_REJECTED", statusFor(upstreamStatus, 502), "upstream", false, "upstream_rejected", upstreamStatus);
  if (upstreamStatus === 502 || upstreamStatus === 503 || upstreamStatus === 504 || code === "UPSTREAM_UNAVAILABLE") return envelope("UPSTREAM_UNAVAILABLE", "UPSTREAM_UNAVAILABLE", statusFor(upstreamStatus, 503), "upstream", true, "upstream_unavailable", upstreamStatus);

  return envelope("INTERNAL_ERROR", "INTERNAL_ERROR", 502, "internal", false, "internal_error", upstreamStatus);
}
