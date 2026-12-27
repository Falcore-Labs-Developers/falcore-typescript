/**
 * A simple sound-design editor driven by the SDK's tool loop.
 *
 * The editor is an in-memory timeline with the 11 tools of the Falcore editor protocol (`EDITOR_TOOLS`) plus a few extras a sound
 * designer reaches for (`list_tracks`, `add_track`, `rename_track`, `trim_clip`, `split_clip`, `export_stems`). It is sound design
 * only: there are no video-editing tools, because the picture is fixed and Catalyst never edits it.
 *
 * What it shows:
 *   1. Registering the tools with `capabilities: { multi_call, max_calls }` so one turn can carry several calls.
 *   2. Answering a multi-call turn: calls run in `sequence` order, a call whose dependency failed is answered
 *      "skipped: dependency failed", and every answer goes back in one `client_tool_results` array.
 *   3. Downloading the files of a call with `ctx.download` (`POST /v1/download`, then the short-lived link).
 *   4. Placing sounds with `trim_start_seconds` APPLIED: the clip plays the file from the trim, not from its start.
 *   5. Sending `editor_context` with geometry (`timebase`, `sample_rate`, `video_clip`) so media time maps to sequence time.
 *   6. Redoing ONE stem (`catalyst.regenerate`) and swapping only that clip.
 *
 *   FALCORE_API_KEY=fal_test_... npx tsx examples/sound-design-editor.ts ./video.mp4 "Add sound design"
 *
 * Inside this repository the import below is mapped to `src/`; in your project it is the published package.
 */
import {
  Catalyst, EDITOR_CAPABILITIES, EDITOR_TOOLS, Tool, geometryOf, mediaToSequence, replacementItems, sequenceToMedia, toolResult,
  type EditorContext, type FalcoreFile, type ToolCall, type ToolContext, type ToolDef, type ToolHandler, type ToolResult,
} from "falcore";

type Args = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
/** A handler whose arguments are read loosely: the server has already checked them against the tool's schema. */
type LooseHandler = (call: Omit<ToolCall, "arguments"> & { arguments: Args }, ctx: ToolContext) => unknown | Promise<unknown>;
const loose = (h: Record<string, LooseHandler>): Record<string, ToolHandler> => h as unknown as Record<string, ToolHandler>;

/** One clip on the editor's timeline. Times are SEQUENCE seconds; the tools speak media seconds of the video and are mapped on the way in and out. */
export interface EditorClip {
  clip_id: string;
  track_id: string;        // Catalyst's trk_ id (repeats across chunks); the editor keeps it with the clip
  file_id: string;
  kind: string;
  lane: string;
  start: number;           // where the trimmed clip begins, sequence seconds
  source_in: number;       // where in the file it starts playing (trim_start_seconds applied)
  visible: number;         // how long it is heard
  gain_db: number;
  fade_in: number;
  fade_out: number;
  muted: boolean;
  bytes: number;
  crossfade?: boolean;
  keyframes: Array<{ from: number; to: number; reduce_db: number; fade: number }>;
}
interface EditorTrack { id: string; name: string; muted: boolean }
interface Marker { seconds: number; name: string; comment?: string; color?: string }

/** The tools beyond the protocol. Names are about editing, which the server's guard requires. */
export const EXTRA_TOOLS: ToolDef[] = [
  new Tool({ name: "list_tracks", description: "List the editor's audio tracks and how many clips each holds." }),
  new Tool({ name: "add_track", description: "Add an empty audio track.", params: [{ name: "name", required: true, description: "Track name" }] }),
  new Tool({ name: "rename_track", description: "Rename an audio track.", params: [{ name: "from", required: true }, { name: "to", required: true }] }),
  new Tool({
    name: "trim_clip",
    description: "Change which part of a placed sound is heard. Times are seconds of the file; give the clip's start_seconds when the track id names several clips.",
    params: [
      { name: "track_id", required: true }, { name: "start_seconds", type: "number" },
      { name: "in_seconds", type: "number", description: "New start inside the file" }, { name: "out_seconds", type: "number", description: "New end inside the file" },
    ],
  }).toDefinition(),
  new Tool({
    name: "split_clip",
    description: "Cut a placed sound in two at a time of the analysed video.",
    params: [{ name: "track_id", required: true }, { name: "at_seconds", type: "number", required: true }],
  }).toDefinition(),
  new Tool({ name: "export_stems", description: "Return a manifest of every placed sound by track, ready for a stem export." }),
].map((t) => (t instanceof Tool ? t.toDefinition() : t));

