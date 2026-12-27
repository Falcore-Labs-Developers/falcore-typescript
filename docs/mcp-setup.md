# Use Falcore from your AI tool (MCP)

Falcore is a remote MCP server at `https://api.falcorelabs.com/mcp` (Streamable HTTP, stateless, `Authorization: Bearer <key>`). It uses the same key, limits and balance as the REST API. Get a key from your dashboard; use a `fal_test_` key to try it for free (results are small canned sounds).

What you can ask for once connected: *"Make three short rain sounds for session `demo`"*, *"Compose 30 seconds of calm piano"*, *"Sound-design this video"* (the tools take a `session_id` you choose; reuse it to continue). 14 tools: `chat`, `generate_sound`, `compose_music`, `upload_video`, `score_video`, `approve_plan`, `edit_plan`, `get_session`, `get_file_url`, `regenerate_layer`, `register_editor_tools`, `get_request`, `cancel_request`, `get_usage`. Two prompts (`sound_design_for_video`, `ambience_for_scene`) and resources `falcore://session/{id}` and `falcore://file/{id}`. Long jobs can run in the background (`async: true`) and be followed with `get_request`.

Replace `$FALCORE_API_KEY` with your key (or keep it in an environment variable).

## Claude Code
```bash
claude mcp add --transport http falcore https://api.falcorelabs.com/mcp --header "Authorization: Bearer $FALCORE_API_KEY"
```

## Claude Desktop
Settings, Developer, Edit Config, then add (this uses the bridge, which Claude Desktop can launch):
```json
{ "mcpServers": { "falcore": { "command": "npx", "args": ["-y", "@falcore/mcp"], "env": { "FALCORE_API_KEY": "fal_live_..." } } } }
```
(Claude.ai custom connectors will use OAuth; until that ships, use the bridge.)

## Cursor
`~/.cursor/mcp.json` (or the project's `.cursor/mcp.json`):
```json
{ "mcpServers": { "falcore": { "url": "https://api.falcorelabs.com/mcp", "headers": { "Authorization": "Bearer ${env:FALCORE_API_KEY}" } } } }
```

## VS Code (GitHub Copilot)
`.vscode/mcp.json`:
```json
{ "servers": { "falcore": { "type": "http", "url": "https://api.falcorelabs.com/mcp", "headers": { "Authorization": "Bearer ${input:falcore-key}" } } },
  "inputs": [ { "id": "falcore-key", "type": "promptString", "description": "Falcore API key", "password": true } ] }
```

## Windsurf
`~/.codeium/windsurf/mcp_config.json`:
```json
{ "mcpServers": { "falcore": { "serverUrl": "https://api.falcorelabs.com/mcp", "headers": { "Authorization": "Bearer ${env:FALCORE_API_KEY}" } } } }
```

## Anything that can launch a command
```bash
FALCORE_API_KEY=fal_live_... npx -y @falcore/mcp
```

## Check it works
```bash
npx @modelcontextprotocol/inspector            # choose "Streamable HTTP", URL above, header Authorization: Bearer <key>
```
or call it by hand:
```bash
curl -s https://api.falcorelabs.com/mcp -H "Authorization: Bearer $FALCORE_API_KEY" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq '.result.tools[].name'
```

## Good to know
- When your balance runs out or a rate limit is hit, a tool call returns an ordinary tool error (`QUOTA_EXCEEDED`, `RATE_LIMITED`) so the assistant can tell you; nothing is charged for a failed call. `get_usage` shows what is left.
- Text that comes back (replies, plans, file names) is model- or user-written. Falcore caps each string at 20 000 characters and tells the assistant to treat results as data, but still review what your assistant does with it.
- A key can be limited to the `mcp` scope when you create it, so an assistant never holds a key that can also do everything else.
