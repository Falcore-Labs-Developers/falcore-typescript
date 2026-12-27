// node examples/score-a-video.mjs clip.mp4
import Falcore from "falcore";

const client = new Falcore();
const result = await client.soundDesign.scoreVideo({
  file: process.argv[2],
  prompt: "Ambient room tone, footsteps and one door slam",
  approve: "auto",
  outDir: "sounds",
  onProgress: console.warn,
});
console.warn(`${result.files.length} layers saved to sounds/`);
