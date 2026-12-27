// SECRET=whsec_... node examples/webhook-receiver.mjs
import { createServer } from "node:http";
import { verifyWebhook } from "falcore";

createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try {
    const event = await verifyWebhook(Buffer.concat(chunks), String(req.headers["falcore-signature"] ?? ""), process.env.SECRET);
    console.warn("event", event.type);
    res.writeHead(200).end();
  } catch (e) {
    res.writeHead(400).end(String(e.message));
  }
}).listen(8080);
