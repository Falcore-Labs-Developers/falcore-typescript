import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Catalyst, EDITOR_CAPABILITIES, EDITOR_TOOLS, EDITOR_TOOL_NAMES, InvalidRequestError, SKIPPED_DEPENDENCY, applyTrim, checkCapabilities, checkToolResults,
  cleanEditorContext, geometryOf, mediaToSequence, orderCalls, replacementItems, sequenceToMedia, snapToFrame, toolResult, trimmedClips,
  type ToolCall, type Track,
} from "../src/index.js";
import { EXTRA_TOOLS, SoundDesignEditor } from "../examples/sound-design-editor.js";
import { CHK, FakeCatalyst, SESSION, TRK, done, file, timelineTrack, toolCall, hex } from "./fake-catalyst.js";
import { KEY } from "./helpers.js";

let fake: FakeCatalyst;
let catalyst: Catalyst;
let editor: SoundDesignEditor;

const bytes = (s: string) => Buffer.from(s.repeat(8));
const FILES = { amb: "fil_amb", hit: "fil_hit", step: "fil_step" };
const REF = { amb: file(FILES.amb, "audio", { duration: 20 }), hit: file(FILES.hit, "audio", { duration: 2 }), step: file(FILES.step, "audio", { duration: 1.5 }) };
const ITEMS = [
  { track_id: TRK.amb, file_id: FILES.amb, kind: "ambience", lane: "ambience_track_1", start_seconds: 0, trim_start_seconds: 0, trim_end_seconds: 0, visible_seconds: 20, gain_db: 0, fade_in_seconds: 0, fade_out_seconds: 0 },
  { track_id: TRK.hit, file_id: FILES.hit, kind: "hard_sfx", lane: "hard_sfx_track_1", start_seconds: 12.5, trim_start_seconds: 0.4, trim_end_seconds: 0, visible_seconds: 1.4, gain_db: 0, fade_in_seconds: 0, fade_out_seconds: 0.1 },
  { track_id: TRK.step, file_id: FILES.step, kind: "foley", lane: "foley_track_1", start_seconds: 4, trim_start_seconds: 0.25, trim_end_seconds: 0, visible_seconds: 1.25, gain_db: 0, fade_in_seconds: 0, fade_out_seconds: 0 },
];
const TIMELINE = [
  timelineTrack(TRK.amb, FILES.amb, 0, 20, 0, "ambience"),
  timelineTrack(TRK.hit, FILES.hit, 12.5, 13.9, 0.4, "hard_sfx"),
  timelineTrack(TRK.step, FILES.step, 4, 5.25, 0.25, "foley"),
];

/** The first turn: three calls that arrive OUT of order; the SDK must run them by `sequence`. */
const placeTurn = () => ({
  frames: [
    toolCall(2, 3, "editor_set_gain", { track_ids: [TRK.hit], db: -3 }, { depends_on: 1 }),
    toolCall(1, 3, "editor_place_sounds", { items: ITEMS }, {}, [REF.amb, REF.hit, REF.step]),
    toolCall(3, 3, "editor_mark_cues", { markers: [{ seconds: 12.5, name: "door slam" }] }),
    done({ status: "needs_input", pending_client_actions: [] }),
  ],
});

beforeEach(async () => {
  fake = await new FakeCatalyst().start();
  fake.files.set(FILES.amb, bytes("A")); fake.files.set(FILES.hit, bytes("H")); fake.files.set(FILES.step, bytes("S"));
  fake.timeline = { chunks: [], tracks: structuredClone(TIMELINE) };
  catalyst = new Catalyst(KEY, { baseURL: fake.baseURL, maxRetries: 0 });
  catalyst.updateSessionId(SESSION);
  editor = new SoundDesignEditor();
});
afterEach(async () => { await fake.stop(); });

const answersOf = (i: number) => fake.of("/v1/chat")[i]!.body.client_tool_results as Array<{ tool_call_id: string; result: any }>;  