export interface EditorOptions {
  videoSeconds?: number;
  /** Where the analysed video clip starts on the sequence (default 10 s, like a timeline that starts at 00:00:10). */
  videoStart?: number;
  fps?: { num: number; den: number };
  sampleRate?: number;
  /** Time ranges (media seconds) where dialogue plays, for `editor_duck` under dialogue. */
  dialogue?: Array<[number, number]>;
}

const r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const fail = (msg: string): ToolResult => toolResult.fail(msg);

export class SoundDesignEditor {
  readonly tracks = new Map<string, EditorTrack>();
  clips: EditorClip[] = [];
  markers: Marker[] = [];
  /** Sequence seconds. */
  playhead = 0;
  readonly videoSeconds: number;
  readonly videoStart: number;
  readonly fps: { num: number; den: number };
  readonly sampleRate: number;
  private readonly dialogue: Array<[number, number]>;
  private undo: string[] = [];
  private nextClip = 1;

  constructor(o: EditorOptions = {}) {
    this.videoSeconds = o.videoSeconds ?? 60;
    this.videoStart = o.videoStart ?? 10;
    this.playhead = this.videoStart;
    this.fps = o.fps ?? { num: 24000, den: 1001 };
    this.sampleRate = o.sampleRate ?? 48000;
    this.dialogue = o.dialogue ?? [];
  }

  // ------------------------------------------------------------------ geometry
  private get geo() { return geometryOf(this.context(true)); }
  private seq(media: number): number { return mediaToSequence(this.geo, media); }
  private media(seq: number): number { return sequenceToMedia(this.geo, seq); }

  /** `editor_context`: what the agent reads before each turn, with geometry. */
  context(forGeometry = false): EditorContext {
    const base: EditorContext = {
      video_seconds: this.videoSeconds,
      timebase: { fps_num: this.fps.num, fps_den: this.fps.den, drop_frame: false },
      sample_rate: this.sampleRate,
      video_clip: { clip_id: "v1", sequence_start_seconds: this.videoStart, source_in_seconds: 0, speed: 1, reverse: false },
    };
    if (forGeometry) return base;
    return {
      ...base,
      playhead: r6(this.media(this.playhead)),
      marked_area: null,
      clips: this.clips.map((c) => ({ id: c.track_id, name: `${c.lane}:${c.file_id}`, role: c.kind, start: r6(this.media(c.start)), duration: r6(c.visible), volume: c.gain_db, muted: c.muted })),
    };
  }

  // ------------------------------------------------------------------ helpers
  private snapshot(): void { this.undo.push(JSON.stringify({ clips: this.clips, markers: this.markers, tracks: [...this.tracks.values()], playhead: this.playhead })); if (this.undo.length > 50) this.undo.shift(); }
  private ofTracks(ids: string[]): EditorClip[] { return this.clips.filter((c) => ids.includes(c.track_id)); }
  private lane(name: string): EditorTrack {
    let t = this.tracks.get(name);
    if (!t) { t = { id: name, name, muted: false }; this.tracks.set(name, t); }
    return t;
  }
  private static need(a: Args, key: string): string[] {
    const v = a[key];
    if (!Array.isArray(v) || !v.length) throw new Error(`${key} needs at least one track id.`);
    return v.map(String);
  }

