// Client tools: let the agent act inside your editor. Register tools for a session, list them, and let the runner answer the agent's calls.
//   FALCORE_API_KEY=fal_test_... node client-tools.mjs
import { Catalyst, Tool } from "falcore";

const catalyst = new Catalyst(); // reads FALCORE_API_KEY; creates a session for you
console.log("session:", catalyst.sessionId);

const placeClip = new Tool({
  name: "place_clip",
  description: "Place an audio file on the timeline",
  params: [
    { name: "file_id", type: "string", description: "The file to place", required: true },
    { name: "start", type: "number", description: "Start time in seconds", required: true },
  ],
});
const result = await catalyst.tools.register([placeClip]);
console.log("registered:", result.accepted, "as", result.client_id);

for (const tool of await catalyst.tools.list()) console.log("listed:", tool.name, "-", tool.description);

// The runner calls your function when the agent asks for the tool.
const runner = catalyst.toolRunner("sdk");
runner.tool("place_clip", { description: "Place an audio file on the timeline", input_schema: placeClip.toDefinition().input_schema }, (call) => {
  console.log("agent asked for:", call.tool_name, call.arguments);
  return { track: 2, offset: call.arguments.start };
});
const answer = await runner.run({ message: "Put a whoosh at 2.5 seconds" });
console.log("agent says:", answer.data.reply);

catalyst.updateSessionId("customer-42"); // a new session: its tools are separate
console.log("tools in customer-42:", (await catalyst.tools.list()).length);