describe("registration", () => {
  it("sends the 11 protocol tools plus extras with multi_call capabilities", async () => {
    expect(EDITOR_TOOLS.map((t) => t.name)).toEqual([...EDITOR_TOOL_NAMES]);
    expect(EDITOR_TOOL_NAMES).toHaveLength(11);
    expect(EXTRA_TOOLS.map((t) => t.name)).toEqual(["list_tracks", "add_track", "rename_track", "trim_clip", "split_clip", "export_stems"]);
    fake.chat.push(() => ({ frames: [done()] }));
    await editor.runner(catalyst).run({ message: "hi" });
    const reg = fake.of("/v1/tools")[0]!.body;
    expect(reg.capabilities).toEqual({ multi_call: true, max_calls: 16 });
    expect(reg.client_id).toBe(`sound-editor:${SESSION}`);
    expect(reg.mode).toBe("replace");
    expect(reg.tools.map((t: { name: string }) => t.name)).toEqual([...EDITOR_TOOL_NAMES, ...EXTRA_TOOLS.map((t) => t.name)]);
    expect(editor.definitions).toHaveLength(17);
  });
  it("takes capabilities on tools.register, in both forms, and checks them locally", async () => {
    await catalyst.tools.register(EDITOR_TOOLS, { capabilities: EDITOR_CAPABILITIES });
    expect(fake.of("/v1/tools")[0]!.body.capabilities).toEqual({ multi_call: true, max_calls: 16 });
    await catalyst.tools.register("old", [{ name: "t", description: "d" }], "upsert", { capabilities: { multi_call: true, max_calls: 4 } });
    expect(fake.of("/v1/tools")[1]!.body).toMatchObject({ client_id: "old", capabilities: { max_calls: 4 } });
    await catalyst.tools.register("old", [{ name: "t", description: "d" }]);
    expect(fake.of("/v1/tools")[2]!.body.capabilities).toBeUndefined();
    for (const bad of [{ max_calls: 0 }, { max_calls: 65 }, { max_calls: 1.5 }, { multi_call: "yes" as unknown as boolean }]) {
      expect(() => checkCapabilities(bad)).toThrow(InvalidRequestError);
    }
    await expect(catalyst.tools.register(EDITOR_TOOLS, { capabilities: { max_calls: 100 } })).rejects.toThrow(/max_calls/);
  });
});