  // ------------------------------------------------------------------ the protocol's tools
  readonly handlers: Record<string, ToolHandler> = loose({
    editor_get_state: () => toolResult.ok(this.context() as Record<string, unknown>),

    editor_place_sounds: async (call, ctx) => {
      const items = (call.arguments.items ?? []) as Args[];
      const files = new Map(call.files.map((f) => [f.file_id, f]));
      this.snapshot();
      const placed: Args[] = [];
      const failed: Args[] = [];
      for (const it of items) {
        try {
          const ref = files.get(it.file_id) ?? it.file_id;
          const bytes = await this.fetchFile(ref, ctx);
          const trimIn = it.trim_start_seconds ?? 0;
          const visible = it.visible_seconds ?? Math.max(0.05, (this.fileSeconds(files.get(it.file_id)) ?? 5) - trimIn - (it.trim_end_seconds ?? 0));
          const clip: EditorClip = {
            clip_id: String(this.nextClip++), track_id: it.track_id, file_id: it.file_id, kind: it.kind, lane: it.lane ?? `${it.kind}_track_1`,
            start: this.seq(it.start_seconds), source_in: trimIn, visible, gain_db: it.gain_db ?? 0, fade_in: it.fade_in_seconds ?? 0, fade_out: it.fade_out_seconds ?? 0,
            muted: false, bytes, keyframes: [],
          };
          this.lane(clip.lane);
          this.clips.push(clip);
          placed.push({ track_id: it.track_id, clip_id: clip.clip_id, sequence_start_seconds: r6(clip.start), snapped_by_seconds: 0 });
        } catch (e) {
          failed.push({ track_id: it.track_id, error: e instanceof Error ? e.message : String(e) });
        }
      }
      if (!placed.length) this.undo.pop();
      const data = { placed, failed, message: `Placed ${placed.length} of ${items.length} sounds.` };
      return placed.length ? toolResult.ok(data) : toolResult.fail("nothing was placed", data);
    },

    editor_set_gain: (call) => {
      const ids = SoundDesignEditor.need(call.arguments, "track_ids");
      const hit = this.ofTracks(ids);
      if (!hit.length) return fail("no clips for those track ids");
      this.snapshot();
      for (const c of hit) c.gain_db = Math.max(-96, Math.min(24, call.arguments.mode === "adjust" ? c.gain_db + call.arguments.db : call.arguments.db));
      return toolResult.ok({ changed: hit.length });
    },

    editor_set_fades: (call) => {
      const hit = this.ofTracks(SoundDesignEditor.need(call.arguments, "track_ids"));
      if (!hit.length) return fail("no clips for those track ids");
      this.snapshot();
      for (const c of hit) {
        if (call.arguments.fade_in_seconds !== undefined) c.fade_in = Math.min(call.arguments.fade_in_seconds, c.visible);
        if (call.arguments.fade_out_seconds !== undefined) c.fade_out = Math.min(call.arguments.fade_out_seconds, c.visible);
      }
      return toolResult.ok({ changed: hit.length });
    },

    editor_crossfade: (call) => {
      const pool = call.arguments.track_ids ? this.ofTracks(call.arguments.track_ids) : call.arguments.auto === "ambience" ? this.clips.filter((c) => c.kind === "ambience") : [];
      const sorted = [...pool].sort((a, b) => a.start - b.start);
      this.snapshot();
      let made = 0;
      for (let i = 0; i + 1 < sorted.length; i++) {
        const a = sorted[i]!; const b = sorted[i + 1]!;
        const overlap = a.start + a.visible - b.start;
        if (overlap > 0) { a.fade_out = overlap; b.fade_in = overlap; a.crossfade = b.crossfade = true; made++; }
      }
      return made ? toolResult.ok({ crossfades: made, curve: "constant_power" }) : (this.undo.pop(), fail("no overlapping clips to crossfade"));
    },

    editor_duck: (call) => {
      const a = call.arguments;
      const reduce = a.reduce_db ?? 10; const fade = a.fade_seconds ?? 0.5;
      const sources: Array<[number, number]> = a.under === "dialogue"
        ? this.dialogue.map(([s, e]) => [this.seq(s), this.seq(e)])
        : this.clips.filter((c) => c.kind === "hard_sfx" && !c.muted).map((c) => [c.start, c.start + c.visible]);
      const targets = (a.targets ? this.ofTracks(a.targets) : this.clips.filter((c) => c.kind === "music" || c.kind === "ambience"));
      this.snapshot();
      let regions = 0;
      for (const t of targets) for (const [s, e] of sources) {
        if (e > t.start && s < t.start + t.visible) { t.keyframes.push({ from: r6(s), to: r6(e), reduce_db: reduce, fade }); regions++; }
      }
      return regions ? toolResult.ok({ ducked_regions: regions, under: a.under }) : (this.undo.pop(), fail(`nothing to duck under ${a.under}`));
    },

    editor_mark_cues: (call) => {
      const m = (call.arguments.markers ?? []) as Marker[];
      this.snapshot();
      this.markers.push(...m.map((x) => ({ ...x })));
      return toolResult.ok({ added: m.length });
    },

    editor_remove_sounds: (call) => {
      const ids = SoundDesignEditor.need(call.arguments, "track_ids");
      const n = this.ofTracks(ids).length;
      if (!n) return fail("no clips for those track ids");
      this.snapshot();
      this.clips = this.clips.filter((c) => !ids.includes(c.track_id));
      return toolResult.ok({ removed: n });
    },

    editor_mute_sounds: (call) => {
      const hit = this.ofTracks(SoundDesignEditor.need(call.arguments, "track_ids"));
      if (!hit.length) return fail("no clips for those track ids");
      this.snapshot();
      for (const c of hit) c.muted = !!call.arguments.muted;
      return toolResult.ok({ changed: hit.length });
    },

    editor_undo: (call) => {
      const steps = Math.min(call.arguments.steps ?? 1, this.undo.length);
      if (!steps) return fail("nothing to undo");
      let s: { clips: EditorClip[]; markers: Marker[]; tracks: EditorTrack[]; playhead: number } | undefined;
      for (let i = 0; i < steps; i++) s = JSON.parse(this.undo.pop()!);
      this.clips = s!.clips; this.markers = s!.markers; this.playhead = s!.playhead;
      this.tracks.clear(); for (const t of s!.tracks) this.tracks.set(t.id, t);
      return toolResult.ok({ undone: steps });
    },

    editor_set_playhead: (call) => { this.playhead = this.seq(call.arguments.seconds); return toolResult.ok({ playhead: call.arguments.seconds }); },

    // ---- extras
    list_tracks: () => toolResult.ok({ tracks: [...this.tracks.values()].map((t) => ({ name: t.name, muted: t.muted, clips: this.clips.filter((c) => c.lane === t.name).length })) }),
    add_track: (call) => { const n = String(call.arguments.name ?? "").trim(); if (!n) return fail("name is empty"); if (this.tracks.has(n)) return fail(`track ${n} exists`); this.lane(n); return toolResult.ok({ name: n }); },
    rename_track: (call) => {
      const { from, to } = call.arguments as { from: string; to: string };
      const t = this.tracks.get(from);
      if (!t) return fail(`no track ${from}`);
      if (this.tracks.has(to)) return fail(`track ${to} exists`);
      this.tracks.delete(from); t.id = t.name = to; this.tracks.set(to, t);
      for (const c of this.clips) if (c.lane === from) c.lane = to;
      return toolResult.ok({ name: to });
    },
    trim_clip: (call) => {
      const a = call.arguments;
      const c = this.pick(a.track_id, a.start_seconds);
      if (typeof c === "string") return fail(c);
      this.snapshot();
      const newIn = Math.max(0, a.in_seconds ?? c.source_in);
      const newOut = a.out_seconds ?? c.source_in + c.visible;
      if (newOut <= newIn) { this.undo.pop(); return fail("out_seconds must be after in_seconds"); }
      c.start += newIn - c.source_in; c.source_in = newIn; c.visible = newOut - newIn;
      return toolResult.ok({ clip_id: c.clip_id, start_seconds: r6(this.media(c.start)), visible_seconds: r6(c.visible) });
    },
    split_clip: (call) => {
      const c = this.pick(call.arguments.track_id, call.arguments.at_seconds, true);
      if (typeof c === "string") return fail(c);
      const cut = this.seq(call.arguments.at_seconds);
      if (cut <= c.start || cut >= c.start + c.visible) return fail("at_seconds is outside the clip");
      this.snapshot();
      const left = cut - c.start;
      const right: EditorClip = { ...c, clip_id: String(this.nextClip++), start: cut, source_in: c.source_in + left, visible: c.visible - left, fade_in: 0, keyframes: [] };
      c.visible = left; c.fade_out = 0;
      this.clips.push(right);
      return toolResult.ok({ clip_ids: [c.clip_id, right.clip_id] });
    },
    export_stems: () => toolResult.ok({
      stems: this.clips.map((c) => ({ track_id: c.track_id, lane: c.lane, kind: c.kind, file_id: c.file_id, start_seconds: r6(this.media(c.start)), visible_seconds: r6(c.visible), trim_start_seconds: c.source_in, gain_db: c.gain_db, muted: c.muted })),
      lanes: [...this.tracks.keys()],
    }),
  });

