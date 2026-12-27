/**
 * Reading a session timeline the way an editor or a mixer needs it.
 *
 * `GET /v1/fetch` lists every track with `start_seconds`, `end_seconds`, `trim_start_seconds` and `trim_end_seconds`. The file on disk
 * is the whole generated sound; the timeline plays only a part of it. Placing or mixing the whole file at `start_seconds` is wrong
 * whenever `trim_start_seconds > 0`: the sound would begin too early. {@link applyTrim} turns a track into the numbers you actually
 * need: where the clip sits and which part of the file it plays.
 */
import type { Timeline, Track } from "./models.js";

/** The shortest visible length a clip is given, as in the Python SDK's mixer (a zero-length clip is never useful). */
export const MIN_VISIBLE_SECONDS = 0.05;

/** A timeline track with its trims applied. All times are seconds of the analysed video (media time). */
export interface TrimmedClip {
  /** `trk_...`. The same id repeats across chunks, so tell clips apart by `timeline_start_seconds`. */
  track_id: string;
  file_id: string | null;
  kind: string | null;
  layer: number | null;
  chunk_id: string | null;
  /** Where the trimmed clip begins on the timeline (the track's `start_seconds`). */
  timeline_start_seconds: number;
  /** Where it ends on the timeline: `timeline_start_seconds + visible_seconds`. */
  timeline_end_seconds: number;
  /** Where in the file the clip starts playing (`trim_start_seconds`). */
  source_in_seconds: number;
  /** Where in the file it stops: `source_in_seconds + visible_seconds`. */
  source_out_seconds: number;
  /** How long the clip is heard. */
  visible_seconds: number;
  /** The track's `trim_end_seconds`, unchanged. */
  trim_end_seconds: number;
  prompt: string | null;
}

const r6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * Apply `trim_start_seconds` to a track: the clip is `end_seconds - start_seconds` long (at least {@link MIN_VISIBLE_SECONDS}),
 * begins on the timeline at `start_seconds`, and plays the file from `trim_start_seconds`.
 */
export function applyTrim(track: Track): TrimmedClip {
  const start = num(track.start_seconds);
  const visible = Math.max(MIN_VISIBLE_SECONDS, num(track.end_seconds) - start);
  const trimIn = Math.max(0, num(track.trim_start_seconds));
  return {
    track_id: track.id,
    file_id: track.file_id ?? null,
    kind: track.kind ?? null,
    layer: track.layer ?? null,
    chunk_id: track.chunk_id ?? null,
    timeline_start_seconds: start,
    timeline_end_seconds: r6(start + visible),
    source_in_seconds: trimIn,
    source_out_seconds: r6(trimIn + visible),
    visible_seconds: r6(visible),
    trim_end_seconds: Math.max(0, num(track.trim_end_seconds)),
    prompt: track.prompt ?? null,
  };
}

/** The tracks that have a file, with trims applied, in timeline order. Pass `fileIds` to keep only the files you hold. */
export function trimmedClips(timeline: Timeline, fileIds?: Iterable<string>): TrimmedClip[] {
  const keep = fileIds ? new Set(fileIds) : undefined;
  return timeline.tracks
    .filter((t) => t.file_id && (!keep || keep.has(t.file_id)))
    .map(applyTrim)
    .sort((a, b) => a.timeline_start_seconds - b.timeline_start_seconds);
}

/**
 * The arguments of one `editor_place_sounds` item for a clip: what Catalyst would send, built from the same numbers. Useful to place a
 * regenerated sound where the old one was.
 */
export function placementItem(clip: TrimmedClip, extra: { lane?: string; gain_db?: number; fade_in_seconds?: number; fade_out_seconds?: number } = {}): Record<string, unknown> {
  return {
    track_id: clip.track_id,
    file_id: clip.file_id,
    kind: clip.kind ?? "hard_sfx",
    start_seconds: clip.timeline_start_seconds,
    trim_start_seconds: clip.source_in_seconds,
    trim_end_seconds: clip.trim_end_seconds,
    visible_seconds: clip.visible_seconds,
    gain_db: extra.gain_db ?? 0,
    fade_in_seconds: extra.fade_in_seconds ?? 0,
    fade_out_seconds: extra.fade_out_seconds ?? 0,
    ...(extra.lane ? { lane: extra.lane } : {}),
  };
}

/**
 * The `editor_place_sounds` items that put a regenerated sound where the old one was: one item per clip of `trackId` (a `trk_` id repeats across
 * chunks), each with the old clip's position and trims but `newFileId`. Only that sound changes; nothing else on the timeline is touched.
 * Read the clips from the timeline AFTER regenerating (`catalyst.sessions.clips(session)`), because the regenerated sound keeps its track id.
 */
export function replacementItems(clips: TrimmedClip[], trackId: string, newFileId: string, extra: Parameters<typeof placementItem>[1] = {}): Array<Record<string, unknown>> {
  return clips.filter((c) => c.track_id === trackId).map((c) => placementItem({ ...c, file_id: newFileId }, extra));
}