describe("a multi-call turn", () => {
  it("runs calls in sequence order, downloads files through /v1/download, applies the trim, answers in one array", async () => {
    fake.chat.push(placeTurn);
    fake.chat.push(() => ({ frames: [done({ reply: "3 placed" })] }));
    const seen: string[] = [];
    const env = await editor.runner(catalyst).run({ message: "add sound design", video_id: "vid_1", onToolResult: (o) => seen.push(`${o.call.sequence}:${o.call.tool_name}`) });
    expect(env.data.reply).toBe("3 placed");
    expect(seen).toEqual(["1:editor_place_sounds", "2:editor_set_gain", "3:editor_mark_cues"]);

    const first = fake.of("/v1/chat")[0]!.body;
    expect(first).toMatchObject({ session_id: SESSION, client_id: `sound-editor:${SESSION}`, input: { prompt: "add sound design", video_id: "vid_1" } });
    expect(first.client_tool_results).toBeUndefined();
    // geometry travels with the context
    expect(first.editor_context).toMatchObject({ timebase: { fps_num: 24000, fps_den: 1001, drop_frame: false }, sample_rate: 48000, video_clip: { sequence_start_seconds: 10, speed: 1 } });

    const second = fake.of("/v1/chat")[1]!.body;
    expect(second.input).toEqual({ video_id: "vid_1" });  // no message when answering
    expect(second.client_tool_result).toBeUndefined();
    expect(answersOf(1).map((a) => a.tool_call_id)).toEqual(["tc_1", "tc_2", "tc_3"]);
    expect(answersOf(1).map((a) => a.result.success)).toEqual([true, true, true]);
    expect(answersOf(1)[0]!.result.data.placed).toHaveLength(3);
    expect(typeof answersOf(1)[0]!.result.success).toBe("boolean");

    // downloads: POST /v1/download for each file of the call, then the link
    expect(fake.of("/v1/download").map((d) => d.body)).toEqual([FILES.amb, FILES.hit, FILES.step].map((f) => ({ session_id: SESSION, file_id: f })));
    expect(fake.seen.filter((s) => s.path.startsWith("/v1/files/")).length).toBe(3);

    // the editor: sequence time = media time + 10, trim applied, later gain edit landed on the hit
    const hit = editor.clips.find((c) => c.track_id === TRK.hit)!;
    expect(hit).toMatchObject({ start: 22.5, source_in: 0.4, visible: 1.4, gain_db: -3, fade_out: 0.1 });
    expect(editor.markers).toHaveLength(1);
    expect(editor.context().clips!.find((c) => c.id === TRK.hit)).toMatchObject({ start: 12.5, duration: 1.4, volume: -3 });
  });

  it("reports a failed dependency as 'skipped: dependency failed' and still runs independent calls", async () => {
    fake.expired.add(FILES.amb); fake.expired.add(FILES.hit); fake.expired.add(FILES.step);
    fake.chat.push(placeTurn);
    fake.chat.push(() => ({ frames: [done({ status: "failed", reply: "0 placed" })] }));
    await editor.runner(catalyst).run({ message: "go" });
    const a = answersOf(1);
    expect(a.map((x) => x.tool_call_id)).toEqual(["tc_1", "tc_2", "tc_3"]);
    expect(a[0]!.result).toMatchObject({ success: false, error: "nothing was placed" });
    expect(a[0]!.result.data.failed).toHaveLength(3);
    expect(a[1]!.result).toEqual({ success: false, error: SKIPPED_DEPENDENCY });
    expect(a[2]!.result.success).toBe(true);
    expect(editor.clips).toHaveLength(0);
    expect(editor.markers).toHaveLength(1);
  });

  it("partly placed is success with a failed list (the contract), and the dependent call still runs", async () => {
    fake.expired.add(FILES.step);
    fake.chat.push(placeTurn);
    fake.chat.push(() => ({ frames: [done()] }));
    await editor.runner(catalyst).run({ message: "go" });
    const a = answersOf(1);
    expect(a[0]!.result.success).toBe(true);
    expect(a[0]!.result.data).toMatchObject({ message: "Placed 2 of 3 sounds.", failed: [{ track_id: TRK.step, error: expect.stringContaining("download expired") }] });
    expect(a[1]!.result.success).toBe(true);
  });

  it("answers a single call with client_tool_result (the old form)", async () => {
    fake.chat.push(() => ({ frames: [toolCall(1, 1, "editor_set_playhead", { seconds: 5 }, { batch_id: undefined, sequence: undefined, total: undefined }), done()] }));
    fake.chat.push(() => ({ frames: [done()] }));
    await editor.runner(catalyst).run({ message: "move" });
    expect(fake.of("/v1/chat")[1]!.body.client_tool_result).toEqual({ tool_call_id: "tc_1", result: { success: true, data: { playhead: 5 } } });
    expect(fake.of("/v1/chat")[1]!.body.client_tool_results).toBeUndefined();
  });

  it("exposes batch fields on the tool call", async () => {
    const calls: ToolCall[] = [];
    fake.chat.push(placeTurn);
    fake.chat.push(() => ({ frames: [done()] }));
    const runner = editor.runner(catalyst);
    await runner.run({ message: "go", onToolResult: (o) => calls.push(o.call) });
    expect(calls.map((c) => [c.batch_id, c.sequence, c.total, c.depends_on ?? null])).toEqual([["bat_1", 1, 3, null], ["bat_1", 2, 3, 1], ["bat_1", 3, 3, null]]);
    expect(runner.log).toHaveLength(3);
  });
});

