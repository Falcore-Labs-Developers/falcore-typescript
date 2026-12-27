import { BaseClient, type ClientOptions } from "./core.js";
import { ClientToolRunner, Realtime, SoundDesign, type ToolRunnerOptions } from "./lib.js";
import { Assets, Chat, Composer, Files, Requests, Sessions, Tokens, Tools, Uploads, UsageResource, Wave, Webhooks } from "./resources.js";

export interface FalcoreOptions extends ClientOptions {
  /** A WebSocket constructor for `realtime` (Node < 22). */
  WebSocket?: ConstructorParameters<typeof Realtime>[1];
}

/**
 * ```ts
 * const client = new Falcore();                       // reads FALCORE_API_KEY
 * const r = await client.wave.generate({ session_id: "s", prompt: "rain on a tin roof" });
 * ```
 */
export class Falcore extends BaseClient {
  readonly chat = new Chat(this);
  readonly wave = new Wave(this);
  readonly composer = new Composer(this);
  readonly assets = new Assets(this);
  readonly uploads = new Uploads(this);
  readonly files = new Files(this);
  readonly requests = new Requests(this);
  readonly sessions = new Sessions(this);
  readonly tools = new Tools(this);
  readonly usage = new UsageResource(this);
  readonly tokens = new Tokens(this);
  readonly webhooks = new Webhooks(this);
  readonly realtime: Realtime;
  readonly soundDesign = new SoundDesign(this);

  constructor(opts: FalcoreOptions = {}) {
    super(opts);
    this.realtime = new Realtime(this, opts.WebSocket);
  }

  toolRunner(clientId: string, opts?: ToolRunnerOptions): ClientToolRunner {
    return new ClientToolRunner(this, clientId, opts);
  }
}
