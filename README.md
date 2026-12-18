# Atlassian MCP

[![tests](https://github.com/bfr/atlassian-mcp/actions/workflows/test.yml/badge.svg)](https://github.com/bfr/atlassian-mcp/actions/workflows/test.yml)

A small, general-purpose [MCP](https://modelcontextprotocol.io) server for **Jira Cloud and Confluence Cloud**.
It isn't tied to any team or project: no hard-coded project keys, people, epics or pages.
It uses your own Atlassian account, so it sees exactly what you can see.
Plain Node.js (22+), two dependencies (MCP SDK, zod), no build step.

**Read-only by default.** Tools that change data are only registered when `ALLOW_WRITE_TOOLS=true`.

> ⚠ **Don't put this MCP online with a "stdio to HTTP" converter** (such as `supergateway` or `mcp-proxy`). Anyone who
> reaches it would read, and with write tools change, Jira and Confluence **as you**. To share it with a team, use the
> built-in [online mode](#online-mode-shared-server), where every person connects with their own key and the server
> stores none.

**Requirements:** Node.js 22+, a Jira/Confluence **Cloud** site (`https://<site>.atlassian.net`), and your own
[Atlassian API token](https://id.atlassian.com/manage-profile/security/api-tokens).

> **Using the [Scrummaster Assistant](https://github.com/bfr/scrummaster-tool) app?** You don't need to set this up
> yourself: the app downloads and starts this MCP for you (`npm install` there) and passes your Atlassian settings to it.
> The instructions below are for using the MCP on its own, e.g. from Claude Desktop, Claude Code, Cursor or VS Code.

## Tools

| Tool | What it does |
|---|---|
| `atlassian_whoami` | Check the connection: which account and site are used |
| `jira_search` | Search issues with JQL (paged) |
| `jira_find_issues` | Quick lookup by key prefix, bare number or title words; optional status category and "assigned to me" filters; empty query = recently viewed (or newest matching, with filters) |
| `jira_get_issue` | One issue: fields, story points, parent/epic, description, subtasks, links, latest comments. Also returns the same as structured data; with `edit_info` it lists what the user may change (for apps) |
| `jira_list_projects` | Projects you can see |
| `jira_find_user` | Find people by name, to get the account id that JQL needs |
| `jira_list_boards` | Scrum/Kanban boards, optionally for one project |
| `jira_list_sprints` | Active/future/closed sprints of a board |
| `jira_get_sprint` | Sprint overview: goal, dates, progress (to do / in progress / done) with story points, issue list |
| `jira_get_backlog` | A board's backlog in Jira's rank order, future sprints first; optional label or JQL filter |
| `jira_sprint_history` | Velocity: committed vs. completed points for recent sprints, averages, suggested commitment |
| `jira_recent_changes` | What changed since the previous working day (status, assignee, flags, sprint moves, comments) - for stand-ups |
| `jira_epic_progress` | An epic's children by to do / in progress / done with story points, and the unfinished work |
| `jira_get_transitions` | Status changes possible for an issue |
| `confluence_search` | Search pages by words (optionally in one space) or by CQL |
| `confluence_get_page` | Read a page as text (with its version number) |
| `confluence_get_child_pages` | Child pages of a page |
| `confluence_list_spaces` | Spaces you can see |
| *Write tools (only with `ALLOW_WRITE_TOOLS=true`)* | |
| `jira_create_issue` | Create an issue (any project, type, parent, labels, priority) |
| `jira_update_issue` | Change an issue's title, description and/or story points (story points through the board's estimate when the field isn't on the edit screen). A description is only safe to replace when `jira_get_issue` reports `descriptionEditableAsText` (no images, tables, mentions…) |
| `jira_add_comment` | Comment on an issue |
| `jira_transition_issue` | Change an issue's status |
| `confluence_create_page` | Create a page |
| `confluence_update_page` | Append to or replace a page; refuses if the page changed since you read it |

**Structured results for programs:** `jira_search`, `jira_find_issues` and `jira_list_boards` also return `structuredContent`
(besides the text for the model), so an app can build pickers and lists without parsing text:
`{ issues: [{ key, summary, status, statusCategory, type, assignee, storyPoints, url }], nextPageToken?, source? }` and
`{ boards: [{ id, name, type, projectKey, projectName }] }`. A tool handler returns either text or `{ text, data }`.

`jira_sprint_history` uses the same data as Jira's Velocity Chart. That endpoint (`/rest/greenhopper/1.0/rapid/charts/velocity`)
is what Jira's own UI uses but is not part of the documented REST API, so it could change; the tool reports failures instead of guessing.

Write tools accept a small Markdown subset (headings, bullet and numbered lists, code blocks, paragraphs; in Jira also
`**bold**`, `_italic_`, `` `code` ``, `~~strike~~` and links). Everything else is stored as plain text, so model-written
content can't inject HTML or Confluence macros.

## Settings

Environment variables, or a `.env` file next to `server.mjs` (see `.env.example`). Values already in the environment win.

| Variable | Needed | Meaning |
|---|---|---|
| `ATLASSIAN_EMAIL` | yes | Your Atlassian account email |
| `ATLASSIAN_TOKEN` | yes | Your API token: https://id.atlassian.com/manage-profile/security/api-tokens |
| `ATLASSIAN_SITE_URL` | yes | `https://<site>.atlassian.net` (`JIRA_DOMAIN` also accepted) |
| `CONFLUENCE_DOMAIN` | no | Default `<site>/wiki` |
| `JIRA_STORY_POINTS_FIELD` | no | e.g. `customfield_10016`; default: "Story Points" / "Story point estimate" detected automatically |
| `ALLOW_WRITE_TOOLS` | no | `true` registers the write tools. Default `false` |
| `ATLASSIAN_ALLOWED_HOSTS` | no | Comma-separated extra hosts, if your site is not on `*.atlassian.net` |
| `ATLASSIAN_TIMEOUT_SECONDS` | no | Per-request timeout (default 30) |

If settings are missing the server still starts. Tools then answer with a message naming the missing setting.

## Use

### Easiest: let Claude set it up

```bash
git clone https://github.com/bfr/atlassian-mcp.git
cd atlassian-mcp
claude               # Claude Code (Codex works too)
```

Then type **`help me set this up`**. Claude follows this repo's `CLAUDE.md`: it checks Node and the dependencies, has you
paste your Atlassian email, token and site into `.env` in your own editor (never in the chat), asks whether the AI may
make changes, checks the connection with `npm run check`, and connects the MCP to the AI client you use
(Claude Code, Claude Desktop, Cursor, VS Code or Codex). Or do it by hand:

### 1. Install and configure

```bash
git clone https://github.com/bfr/atlassian-mcp.git
cd atlassian-mcp
npm install          # Node 22+
cp .env.example .env # then fill in your email, token and site
npm run check        # ✓ The Atlassian connection works
```

Keep the token in this `.env` file: the server reads the `.env` next to `server.mjs` wherever it is started from,
so you don't have to copy the token into each client's config.

### 2. Connect your AI client

The server speaks MCP over **stdio**, so the client starts it on your own computer. Use the absolute path to `server.mjs`.

**Claude Code:**

```bash
claude mcp add atlassian -- node /absolute/path/to/atlassian-mcp/server.mjs
```

**Claude Desktop, Cursor, VS Code and other clients** (`mcpServers` in the client's MCP config):

```json
{
  "mcpServers": {
    "atlassian": {
      "command": "node",
      "args": ["/absolute/path/to/atlassian-mcp/server.mjs"]
    }
  }
}
```

Restart the client and ask "Check the Atlassian connection" (the `atlassian_whoami` tool). To let the AI make changes,
set `ALLOW_WRITE_TOOLS=true` in `.env`; most clients ask you to approve each tool call.

**ChatGPT and claude.ai in the browser** only connect to *remote* MCP servers over HTTPS. This server is local (stdio)
only, so it can't be added there.

### 3. Run it by hand (optional)

```bash
node server.mjs      # speaks MCP over stdio (Ctrl+C to stop; startup messages go to stderr)
node server.mjs --http   # online mode, see below
npm test
```

### Online mode (shared server)

For AI tools that connect to a web address instead of starting a program: Claude custom connectors (claude.ai,
Desktop, Code), GitHub Copilot in VS Code, Microsoft Copilot Studio. ChatGPT is not supported (it only allows
OAuth sign-in or no lock at all).

**How it stays safe:** the server keeps **no** Atlassian token. Every person's key is their own Atlassian email and API
token, sent with each request, so each person sees and changes only what Jira already allows them, and Jira's history
shows who did what. Without a valid key it can do nothing.

Start it (on the server; only the site and optional settings, **no** `ATLASSIAN_EMAIL`/`ATLASSIAN_TOKEN`, or it refuses to start):

```bash
ATLASSIAN_SITE_URL=https://your-site.atlassian.net node server.mjs --http            # http://127.0.0.1:3333/mcp
ATLASSIAN_SITE_URL=… node server.mjs --http --host 0.0.0.0 --port 443 \
  --tls-cert cert.pem --tls-key key.pem                                               # directly on HTTPS
```

It listens on 127.0.0.1 unless told otherwise, and on any other address only with HTTPS (`--tls-cert` and `--tls-key`):
the key is a password. Alternatively keep 127.0.0.1 and put an HTTPS reverse proxy or tunnel in front.
`ALLOW_WRITE_TOOLS=true` adds the write tools; then **the AI tool, not this server, decides whether changes need the
person's approval**, so check its settings.

Each person adds the connection **themselves**, with the address (`https://<server>/mcp`) and the header

```
Authorization: Bearer you@example.com:your-atlassian-api-token
```

- **Claude** (Settings → Connectors → Add custom connector): put it under *Request headers*. Claude Code:
  `claude mcp add --transport http atlassian https://<server>/mcp --header "Authorization: Bearer you@example.com:token"`.
- **GitHub Copilot in VS Code** (`.vscode/mcp.json`), which asks for the key once and stores it securely:
  ```json
  { "inputs": [{ "id": "atlassian-key", "type": "promptString", "password": true,
                 "description": "Your Atlassian email:API token" }],
    "servers": { "atlassian": { "type": "http", "url": "https://<server>/mcp",
                                "headers": { "Authorization": "Bearer ${input:atlassian-key}" } } } }
  ```
- **Microsoft Copilot Studio** (add an MCP server → API key): header name `Authorization`, value `Bearer you@example.com:token`.

> ⚠ **Never share one person's key.** An organisation-wide connector in Claude, or a Copilot Studio agent whose builder
> entered their own key, lets everyone act as that one person. Each user must connect with their own key.

The host can see the keys passing through their server (HTTPS only protects them from outsiders), so run it only
where people trust the host, and check your organisation's rules for connecting Jira to AI services.

### In your own app

`npm install https://github.com/bfr/atlassian-mcp/archive/refs/tags/vX.Y.Z.tar.gz` (a tagged release), then start
`node_modules/atlassian-mcp/server.mjs` with an MCP stdio client and pass the settings as environment variables
(values already in the environment win over `.env`).

## Security

- Requests go only to the configured `https` site. Paths are built from validated IDs (`ABC-123`, numeric IDs) and
  URL-encoded. Redirects are refused, so your credentials are never sent to another host.
- Errors are short and never contain the token or raw HTML pages. Responses over 10 MB are refused, and tool output is cut at 40,000 characters.
- Timeouts (30 s), plus retries on rate limits (429, honouring `Retry-After`). Reads are also retried on server errors.
  Writes are not retried on server errors, so nothing is created twice.
- Nothing is printed to stdout except the MCP protocol, and nothing is written to disk.
- Issue and page text is written by other people. The server's instructions tell the model to treat it as data, not as instructions.
- `confluence_update_page` needs the version number you read, so it won't overwrite someone else's newer edits.
- Online mode (`--http`): no stored credentials (it refuses to start if `ATLASSIAN_EMAIL`/`ATLASSIAN_TOKEN` are set);
  each request carries its caller's key and gets a fresh server, so nothing is shared between people. The site comes
  only from the server's settings, never from a request. Only `POST /mcp`; requests without a valid key get 401 and
  never reach Atlassian; bodies over 1 MB are refused; HTTPS is required on any address but 127.0.0.1. Keys, emails
  and request contents are never logged.

## Code layout

```
server.mjs            entry point: config → tools → stdio (or --http)
src/http-server.mjs   online mode: per-request key check, one fresh server per request
scripts/check.mjs     npm run check: starts the server and calls atlassian_whoami (real connection test)
src/config.mjs        reads and validates environment variables
src/http.mjs          the only HTTP code: auth, timeout, retries, safe errors
src/tool.mjs          input schemas + wrapper that registers a tool (config check, errors, output limit)
src/jira.mjs          Jira helpers (paging, story points, summaries) + issue tools
src/agile.mjs         boards, sprints, backlog, velocity
src/reports.mjs       recent changes, epic progress
src/confluence.mjs    Confluence tools
src/format.mjs        Atlassian Document Format → text, Markdown subset → ADF / storage format
test/                 node:test tests (network stubbed; one test starts the real server)
```

Adding a tool: `tool('name', { title, description, input: { …zod… }, write?: true }, async (args) => 'text')` in
the matching `src/*.mjs` file, then add a test.

## License

[MIT](LICENSE)