describe("partial resume", () => {
  it("answers in pieces with resultsPerRequest and the agent resumes after the last id", async () => {
    fake.chat.push(placeTurn);
    fake.chat.push(() => ({ frames: [done({ status: "needs_input", reply: "waiting for tc_2, tc_3" })] }));
    fake.chat.push(() => ({ frames: [done({ status: "needs_input", reply: "waiting for tc_3" })] }));
    fake.chat.push(() => ({ frames: [done({ reply: "all done" })] }));
    const runner = catalyst.toolRunner("sound-editor", { resultsPerRequest: 1, capabilities: EDITOR_CAPABILITIES }).tools(editor.definitions, editor.handlers);
    const env = await runner.run({ message: "go" });
    expect(env.data.reply).toBe("all done");
    const chats = fake.of("/v1/chat").map((c) => c.body);
    expect(chats).toHaveLength(4);
    expect(chats[1].client_tool_result.tool_call_id).toBe("tc_1");
    expect(chats[2].client_tool_result.tool_call_id).toBe("tc_2");
    expect(chats[3].client_tool_result.tool_call_id).toBe("tc_3");
    expect(chats.slice(1).every((b) => b.client_tool_results === undefined)).toBe(true);
  });
  it("can send two answers per request as an array", async () => {
    fake.chat.push(placeTurn);
    fake.chat.push(() => ({ frames: [done({ status: "needs_input" })] }));
    fake.chat.push(() => ({ frames: [done()] }));
    await catalyst.toolRunner("sound-editor", { resultsPerRequest: 2 }).tools(editor.definitions, editor.handlers).run({ message: "go" });
    expect(answersOf(1).map((a) => a.tool_call_id)).toEqual(["tc_1", "tc_2"]);
    expect(fake.of("/v1/chat")[2]!.body.client_tool_result.tool_call_id).toBe("tc_3");
  });
  it("chat.create takes client_tool_results directly and checks them", async () => {
    fake.chat.push(() => ({ frames: [done()] }));
    await catalyst.chat.create(undefined, { stream: true, tools: true, client_tool_results: [{ tool_call_id: "tc_1", result: { success: true } }, { tool_call_id: "tc_2", result: { success: false, error: SKIPPED_DEPENDENCY } }] }).then((s) => s.getFinal());
    expect(answersOf(0)).toHaveLength(2);
    const bad: Array<Parameters<typeof checkToolResults>[0]> = [
      { client_tool_results: [] },
      { client_tool_results: [{ tool_call_id: "", result: { success: true } }] },
      { client_tool_results: [{ tool_call_id: "a", result: { success: "yes" as unknown as boolean } }] },
      { client_tool_results: [{ tool_call_id: "a", result: { success: true } }, { tool_call_id: "a", result: { success: true } }] },
      { client_tool_result: { tool_call_id: "a", result: { success: true } }, client_tool_results: [{ tool_call_id: "b", result: { success: true } }] },
      { client_tool_results: Array.from({ length: 65 }, (_, i) => ({ tool_call_id: `t${i}`, result: { success: true } })) },
    ];
    for (const b of bad) expect(() => checkToolResults(b)).toThrow(InvalidRequestError);
  });
});