  /** All tool definitions: the protocol's 11 plus the extras. */
  get definitions(): ToolDef[] { return [...EDITOR_TOOLS, ...EXTRA_TOOLS]; }

  /** Find the clip a call means: by track id, and by time when the track id names several clips. */
  private pick(trackId: string, atSeconds?: number, inside = false): EditorClip | string {
    const hits = this.clips.filter((c) => c.track_id === trackId);
    if (!hits.length) return `no clip for ${trackId}`;
    if (atSeconds === undefined) return hits.length === 1 ? hits[0]! : `${trackId} names ${hits.length} clips; give start_seconds`;
    const at = this.seq(atSeconds);
    const best = inside ? hits.find((c) => at >= c.start && at <= c.start + c.visible) : hits.reduce((a, b) => (Math.abs(b.start - at) < Math.abs(a.start - at) ? b : a));
    return best ?? `no clip of ${trackId} at ${atSeconds}`;
  }

  private fileSeconds(f: FalcoreFile | undefined): number | undefined { return typeof f?.duration === "number" ? f.duration : undefined; }

  /** The SDK downloads the file (`POST /v1/download`, then the link); a real editor would import the bytes into its media pool. */
  protected async fetchFile(ref: FalcoreFile | string, ctx: ToolContext): Promise<number> {
    const bytes = (await ctx.download(ref)) as Uint8Array;
    if (!bytes.length) throw new Error("download was empty");
    return bytes.length;
  }

