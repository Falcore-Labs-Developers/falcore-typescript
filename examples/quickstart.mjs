// node examples/quickstart.mjs   (needs FALCORE_API_KEY; a fal_test_ key costs nothing)
import Falcore from "falcore";

const client = new Falcore();
const result = await client.wave.generate({ session_id: "quickstart", prompt: "rain on a tin roof", duration: 4 });
const path = await client.files.download({ session_id: "quickstart", file_id: result.files[0].file_id }, "rain.wav");
console.log("saved", path, "request", result.request_id);