describe("regenerate only the bad stem", () => {
  const NEW = "fil_hit2";
  beforeEach(async () => {
    fake.chat.push(placeTurn);
    fake.chat.push(() => ({ frames: [done()] }));
    await editor.runner(catalyst).run({ message: "go" });
    fake.files.set(NEW, bytes("N"));
  });

  it("assets route: one regenerate call, one clip swapped, everything else untouched", async () => {
    const before = structuredClone(editor.clips);
    fake.regenerate = () => ({
      file: file(NEW, "audio", { duration: 2 }),
      tracks: TIMELINE.map((t) => (t.id === TRK.hit ? { ...t, file_id: NEW } : { ...t })),
    });
    const swapped = await editor.regenerateStem(catalyst, TRK.hit, { prompt: "a heavier wooden door slam" });
    expect(swapped).toBe(NEW);
    const regen = fake.of("/v1/assets/regenerate");
    expect(regen).toHaveLength(1);
    expect(regen[0]!.body).toEqual({ session_id: SESSION, track_id: TRK.hit, mode: "custom_prompt", prompt: "a heavier wooden door slam" });
    expect(fake.seen.filter((s) => s.path === "/v1/wave" || s.path === "/v1/composer/compose")).toHaveLength(0);
    for (const c of before) {
      const now = editor.clips.find((x) => x.track_id === c.track_id)!;
      if (c.track_id === TRK.hit) expect(now).toMatchObject({ ...c, file_id: NEW, clip_id: expect.any(String), bytes: expect.any(Number) });
      else expect(now).toEqual(c);
    }
    expect(editor.clips).toHaveLength(3);
    const hit = editor.clips.find((c) => c.track_id === TRK.hit)!;
    expect([hit.start, hit.source_in, hit.visible]).toEqual([22.5, 0.4, 1.4]);
  });

  it("keeps the old clip when placing the new one fails", async () => {
    fake.regenerate = () => ({ file: file("fil_gone"), tracks: TIMELINE.map((t) => (t.id === TRK.hit ? { ...t, file_id: "fil_gone" } : t)) });
    const before = structuredClone(editor.clips);
    await expect(editor.regenerateStem(catalyst, TRK.hit)).rejects.toThrow();
    expect(editor.clips).toEqual(before);
  });

  it("chat follow-up: remove then place, the second depends on the first", async () => {
    const before = structuredClone(editor.clips);
    fake.chat.push(() => ({ frames: [
      toolCall(1, 2, "editor_remove_sounds", { track_ids: [TRK.hit] }),
      toolCall(2, 2, "editor_place_sounds", { items: [{ ...ITEMS[1], file_id: NEW }] }, { depends_on: 1 }, [file(NEW, "audio", { duration: 2 })]),
      done(),
    ] }));
    fake.chat.push(() => ({ frames: [done({ reply: "redone" })] }));
    const runner = editor.runner(catalyst);
    const env = await runner.run({ message: "the door slam sounds thin, redo only that" });
    expect(env.data.reply).toBe("redone");
    expect(fake.of("/v1/chat")[3]!.body.client_tool_results.map((a: any) => a.result.success)).toEqual([true, true]);  
    for (const c of before) {
      const now = editor.clips.find((x) => x.track_id === c.track_id)!;
      if (c.track_id === TRK.hit) expect(now.file_id).toBe(NEW); else expect(now).toEqual(c);
    }
  });

  it("validates the regenerate arguments locally and scopes tools", async () => {
    await expect(catalyst.regenerate("trk_nope")).rejects.toThrow(/trk_/);
    await expect(catalyst.regenerate(TRK.hit, { chunk_id: "x" })).rejects.toThrow(/chk_/);
    await expect(catalyst.regenerate(TRK.hit, { mode: "bad" as never })).rejects.toThrow(/mode/);
    fake.regenerate = () => ({ file: file(NEW) });
    const out = await catalyst.regenerate(TRK.hit, { chunk_id: CHK, tools: true });
    expect(out.files[0]!.file_id).toBe(NEW);
    expect(fake.of("/v1/assets/regenerate").at(-1)!.body).toMatchObject({ track_id: TRK.hit, chunk_id: CHK, client_id: `sdk:${SESSION}` });
  });
});