  /** A runner that answers Catalyst's calls with this editor. */
  runner(catalyst: Catalyst, clientId = "sound-editor") {
    return catalyst.toolRunner(clientId, { editorContext: () => this.context(), capabilities: EDITOR_CAPABILITIES }).tools(this.definitions, this.handlers);
  }

  /**
   * Redo ONE sound and swap only that clip: regenerate the track, read the timeline (the track id is unchanged), remove the old clip(s) and
   * place the new file at the same position with the same trims. Every other clip stays as it was.
   */
  async regenerateStem(catalyst: Catalyst, trackId: string, opts: { prompt?: string; chunk_id?: string } = {}): Promise<string> {
    const session = catalyst.sessionId;
    const out = await catalyst.regenerate(trackId, { ...opts, ...(opts.prompt ? { mode: "custom_prompt" as const } : {}) });
    const fresh = out.files.at(-1);
    if (!fresh) throw new Error("regenerate returned no file");
    const old = this.clips.find((c) => c.track_id === trackId);   // keep the level, fades and lane the designer already set
    const items = replacementItems(await catalyst.sessions.clips(session), trackId, fresh.file_id, old ? { lane: old.lane, gain_db: old.gain_db, fade_in_seconds: old.fade_in, fade_out_seconds: old.fade_out } : {});
    if (!items.length) throw new Error(`${trackId} is not on the timeline`);
    const call = { tool_name: "editor_place_sounds", tool_call_id: "local", arguments: { items }, files: [fresh] };
    const ctx = { session_id: session, client_id: "", batch: [], fileUrl: async () => "", download: (f: FalcoreFile | string) => catalyst.files.download({ session_id: session, file_id: typeof f === "string" ? f : f.file_id }) } satisfies ToolContext;
    const before = this.clips;
    this.clips = this.clips.filter((c) => c.track_id !== trackId);
    const res = (await this.handlers.editor_place_sounds!(call, ctx)) as ToolResult;
    if (!res.success) { this.clips = before; throw new Error(res.error ?? "placing the new sound failed"); }
    return fresh.file_id;
  }
}

// ---------------------------------------------------------------------------------------------------------- run it
const isMain = typeof process !== "undefined" && process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop() ?? "\0");
if (isMain) {
  const [video, ...words] = process.argv.slice(2);
  const catalyst = new Catalyst();
  const editor = new SoundDesignEditor();
  const runner = editor.runner(catalyst);
  const answer = await runner.run({
    message: words.join(" ") || "Add sound design: ambience, foley and effects.",
    ...(video ? { uploadVideo: () => video } : {}),
    onToolResult: (o) => console.log(`${o.call.sequence ?? 1}/${o.call.total ?? 1} ${o.call.tool_name}: ${o.result.success ? "ok" : o.result.error}`),
  });
  console.log("agent:", answer.data.reply);
  console.log("clips on the timeline:", editor.clips.length);
}
