/**
 * What an editor tells Catalyst about itself (`editor_context`) and how media time maps to the editor's sequence time.
 *
 * Catalyst speaks **media seconds of the video it analysed**. An editor places in **sequence time**. When the video clip starts later than 0 on
 * the sequence, is trimmed, sped up, slowed or reversed, the two differ. Catalyst only checks and passes the geometry on; the host maps
 * (see {@link mediaToSequence}).
 */
import { bad } from "./validate.js";

/** Frame rate as a fraction: 24000/1001 is 23.976 fps. */
export interface Timebase { fps_num: number; fps_den: number; drop_frame?: boolean }

/** Where the analysed video sits on the editor's sequence. */
export interface VideoClip {
  clip_id?: string | number;
  /** Where the video clip starts on the sequence. */
  sequence_start_seconds?: number;
  /** Where in the source file the clip starts (its trim-in). */
  source_in_seconds?: number;
  /** Playback speed, above 0 (1 is normal). */
  speed?: number;
  reverse?: boolean;
}

export interface EditorClip { id: string; name?: string; role?: string; start: number; duration: number; volume?: number; muted?: boolean }

/** The `editor_context` a chat turn can carry. Every field is optional; unknown fields pass through. */
export interface EditorContext {
  video_seconds?: number;
  marked_area?: { start_seconds: number; end_seconds: number } | null;
  playhead?: number;
  clips?: EditorClip[];
  timebase?: Timebase;
  sample_rate?: number;
  sequence_start_timecode?: string;
  video_clip?: VideoClip;
  [extra: string]: unknown;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const whole = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const TIMECODE = /^\d{2}:\d{2}:\d{2}[:;]\d{2}$/;

/**
 * `editor_context` as Catalyst will read it: every malformed geometry field removed and `null`s omitted, the way the server's own check
 * does (it drops them with a warning and never rejects the request). Pass `{ strict: true }` to throw on the first bad field instead.
 * Returns the same object when it has no geometry fields.
 */
export function cleanEditorContext(ctx: EditorContext | undefined, opts: { strict?: boolean } = {}): EditorContext | undefined {
  if (!ctx || typeof ctx !== "object") return ctx;
  const out: EditorContext = { ...ctx };
  const drop = (key: string, why: string): void => {
    if (opts.strict) throw bad(`editor_context.${key}`, why);
    delete out[key];
  };
  for (const key of Object.keys(out)) if (out[key] === null && key !== "marked_area") delete out[key];
  if ("timebase" in out) {
    const t = out.timebase as Partial<Timebase> | undefined;
    if (!t || typeof t !== "object" || !whole(t.fps_num) || t.fps_num <= 0 || !whole(t.fps_den) || t.fps_den <= 0) drop("timebase", "needs positive whole fps_num and fps_den.");
    else out.timebase = { fps_num: t.fps_num, fps_den: t.fps_den, drop_frame: typeof t.drop_frame === "boolean" ? t.drop_frame : false };
  }
  if ("sample_rate" in out && !(whole(out.sample_rate) && out.sample_rate >= 1000 && out.sample_rate <= 768000)) drop("sample_rate", "must be a whole number from 1000 to 768000.");
  if ("sequence_start_timecode" in out && !(typeof out.sequence_start_timecode === "string" && TIMECODE.test(out.sequence_start_timecode))) drop("sequence_start_timecode", "must look like 01:00:00:00.");
  if ("video_clip" in out) {
    const v = out.video_clip as Record<string, unknown> | undefined;
    const clip: VideoClip = {};
    if (v && typeof v === "object") {
      if (typeof v.clip_id === "string" || whole(v.clip_id)) clip.clip_id = v.clip_id as string | number;
      if (finite(v.sequence_start_seconds)) clip.sequence_start_seconds = v.sequence_start_seconds;
      if (finite(v.source_in_seconds) && v.source_in_seconds >= 0) clip.source_in_seconds = v.source_in_seconds;
      if (finite(v.speed) && v.speed > 0) clip.speed = v.speed;
      if (typeof v.reverse === "boolean") clip.reverse = v.reverse;
    }
    if (Object.keys(clip).length) out.video_clip = clip; else drop("video_clip", "has no usable field.");
  }
  return out;
}

/** The frame length in seconds. */
export const frameSeconds = (tb: Timebase): number => tb.fps_den / tb.fps_num;

/** Round `seconds` to the nearest frame of `timebase`. */
export function snapToFrame(seconds: number, timebase: Timebase): number {
  const f = frameSeconds(timebase);
  return Math.round(seconds / f) * f;
}

/** The video clip's position, speed and direction, with defaults filled in. `videoSeconds` is the length of the analysed video (needed to reverse). */
export interface Geometry { start: number; sourceIn: number; duration: number; speed: number; reverse: boolean }

/** Read the geometry from an `editor_context` (a missing `video_clip` means the video starts at 0, unretimed). */
export function geometryOf(ctx: EditorContext | undefined): Geometry {
  const v = ctx?.video_clip ?? {};
  return {
    start: v.sequence_start_seconds ?? 0,
    sourceIn: v.source_in_seconds ?? 0,
    duration: ctx?.video_seconds ?? 0,
    speed: v.speed && v.speed > 0 ? v.speed : 1,
    reverse: v.reverse === true,
  };
}

/** Media seconds of the analysed video to sequence seconds. */
export function mediaToSequence(g: Geometry, mediaSeconds: number): number {
  return g.reverse ? g.start + (g.sourceIn + g.duration - mediaSeconds) / g.speed : g.start + (mediaSeconds - g.sourceIn) / g.speed;
}

/** Sequence seconds to media seconds (the inverse of {@link mediaToSequence}). */
export function sequenceToMedia(g: Geometry, sequenceSeconds: number): number {
  return g.reverse ? g.sourceIn + g.duration - (sequenceSeconds - g.start) * g.speed : g.sourceIn + (sequenceSeconds - g.start) * g.speed;
}