describe("retries and timeouts", () => {
  it("picks a dropped stream up where it stopped, without running a call twice", async () => {
    fake.chat.push(() => ({ ...placeTurn(), dropAfter: 2 }));
    fake.chat.push(() => ({ frames: [done()] }));
    await editor.runner(catalyst).run({ message: "go" });
    const events = fake.of("/v1/requests/req_0123456789abcdef0123/events");
    expect(events).toHaveLength(1);
    expect(events[0]!.headers["last-event-id"]).toBe("2");
    expect(answersOf(1).map((a) => a.tool_call_id)).toEqual(["tc_1", "tc_2", "tc_3"]);
    expect(editor.clips).toHaveLength(3);
  });
  it("gives up after maxStreamResumes", async () => {
    fake.chat.push(() => ({ frames: placeTurn().frames, dropAfter: 1 }));
    fake.replay = [];
    const runner = catalyst.toolRunner("sound-editor", { maxStreamResumes: 0 }).tools(editor.definitions, editor.handlers);
    await expect(runner.run({ message: "go" })).rejects.toThrow();
    expect(fake.of("/v1/requests/req_0123456789abcdef0123/events")).toHaveLength(0);
  });
  it("reports a slow handler as a failure instead of hanging", async () => {
    fake.chat.push(() => ({ frames: [toolCall(1, 1, "slow", {}), done()] }));
    fake.chat.push(() => ({ frames: [done()] }));
    const runner = catalyst.toolRunner("c", { handlerTimeoutMs: 20 }).tool("slow", { description: "x" }, () => new Promise(() => undefined));
    await runner.run({ message: "x" });
    expect(fake.of("/v1/chat")[1]!.body.client_tool_result.result).toMatchObject({ success: false, error: expect.stringContaining("longer than 20 ms") });
  });
  it("fails an unknown tool, a throwing handler and a returned failure, never throws", async () => {
    fake.chat.push(() => ({ frames: [toolCall(1, 3, "nope", {}), toolCall(2, 3, "boom", {}), toolCall(3, 3, "soft", {}), done()] }));
    fake.chat.push(() => ({ frames: [done()] }));
    const runner = catalyst.toolRunner("c")
      .tool("boom", { description: "x" }, () => { throw new Error("kaput"); })
      .tool("soft", { description: "x" }, () => toolResult.fail("not today", { hint: 1 }));
    await runner.run({ message: "x" });
    expect(answersOf(1).map((a) => a.result)).toEqual([
      { success: false, error: expect.stringContaining('No handler registered for tool "nope"') },
      { success: false, error: "kaput" },
      { success: false, error: "not today", data: { hint: 1 } },
    ]);
  });
  it("stops after maxTurns", async () => {
    for (let i = 0; i < 3; i++) fake.chat.push(() => ({ frames: [toolCall(1, 1, "t", {}), done()] }));
    const runner = catalyst.toolRunner("c", { maxTurns: 3 }).tool("t", { description: "x" }, () => 1);
    await expect(runner.run({ message: "x" })).rejects.toThrow(/after 3 turns/);
  });
});

describe("timeline helpers", () => {
  const track = (o: Partial<Track>): Track => ({ id: TRK.hit, file_id: "f", start_seconds: 12.5, end_seconds: 13.9, trim_start_seconds: 0.4, trim_end_seconds: 0, ...o });
  it("applyTrim plays the file from trim_start and keeps the clip where the track says", () => {
    expect(applyTrim(track({}))).toMatchObject({ timeline_start_seconds: 12.5, timeline_end_seconds: 13.9, source_in_seconds: 0.4, source_out_seconds: 1.8, visible_seconds: 1.4 });
    expect(applyTrim(track({ end_seconds: 12.5 })).visible_seconds).toBe(0.05);
    expect(applyTrim(track({ trim_start_seconds: -1 })).source_in_seconds).toBe(0);
    expect(applyTrim(track({ trim_start_seconds: undefined as never })).source_in_seconds).toBe(0);
  });
  it("trimmedClips keeps tracks with a file, in time order, and filters by file", async () => {
    const tl = { chunks: [], tracks: [track({ id: "a", file_id: "f2", start_seconds: 5 }), track({ id: "b", file_id: null }), track({ id: "c", file_id: "f1", start_seconds: 1 })] };
    expect(trimmedClips(tl).map((c) => c.track_id)).toEqual(["c", "a"]);
    expect(trimmedClips(tl, ["f2"]).map((c) => c.track_id)).toEqual(["a"]);
    const fakeTl = await new Catalyst(KEY, { baseURL: fake.baseURL }).sessions.clips(SESSION, [FILES.hit]);
    expect(fakeTl).toHaveLength(1);
    expect(fakeTl[0]).toMatchObject({ track_id: TRK.hit, source_in_seconds: 0.4, visible_seconds: 1.4 });
  });
  it("replacementItems reuses position and trims for one track id only (a trk_ id can repeat)", () => {
    const clips = trimmedClips({ chunks: [], tracks: [track({ id: TRK.hit, file_id: "f1", start_seconds: 1 }), track({ id: TRK.hit, file_id: "f1", start_seconds: 9 }), track({ id: TRK.amb, file_id: "f9" })] });
    const items = replacementItems(clips, TRK.hit, "fNew");
    expect(items).toHaveLength(2);
    expect(items.map((i) => [i.file_id, i.start_seconds, i.trim_start_seconds])).toEqual([["fNew", 1, 0.4], ["fNew", 9, 0.4]]);
    expect(items[0]).toMatchObject({ gain_db: 0, kind: "audio" === items[0]!.kind ? "audio" : items[0]!.kind });
  });
});

