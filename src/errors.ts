/** The error tree. Every error the API sends (gateway or Catalyst) is one envelope and becomes one of these classes. */

export class FalcoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class APIConnectionError extends FalcoreError {
  constructor(message = "Connection error.", options?: { cause?: unknown }) {
    super(message, options);
  }
}

export class APITimeoutError extends APIConnectionError {
  constructor(options?: { cause?: unknown }) {
    super("Request timed out.", options);
  }
}

/** The caller aborted (AbortSignal). Not retried. */
export class APIUserAbortError extends FalcoreError {
  constructor() {
    super("Request was aborted.");
  }
}

export interface ErrorFields {
  status: number | undefined;
  code?: string | undefined;
  retryable?: boolean;
  requestId?: string | undefined;
  details?: unknown;
  headers?: Headers | undefined;
  body?: unknown;
}

/** The API answered with an error. `code` is the stable machine-readable name: branch on it, never on `message`. */
export class APIStatusError extends FalcoreError {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly retryable: boolean;
  readonly requestId: string | undefined;
  readonly details: unknown;
  readonly headers: Headers | undefined;
  readonly body: unknown;

  constructor(message: string, f: ErrorFields) {
    super(message);
    this.status = f.status;
    this.code = f.code;
    this.retryable = f.retryable ?? false;
    this.requestId = f.requestId;
    this.details = f.details;
    this.headers = f.headers;
    this.body = f.body;
  }

  override toString(): string {
    const bits = [this.status, this.code, this.message].filter(Boolean).join(" ");
    return this.requestId ? `${bits} (request ${this.requestId})` : bits;
  }
}

/** 400 or 422: the request is malformed. `details` lists the invalid fields. */
export class InvalidRequestError extends APIStatusError {}
export class AuthenticationError extends APIStatusError {}
/** 402 `QUOTA_EXCEEDED`: the balance is used up. Never retried. */
export class QuotaExceededError extends APIStatusError {}
export class PermissionDeniedError extends APIStatusError {}
export class NotFoundError extends APIStatusError {}
export class ConflictError extends APIStatusError {}
export class PayloadTooLargeError extends APIStatusError {}
export class RateLimitError extends APIStatusError {
  readonly retryAfter: number | undefined;
  constructor(message: string, f: ErrorFields & { retryAfter?: number | undefined }) {
    super(message, f);
    this.retryAfter = f.retryAfter;
  }
}
export class InternalServerError extends APIStatusError {}
export class UpstreamError extends InternalServerError {}
/** An asynchronous request ended `failed` with a code that has no class of its own. */
export class JobFailedError extends APIStatusError {}
export class JobCancelledError extends FalcoreError {
  constructor(readonly requestId: string) {
    super(`Request ${requestId} was cancelled.`);
  }
}
export class JobTimeoutError extends FalcoreError {
  constructor(readonly requestId: string, seconds: number) {
    super(`Request ${requestId} did not finish within ${seconds} s.`);
  }
}
export class WebhookVerificationError extends FalcoreError {}

type Ctor = new (message: string, f: ErrorFields & { retryAfter?: number | undefined }) => APIStatusError;
const BY_STATUS: Record<number, Ctor> = {
  400: InvalidRequestError, 401: AuthenticationError, 402: QuotaExceededError, 403: PermissionDeniedError, 404: NotFoundError,
  409: ConflictError, 413: PayloadTooLargeError, 422: InvalidRequestError,
};
const BY_CODE: Record<string, Ctor> = {
  INVALID_REQUEST: InvalidRequestError, UNAUTHORIZED: AuthenticationError, KEY_EXPIRED: AuthenticationError, QUOTA_EXCEEDED: QuotaExceededError,
  FORBIDDEN: PermissionDeniedError, ACCESS_DENIED: PermissionDeniedError, ACCOUNT_PENDING: PermissionDeniedError, NOT_FOUND: NotFoundError,
  CONFLICT: ConflictError, PAYLOAD_TOO_LARGE: PayloadTooLargeError, RATE_LIMITED: RateLimitError, CONCURRENCY_LIMIT: RateLimitError,
  UPSTREAM_ERROR: UpstreamError, UPSTREAM_UNAVAILABLE: UpstreamError,
};
const STATUS_FOR_CODE: Record<string, number> = {
  QUOTA_EXCEEDED: 402, RATE_LIMITED: 429, CONCURRENCY_LIMIT: 429, UNAUTHORIZED: 401, KEY_EXPIRED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, INVALID_REQUEST: 422,
};

/** `Retry-After` / `retry-after-ms` in seconds (delta-seconds form only). */
export function parseRetryAfter(headers: Headers | undefined): number | undefined {
  if (!headers) return undefined;
  for (const [name, div] of [["retry-after-ms", 1000], ["retry-after", 1]] as const) {
    const raw = headers.get(name);
    if (raw === null) continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n / div;
  }
  return undefined;
}

/** Build the right error from a decoded body: the envelope, a bare error body (a stream `error` frame) or the older `{error, message}` shape. */
export function errorFromBody(body: unknown, opts: { status?: number | undefined; headers?: Headers | undefined; requestId?: string | undefined }): APIStatusError {
  let code: string | undefined;
  let message = "";
  let retryable: boolean | undefined;
  let details: unknown;
  let requestId = opts.requestId;
  let status = opts.status;
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    requestId = (typeof b.request_id === "string" ? b.request_id : undefined) ?? requestId;
    const inner = b.error !== undefined ? b.error : b;
    if (inner && typeof inner === "object") {
      const e = inner as Record<string, unknown>;
      code = typeof e.code === "string" ? e.code : undefined;
      message = typeof e.message === "string" ? e.message : "";
      retryable = typeof e.retryable === "boolean" ? e.retryable : undefined;
      details = e.details;
    } else {
      code = typeof b.error === "string" ? b.error : undefined;
      message = typeof b.message === "string" ? b.message : "";
    }
  }
  if (status === undefined && code) status = STATUS_FOR_CODE[code];
  const Cls = (code && BY_CODE[code]) || (status !== undefined && BY_STATUS[status]) || (status === 429 ? RateLimitError : (status ?? 0) >= 500 ? InternalServerError : APIStatusError);
  if (!message) message = status ? `HTTP ${status}` : "Request failed.";
  retryable ??= (status ?? 0) >= 500 || status === 408 || status === 429;
  return new Cls(message, { status, code, retryable, requestId, details, headers: opts.headers, body, retryAfter: parseRetryAfter(opts.headers) });
}
