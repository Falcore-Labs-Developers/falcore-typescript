// Soundscape Studio: turn a scene description into a small sound kit (three ambience layers and a music bed).
//   npx tsx soundscape.ts "rainy night street" --mood calm --out kit
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  APIConnectionError, APIStatusError, AuthenticationError, Catalyst, FalcoreError, InvalidRequestError, QuotaExceededError, RateLimitError,
} from "falcore";

function ambiencePrompts(scene: string, mood: string): string[] {
  // Three layers that sit together: a bed, close detail and distant depth.
  return [
    `${scene}, steady ambient bed, ${mood} mood`,
    `${scene}, close detail sounds, ${mood} mood`,
    `${scene}, distant background layers, ${mood} mood`,
  ];
}

interface Options { scene: string; mood: string; out: string; musicSeconds: number; background: boolean }

async function buildKit(catalyst: Catalyst, o: Options) {
  await mkdir(o.out, { recursive: true });
  let spent = 0;

  // 1. Check the balance first (free, and works at a zero balance).
  const balance = (await catalyst.usage.get()).plumes.remaining;
  console.log(`Balance: ${balance} plumes`);
  if (balance <= 0) throw new Error("No plumes left. Ask your administrator to top up, or use a fal_test_ key.");

  // 2. Three ambience layers in one call.
  const prompts = ambiencePrompts(o.scene, o.mood);
  console.log(`Generating ${prompts.length} ambience layers...`);
  const sounds = await catalyst.wave.generate({ prompts, duration: 8 });
  spent += sounds.usage.plumes;
  const files: Array<Record<string, string>> = [];
  for (const [i, f] of sounds.files.entries()) {
    const path = await catalyst.download(f, join(o.out, `ambience-${i + 1}.mp3`));
    files.push({ name: `ambience-${i + 1}.mp3`, role: "ambience", prompt: prompts[i]!, file_id: f.file_id });
    console.log(`  saved ${path}`);
  }

  // 3. A music bed. Short tracks can be waited for; long ones run in the background.
  const musicPrompt = `${o.mood} underscore for: ${o.scene}`;
  console.log(`Composing ${o.musicSeconds}s of music${o.background ? " in the background" : ""}...`);
  let master;
  if (o.background) {
    const job = await catalyst.composer.compose(musicPrompt, { effort: "low", duration: o.musicSeconds, async: true });
    const env = await job.wait({ timeoutMs: 600_000, onProgress: (e) => console.log(`  music is ${e.status}`) });
    master = env.files.find((f) => f.role === "master")!;
    spent += env.usage.plumes;
  } else {
    const song = await catalyst.composer.compose(musicPrompt, { effort: "low", duration: o.musicSeconds });
    master = song.master!;
    spent += song.usage.plumes;
  }
  const path = await catalyst.download(master, join(o.out, "music.mp3"));
  files.push({ name: "music.mp3", role: "music", prompt: musicPrompt, file_id: master.file_id });
  console.log(`  saved ${path}`);

  // 4. Write down what was made.
  const manifest = { scene: o.scene, mood: o.mood, session_id: catalyst.sessionId, plumes_spent: spent, files };
  await writeFile(join(o.out, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(`Done. ${spent} plumes spent. Manifest: ${join(o.out, "manifest.json")}`);
}

function parseArgs(argv: string[]): Options {
  const o: Options = { scene: "", mood: "calm", out: "kit", musicSeconds: 30, background: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--mood") o.mood = argv[++i] ?? o.mood;
    else if (a === "--out") o.out = argv[++i] ?? o.out;
    else if (a === "--music-seconds") o.musicSeconds = Number(argv[++i] ?? o.musicSeconds);
    else if (a === "--background") o.background = true;
    else if (!a.startsWith("--")) o.scene = a;
  }
  if (!o.scene) { console.error('Usage: soundscape.ts "rainy night street" [--mood calm] [--out kit] [--music-seconds 30] [--background]'); process.exit(2); }
  return o;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  try {
    const catalyst = new Catalyst(); // reads FALCORE_API_KEY (and FALCORE_BASE_URL when you point it at the mock); throws if no key is set
    await buildKit(catalyst, options);
    return 0;
  } catch (e) {
    if (e instanceof InvalidRequestError) console.error(`Check your input: ${e.message}`);
    else if (e instanceof AuthenticationError) console.error(`Your key was refused (${e.code}). Check FALCORE_API_KEY.`);
    else if (e instanceof QuotaExceededError) console.error(`Out of plumes: ${JSON.stringify(e.details)}. Nothing was charged for the failed call.`);
    else if (e instanceof RateLimitError) console.error(`Slow down: try again in ${e.retryAfter ?? "a few"} seconds.`);
    else if (e instanceof APIConnectionError) console.error("Could not reach the API. Check your network and try again.");
    else if (e instanceof APIStatusError) console.error(`The API said ${e.status} ${e.code}. Quote request ${e.requestId} to support.`);
    else console.error(e instanceof Error ? e.message : e);
    return 1;
  }
}

process.exitCode = await main();