describe("editor_context geometry", () => {
  it("maps media and sequence time, forwards and reversed, sped up", () => {
    const g = geometryOf({ video_seconds: 60, video_clip: { sequence_start_seconds: 10, source_in_seconds: 2, speed: 2 } });
    expect(mediaToSequence(g, 12)).toBe(15);
    expect(sequenceToMedia(g, 15)).toBe(12);
    const r = geometryOf({ video_seconds: 10, video_clip: { sequence_start_seconds: 0, source_in_seconds: 0, reverse: true } });
    expect(mediaToSequence(r, 2)).toBe(8);
    expect(sequenceToMedia(r, 8)).toBe(2);
    expect(mediaToSequence(geometryOf(undefined), 3)).toBe(3);
  });
  it("snaps to frames", () => {
    expect(snapToFrame(1.0, { fps_num: 24, fps_den: 1 })).toBeCloseTo(1, 9);
    expect(snapToFrame(1.03, { fps_num: 24, fps_den: 1 })).toBeCloseTo(1 / 24 * 25, 9);
  });
  it("drops malformed geometry like the server does, keeps good fields, or throws when strict", () => {
    const ctx = { playhead: 1, marked_area: null, sample_rate: 5, timebase: { fps_num: 0, fps_den: 1 }, sequence_start_timecode: "1:00", video_clip: { speed: -1, clip_id: 7, source_in_seconds: 2 }, other: null, extra: 1 };
    const out = cleanEditorContext(ctx)!;
    expect(out).toEqual({ playhead: 1, marked_area: null, video_clip: { clip_id: 7, source_in_seconds: 2 }, extra: 1 });
    expect(() => cleanEditorContext(ctx, { strict: true })).toThrow(InvalidRequestError);
    const same = { playhead: 2 };
    expect(cleanEditorContext(same)).toEqual(same);
    expect(cleanEditorContext({ timebase: { fps_num: 30000, fps_den: 1001 } })!.timebase).toEqual({ fps_num: 30000, fps_den: 1001, drop_frame: false });
    expect(cleanEditorContext({ video_clip: {} })).toEqual({});
    expect(cleanEditorContext(undefined)).toBeUndefined();
  });
  it("chat.create sends the cleaned context", async () => {
    fake.chat.push(() => ({ frames: [done()] }));
    await catalyst.chat.create("x", { stream: true, editor_context: { playhead: 3, sample_rate: 7, timebase: { fps_num: 24, fps_den: 1 } } }).then((s) => s.getFinal());
    expect(fake.of("/v1/chat")[0]!.body.editor_context).toEqual({ playhead: 3, timebase: { fps_num: 24, fps_den: 1, drop_frame: false } });
  });
});

describe("orderCalls", () => {
  it("sorts by sequence, keeps arrival order without one, and drops repeats", () => {
    const c = (id: string, seq?: number) => ({ tool_name: "t", tool_call_id: id, arguments: {}, files: [], ...(seq ? { sequence: seq } : {}) }) as ToolCall;
    expect(orderCalls([c("b", 2), c("a", 1), c("a", 1)]).map((x) => x.tool_call_id)).toEqual(["a", "b"]);
    expect(orderCalls([c("x"), c("y")]).map((x) => x.tool_call_id)).toEqual(["x", "y"]);
  });
});

