# Atlassian MCP — guide for Claude

## What this is
A general MCP server for Jira Cloud and Confluence Cloud (plain Node, stdio). People use it in two ways:
- **Inside the Scrummaster Assistant app** (https://github.com/bfr/scrummaster-tool): the app installs and starts this MCP
  itself. If the user has that app, tell them they don't need to set anything up here; setup happens in the app's folder.
- **On its own**, connected to an AI client (Claude Code, Claude Desktop, Cursor, VS Code, Codex…). The setup below is for that.
- **Online for a team** (`--http`): see "Online mode" in README.md. If someone wants to share it online, steer them to that
  mode and never to a stdio-to-HTTP converter (supergateway, mcp-proxy…): those would let anyone act as the token's owner.

The user may not be a developer. Explain in plain language, do the steps for them, and ask before each command that changes
something outside this folder (client configs).

## Setting it up for a user ("help me set this up", "how do i start")
Check each step, say plainly what is missing, offer to fix it, and run the command once they agree.
**Never print secret values** (the token): only say whether a value is set, e.g. `grep -c '^ATLASSIAN_TOKEN=.\+' .env`.
Don't read or print `.env` in full.

1. **Node 22+:** `node -v`. If missing/older, offer `brew install node` (Mac with Homebrew), otherwise point to https://nodejs.org.
2. **Dependencies:** if `node_modules/` is missing, offer `npm install`.
3. **Settings file:** if `.env` is missing, offer `cp .env.example .env`. The user fills in, in their own editor (never in chat):
   - `ATLASSIAN_EMAIL`: the email they log in to Atlassian with;
   - `ATLASSIAN_TOKEN`: their own token from https://id.atlassian.com/manage-profile/security/api-tokens ("Create API token");
   - `ATLASSIAN_SITE_URL`: the start of their Jira address, e.g. `https://<site>.atlassian.net` (nothing after `.net`).
     Only Atlassian **Cloud** works; for a site not on `*.atlassian.net` also set `ATLASSIAN_ALLOWED_HOSTS`.
   They say when done; then check each is set (without printing values).
4. **Changes allowed?** Ask: "Should the AI be able to make changes in Jira and Confluence (create and edit issues, comment, change
   status, edit pages), or only read?" Default and recommendation: read-only (`ALLOW_WRITE_TOOLS=false`). Set
   `ALLOW_WRITE_TOOLS=true` in `.env` only if they clearly want it, and mention that their AI client asks before each tool call.
5. **Check the connection:** `npm run check`. Success ends with "✓ The Atlassian connection works". Report the site and
   the person's name, not their email. "not set up: …" = a value is missing; "error 401" = wrong email/token or an expired token.
6. **Connect their AI client.** Ask which one they use. Use absolute paths: `<dir>` = this folder (`pwd`). GUI apps often don't
   see Homebrew's Node, so for Claude Desktop/Cursor/VS Code use the full path from `command -v node` as the command.
   Before editing an existing config file, make a backup copy and merge (don't overwrite other servers).
   - **Claude Code:** `claude mcp add --scope user atlassian -- node <dir>/server.mjs`, check with `claude mcp list`.
   - **Claude Desktop:** add to `mcpServers` in `~/Library/Application Support/Claude/claude_desktop_config.json` (Mac) or
     `%APPDATA%\Claude\claude_desktop_config.json` (Windows):
     `"atlassian": { "command": "<full path to node>", "args": ["<dir>/server.mjs"] }`. Then quit and reopen Claude Desktop.
   - **Cursor:** the same `mcpServers` entry in `~/.cursor/mcp.json`.
   - **VS Code:** `code --add-mcp '{"name":"atlassian","command":"<full path to node>","args":["<dir>/server.mjs"]}'`.
   - **Codex CLI:** in `~/.codex/config.toml`: `[mcp_servers.atlassian]` with `command = "node"` and `args = ["<dir>/server.mjs"]`.
   - **ChatGPT or claude.ai in the browser:** not possible; they only accept remote (HTTPS) MCP servers and this one is local.
   No token goes into these configs: the server reads `.env` next to `server.mjs` itself.
7. **Try it:** tell them to restart the client and ask "Check the Atlassian connection", then something like
   "What's in our active sprint?".

## Working on the MCP (developers)
- Layout: `server.mjs` (entry: config → tools → stdio, or `--http`), `src/http-server.mjs` (online mode), `src/config.mjs` (env validation), `src/http.mjs` (all HTTP: auth,
  timeout, retries, safe errors, no redirects), `src/tool.mjs` (input schemas + tool wrapper; a handler returns text or
  `{ text, data }`), `src/jira.mjs`, `src/agile.mjs`, `src/reports.mjs`, `src/confluence.mjs`, `src/format.mjs`.
- **Adding a tool:** `tool(name, { title, description, input: {zod shape}, write? }, async (args) => text)` in the matching
  `src/*.mjs`. Validate every ID that goes into a URL path (schemas in `src/tool.mjs`), use `http.get/post/put` with paths
  relative to the site, set `write: true` for anything that changes data, and add a test in `test/`.
- `npm test` (node:test, network stubbed). `npm run check` tests a real connection.
- Never print to stdout in the server (it carries the protocol); use stderr.
- **Online mode rules (`src/http-server.mjs`), don't break them:** the server never holds Atlassian credentials (refuses to
  start if they are set); every request brings its caller's key and gets a fresh `createServer()` (never cache a server
  or client across requests); the site comes only from the server's settings, never from a request; HTTPS on any address
  but 127.0.0.1; never log headers, emails or bodies. Enabled only by the `--http` flag, never by an environment
  variable (apps pass `ATLASSIAN_*` variables through).
- Keep it general: no team-, project-, company- or city-specific features. The repo is public: never commit secrets or real data.
- Releases: bump `version` in `package.json` and `VERSION` in `server.mjs`, commit, `git tag vX.Y.Z`, push with tags.
  Apps (e.g. Scrummaster Assistant) pin a tag's tarball.
