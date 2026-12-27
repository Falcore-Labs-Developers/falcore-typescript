export {
  Catalyst, Composer, Generation, Wave, DEFAULT_FORMAT,
  type CatalystOptions, type ChatOptions, type ComposeOptions, type DownloadAllOptions, type DownloadOptions, type JobOptions, type LinkOptions, type RegenerateOptions, type Target, type WaveOptions,
} from "./catalyst.js";
export { CatalystMCP, MCP_CLIENTS, MCP_URL, type CatalystMCPOptions, type McpClient } from "./mcp.js";
export {
  CatalystTools, DEFAULT_CLIENT_ID, Tool, asDefinitions, scopeId,
  type ParamSpec, type RegisterToolsOptions, type RegisteredTool, type ToolLike, type ToolOptions, type ToolRegistration, type ToolScope,
} from "./tools.js";
export { Falcore, Falcore as default, type FalcoreOptions } from "./client.js";
export { APIPromise, type ClientOptions, type RequestOptions } from "./core.js";
export * from "./errors.js";
export { Job } from "./jobs.js";
export * from "./models.js";
export { SSEDecoder, Stream, finalFromFrames, frameFromEvent } from "./streaming.js";
export {
  ClientToolRunner, Connection, Realtime, SoundDesign, SKIPPED_DEPENDENCY, orderCalls, toolResult,
  type Approve, type ScoreResult, type ToolContext, type ToolHandler, type ToolOutcome, type ToolRunnerOptions,
} from "./lib.js";
export { EDITOR_CAPABILITIES, EDITOR_PROTOCOL, EDITOR_PROTOCOL_VERSION, EDITOR_TOOLS, EDITOR_TOOL_NAMES } from "./editor-protocol.js";
export {
  cleanEditorContext, frameSeconds, geometryOf, mediaToSequence, sequenceToMedia, snapToFrame,
  type EditorClip, type EditorContext, type Geometry, type Timebase, type VideoClip,
} from "./editor.js";
export { MIN_VISIBLE_SECONDS, applyTrim, placementItem, replacementItems, trimmedClips, type TrimmedClip } from "./timeline.js";
export { checkCapabilities, checkToolResults } from "./resources.js";
export { verifyWebhook, type ChatParams, type ComposeParams, type FileInput, type RegenerateParams, type ToolDef, type UploadParams, type WaveParams } from "./resources.js";
export { VERSION } from "./version.js";

export * as validate from "./validate.js";