describe("the example editor's own tools", () => {
  const run = (name: string, args: Record<string, unknown>) => editor.handlers[name]!({ tool_name: name, tool_call_id: "t", arguments: args, files: [] }, undefined as never) as any;  
  beforeEach(async () => {
    fake.chat.push(placeTurn); fake.chat.push(() => ({ frames: [done()] }));
    await editor.runner(catalyst).run({ message: "go" });
  });
  it("get_state, gain, fades, mute, remove, undo", () => {
    expect(run("editor_get_state", {}).data).toMatchObject({ video_seconds: 60, playhead: 0 });
    run("editor_set_gain", { track_ids: [TRK.amb], db: -6, mode: "adjust" });
    expect(editor.clips.find((c) => c.track_id === TRK.amb)!.gain_db).toBe(-6);
    run("editor_set_fades", { track_ids: [TRK.amb], fade_in_seconds: 2, fade_out_seconds: 3 });
    expect(editor.clips.find((c) => c.track_id === TRK.amb)).toMatchObject({ fade_in: 2, fade_out: 3 });
    run("editor_mute_sounds", { track_ids: [TRK.step], muted: true });
    expect(editor.clips.find((c) => c.track_id === TRK.step)!.muted).toBe(true);
    expect(run("editor_remove_sounds", { track_ids: [TRK.step] }).data.removed).toBe(1);
    expect(run("editor_remove_sounds", { track_ids: [TRK.step] }).success).toBe(false);
    expect(run("editor_undo", {}).success).toBe(true);
    expect(editor.clips.some((c) => c.track_id === TRK.step)).toBe(true);
    expect(run("editor_undo", { steps: 99 }).success).toBe(true);
    expect(run("editor_undo", {}).success).toBe(false);
    expect(run("editor_set_playhead", { seconds: 12.5 }).data.playhead).toBe(12.5);
    expect(editor.context().playhead).toBe(12.5);
  });
  it("crossfade and duck", () => {
    fake.files.set("fil_amb2", bytes("B"));
    editor.clips.push({ ...editor.clips.find((c) => c.track_id === TRK.amb)!, clip_id: "99", track_id: hex("d"), start: 28, visible: 10 });
    expect(run("editor_crossfade", { auto: "ambience" }).data.crossfades).toBe(1);
    expect(run("editor_crossfade", { track_ids: [TRK.hit] }).success).toBe(false);
    expect(run("editor_duck", { under: "hard_sfx", reduce_db: 8 }).data.ducked_regions).toBeGreaterThan(0);
    expect(run("editor_duck", { under: "dialogue" }).success).toBe(false);
    const talky = new SoundDesignEditor({ dialogue: [[0, 3]] });
    talky.clips.push({ ...editor.clips[0]!, start: 10, visible: 5 });
    expect((talky.handlers.editor_duck!({ tool_name: "editor_duck", arguments: { under: "dialogue" }, files: [] }, undefined as never) as any).success).toBe(true);  
  });
  it("extras: list, add, rename, trim, split, export", () => {
    expect(run("list_tracks", {}).data.tracks).toHaveLength(3);
    expect(run("add_track", { name: "ui" }).success).toBe(true);
    expect(run("add_track", { name: "ui" }).success).toBe(false);
    expect(run("add_track", { name: " " }).success).toBe(false);
    expect(run("rename_track", { from: "ui", to: "ui2" }).success).toBe(true);
    expect(run("rename_track", { from: "gone", to: "x" }).success).toBe(false);
    expect(run("rename_track", { from: "ui2", to: "foley_track_1" }).success).toBe(false);
    expect(run("rename_track", { from: "foley_track_1", to: "steps" }).success).toBe(true);
    expect(editor.clips.find((c) => c.track_id === TRK.step)!.lane).toBe("steps");
    const t = run("trim_clip", { track_id: TRK.hit, in_seconds: 0.6, out_seconds: 1.6 });
    expect(t.data).toMatchObject({ start_seconds: 12.7, visible_seconds: 1 });
    expect(run("trim_clip", { track_id: TRK.hit, in_seconds: 2, out_seconds: 1 }).success).toBe(false);
    expect(run("trim_clip", { track_id: "trk_zzz" }).success).toBe(false);
    expect(run("split_clip", { track_id: TRK.amb, at_seconds: 8 }).data.clip_ids).toHaveLength(2);
    expect(editor.clips.filter((c) => c.track_id === TRK.amb).map((c) => [c.start, c.source_in, c.visible])).toEqual([[10, 0, 8], [18, 8, 12]]);
    expect(run("split_clip", { track_id: TRK.amb, at_seconds: 99 }).success).toBe(false);
    expect(run("trim_clip", { track_id: TRK.amb }).success).toBe(false); // names two clips
    const stems = run("export_stems", {}).data;
    expect(stems.stems).toHaveLength(4);
    expect(stems.lanes).toContain("steps");
    expect(editor.definitions.every((d) => !/video|clip_video|render_video/i.test(d.name))).toBe(true);
  });
});
