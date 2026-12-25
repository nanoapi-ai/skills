# NanoAPI skills

Generate and edit videos and images with [NanoAPI](https://nanoapi.ai) from your AI assistant
(Claude Code, Codex, Cursor and other agents that support [Agent Skills](https://agentskills.io)).
More at https://nanoapi.ai/skills.

Ask in plain words, for example *"make a 5 second 16:9 video of a red fox running through snow"*.
The assistant picks a model, **tells you the price and waits for your OK**, then creates the task,
waits for it and downloads the result.

Models include Seedance, Kling, Veo, Wan, Magi, Nano Banana, GPT Image, Seedream and editing tools
(upscale, reframe, translate, trim, merge, remove background). See the full list with prices at
https://nanoapi.ai.

## Setup

1. Create an API key at https://nanoapi.ai/console/api-keys and set it in your shell profile (`~/.zshrc`, `~/.bashrc`):

   ```bash
   export NANOAPI_API_KEY="your-key"
   ```

   Do not paste the key into the chat. Setting a spending limit on the key is a good idea.
   Top up your balance at https://nanoapi.ai/console/recharge.

2. Install the skill (needs Node.js 18+ to run).

   **Claude Code**

   Run these one at a time in Claude Code. First add the marketplace:

   ```
   /plugin marketplace add nanoapi-ai/skills
   ```

   Then install the plugin:

   ```
   /plugin install nanoapi@nanoapi
   ```

   **Any agent** (with the [skills](https://github.com/vercel-labs/skills) CLI)

   ```bash
   npx skills add nanoapi-ai/skills
   ```

   **Manually**: copy `skills/nanoapi` into your agent's skills directory, for example
   `~/.claude/skills/nanoapi` or `~/.agents/skills/nanoapi`.

Restart the assistant after setting the key.

## Using MCP instead

If your assistant supports remote MCP servers, you can connect it to `https://mcp.nanoapi.ai`
with the same key, without installing anything (setup for each client:
https://nanoapi.ai/mcp-server):

```bash
claude mcp add --transport http nanoapi https://mcp.nanoapi.ai --header "Authorization: Bearer $NANOAPI_API_KEY"
```

Other clients: add an HTTP MCP server with that URL and the header
`Authorization: Bearer <your key>`.

## Command line

The skill's script also works on its own:

```bash
node skills/nanoapi/scripts/nanoapi.mjs models --type video
node skills/nanoapi/scripts/nanoapi.mjs quote request.json
node skills/nanoapi/scripts/nanoapi.mjs create request.json --max-cost 0.91 --out ./nanoapi-output
node skills/nanoapi/scripts/nanoapi.mjs task <task_id> --wait --download ./nanoapi-output
node skills/nanoapi/scripts/nanoapi.mjs balance
```

`request.json` holds the task request, e.g.
`{"model":"seedance-2.5","mode":"text_to_video","prompt":"A red fox running through snow","resolution":"720p","aspect_ratio":"16:9","duration":5}`.
Requests are only read from files, never from inline JSON.

## Notes

- Every task is billed to your NanoAPI balance. Failed tasks are refunded automatically.
- `--max-cost` caps what a task can cost; above it the task is not run.
- Input media must be public https links.
- Result links are kept for 15 days; the script downloads them for you.

## License

MIT
