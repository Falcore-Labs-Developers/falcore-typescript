/** Response and request shapes. Field names are the wire names (snake_case), like the API. Unknown fields are kept. */

export type Status = "queued" | "running" | "needs_input" | "completed" | "failed" | "cancelled";

export interface FalcoreFile {
  file_id: string;
  kind: string;
  role?: string | null;
  format?: string | null;
  duration?: number | null;
  size_bytes?: number | null;
  plumes?: number;
  expires_at?: string | null;
  /** Filled in by the SDK, so `catalyst.download(file)` needs no session id. */
  session_id?: string | null;
  [extra: string]: unknown;
}

export interface Usage {
  plumes: number;
  pricing_version?: string;
}

export interface ErrorInfo {
  code: string;
  message: string;
  retryable: boolean;
  details?: unknown;
}

/** Every non-stream answer. `data` is route specific. */
export interface Envelope<D = Record<string, unknown>> {
  success: boolean;
  request_id: string;
  service?: string;
  session_id?: string | null;
  status: Status;
  data: D;
  files: FalcoreFile[];
  usage: Usage;
  error: ErrorInfo | null;
}

export type FrameEvent =
  | "started" | "progress" | "narration" | "message" | "plan" | "sound" | "file" | "tool_call" | "needs_video"
  | "usage" | "done" | "error" | "cancelled" | "accepted" | "connected" | "pong" | (string & {});

/** One stream event (server-sent events or WebSocket). `data` depends on `event`. */
export interface Frame {
  event: FrameEvent;
  service?: string;
  session_id?: string | null;
  request_id?: string;
  timestamp?: string;
  data: Record<string, unknown>;
  seq?: number;
  id?: string | number;
}

/**
 * A tool the agent asks your editor to run (a `tool_call` frame). With `capabilities.multi_call`, one turn can carry several; those share a
 * `batch_id` and have a 1-based `sequence` and the `total`. Run them in `sequence` order.
 */
export interface ToolCall {
  tool_name: string;
  tool_call_id?: string | null;
  arguments: Record<string, unknown>;
  /** What to download before running the call: ids and metadata only, no URL (see `POST /v1/download`). */
  files: FalcoreFile[];
  /** Multi-call turns only: the id the calls of one turn share. */
  batch_id?: string;
  /** Multi-call turns only: 1-based position in the batch. */
  sequence?: number;
  /** Multi-call turns only: how many calls the batch has. */
  total?: number;
  /** The `sequence` of the call in this batch that must succeed before this one, or null/absent. */
  depends_on?: number | null;
}

/** What you report after running a tool. `success` must be a real boolean (the server rejects `"yes"` or `1`). */
export interface ToolResult {
  success: boolean;
  data?: Record<string, unknown> | null;
  error?: string | null;
}

/** One answer to one `tool_call`: the `client_tool_results` array of `chat.create` takes a list of these. */
export interface ToolCallResult {
  tool_call_id: string | null | undefined;
  result: ToolResult;
}

/** What a client can do beyond one tool call per turn. Sent with the tool registration. */
export interface ToolCapabilities {
  /** Ask for several tool calls in one turn (honoured only where the server has `CLIENT_TOOL_MULTI_CALL` on). */
  multi_call?: boolean;
  /** The most calls you will run from one turn: 1 to 64 (the server default is 16). */
  max_calls?: number;
}

export interface Chunk { id: string; index: number; start_seconds: number; end_seconds: number; context?: string | null }
export interface Track {
  id: string; kind?: string | null; layer?: number | null; chunk_id?: string | null; file_id?: string | null;
  start_seconds: number; end_seconds: number; trim_start_seconds: number; trim_end_seconds: number; prompt?: string | null;
}
export interface Timeline { chunks: Chunk[]; tracks: Track[] }

export interface DownloadLink { url: string; expires_at?: string | null; file_id?: string | null }

export interface AccountUsage {
  key: { id?: string; prefix?: string; mode?: "live" | "test"; via?: "key" | "token" };
  period?: string;
  plumes: { remaining: number; used: number; exhausted: boolean; exhausted_at: number | null };
  requests: number;
  by_route?: Record<string, { requests: number; plumes: number }>;
  limits: { requests_per_minute?: number; concurrent_requests?: number };
  prices?: Record<string, number>;
  webhook_configured?: boolean;
}

export interface BrowserToken { token: string; expires_at: number; expires_in: number; scopes: string[]; origin?: string | null; mode: "live" | "test" }

export interface UploadPlan {
  upload_id: string;
  part_size_bytes: number;
  part_count: number;
  parts_received?: number[];
  parts_missing: number[];
  [extra: string]: unknown;
}

export interface Page<T> { items: T[]; next_cursor: string | null }

/** Accessors for the common parts of an envelope. */
export function replyOf(env: Envelope): string | undefined {
  const d = env.data as Record<string, unknown> | null;
  for (const k of ["reply", "message", "text"]) if (typeof d?.[k] === "string") return d[k] as string;
  return undefined;
}

export function planMarkdownOf(env: Envelope): string | undefined {
  const d = env.data as Record<string, unknown> | null;
  const plan = d?.plan as { markdown?: unknown } | undefined;
  if (typeof plan?.markdown === "string") return plan.markdown;
  if (typeof d?.plan_markdown === "string") return d.plan_markdown;
  return undefined;
}

export function fileOfFrame(f: Frame): FalcoreFile | undefined {
  if (f.event === "file" && typeof f.data.file_id === "string") return f.data as FalcoreFile;
  if (f.event === "sound" && f.data.file && typeof (f.data.file as FalcoreFile).file_id === "string") return f.data.file as FalcoreFile;
  return undefined;
}
