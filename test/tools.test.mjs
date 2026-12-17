// End-to-end tests: real MCP server + client over stdio (spawned) and in-memory with a stubbed network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../server.mjs';

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const ENV = { ATLASSIAN_EMAIL: 'a@example.com', ATLASSIAN_TOKEN: 'secret', ATLASSIAN_SITE_URL: 'https://example.atlassian.net' };

async function connect(env, routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body && JSON.parse(init.body) });
    const key = `${init.method} ${u.pathname}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ errorMessages: [`no route ${key}`] }), { status: 404 });
    const out = typeof handler === 'function' ? handler(u, init) : handler;
    return new Response(JSON.stringify(out), { status: 200 });
  };
  const { server } = createServer(env, { fetchImpl, sleep: async () => {}, log: () => {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 't', version: '1' });
  await client.connect(b);
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
  };
  return { client, call, calls };
}

test('stdio: starts without config, exposes only read-only tools, explains missing settings', async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], cwd: '/', env: { PATH: process.env.PATH, ATLASSIAN_MCP_SKIP_DOTENV: '1' }, stderr: 'pipe' });
  let stderr = '';
  transport.stderr.on('data', (d) => { stderr += d; });
  const client = new Client({ name: 't', version: '1' });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.ok(tools.length >= 10);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true), 'no write tools by default');
  assert.ok(!tools.some((t) => /create|update|comment|transition_issue/.test(t.name)));
  const r = await client.callTool({ name: 'jira_get_issue', arguments: { key: 'ABC-1' } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not set up: .*ATLASSIAN_EMAIL/);
  await client.close();
  assert.match(stderr, /not fully configured/);
});

test('write tools appear only with ALLOW_WRITE_TOOLS=true and are marked not read-only', async () => {
  const { client } = await connect({ ...ENV, ALLOW_WRITE_TOOLS: 'true' }, {});
  const { tools } = await client.listTools();
  const create = tools.find((t) => t.name === 'jira_create_issue');
  assert.equal(create.annotations.readOnlyHint, false);
  assert.equal(tools.find((t) => t.name === 'confluence_update_page').annotations.destructiveHint, true);
});

test('invalid input is rejected before any request', async () => {
  const { call, calls } = await connect(ENV, {});
  const r = await call('jira_get_issue', { key: '../../rest/api/3/myself' });
  assert.equal(r.isError, true);
  assert.equal(calls.length, 0);
});

test('jira_get_issue formats fields, description, auto-detected story points and comments', async () => {
  const { call, calls } = await connect(ENV, {
    'GET /rest/api/3/field': [{ id: 'customfield_10016', name: 'Story point estimate' }, { id: 'summary', name: 'Summary' }],
    'GET /rest/api/3/issue/ABC-7': {
      key: 'ABC-7',
      fields: {
        summary: 'Fix login', status: { name: 'In Progress' }, issuetype: { name: 'Bug' }, assignee: { displayName: 'Maija' },
        customfield_10016: 3, parent: { key: 'ABC-1', fields: { summary: 'Auth epic' } },
        description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Steps here' }] }] },
      },
    },
    'GET /rest/api/3/issue/ABC-7/comment': { total: 1, comments: [{ author: { displayName: 'Matti' }, created: '2026-01-02T10:00:00Z', body: 'Looks good' }] },
  });
  const r = await call('jira_get_issue', { key: 'ABC-7' });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /# ABC-7: Fix login/);
  assert.match(r.text, /Story points: 3/);
  assert.match(r.text, /Parent: ABC-1 - Auth epic/);
  assert.match(r.text, /Steps here/);
  assert.match(r.text, /\*\*Matti\*\*, 2026-01-02:\nLooks good/);
  assert.match(r.text, /https:\/\/example\.atlassian\.net\/browse\/ABC-7/);
  assert.match(calls[1].query.fields, /customfield_10016/);
});

test('jira_search uses the enhanced search endpoint and offers the next page token', async () => {
  const { call, calls } = await connect({ ...ENV, JIRA_STORY_POINTS_FIELD: 'customfield_10027' }, {
    'POST /rest/api/3/search/jql': { issues: [{ key: 'ABC-1', fields: { summary: 'One', status: { name: 'To Do' }, customfield_10027: 5 } }], nextPageToken: 'tok', isLast: false },
  });
  const r = await call('jira_search', { jql: 'project = ABC', max_results: 1 });
  assert.match(r.text, /\*\*ABC-1\*\* \[To Do\] One/);
  assert.match(r.text, /SP: 5/);
  assert.match(r.text, /next_page_token="tok"/);
  assert.equal(calls[0].body.maxResults, 1);
  assert.ok(calls[0].body.fields.includes('customfield_10027'));
});

test('Atlassian errors come back as tool errors', async () => {
  const { call } = await connect(ENV, {});
  const r = await call('atlassian_whoami', {});
  assert.equal(r.isError, true);
  assert.match(r.text, /Jira error 404/);
});

test('jira_get_sprint pages through issues and sums story points by status', async () => {
  const issue = (k, s, sp) => ({ key: k, fields: { summary: k, status: { name: s }, customfield_1: sp } });
  const { call } = await connect({ ...ENV, JIRA_STORY_POINTS_FIELD: 'customfield_1' }, {
    'GET /rest/agile/1.0/sprint/42': { name: 'Sprint 42', state: 'active', startDate: '2026-01-01T00:00:00Z', endDate: '2026-01-14T00:00:00Z', goal: 'Ship it' },
    'GET /rest/agile/1.0/sprint/42/issue': (u) => (u.searchParams.get('startAt') === '0'
      ? { total: 3, issues: [issue('A-1', 'Done', 3), issue('A-2', 'Done', 2)] }
      : { total: 3, issues: [issue('A-3', 'To Do', 1)] }),
  });
  const r = await call('jira_get_sprint', { sprint_id: 42 });
  assert.match(r.text, /3 issue\(s\), 6 story points/);
  assert.match(r.text, /- Done: 2 issue\(s\), 5 SP/);
  assert.match(r.text, /Goal: Ship it/);
});

test('confluence_search builds escaped CQL; get_page converts ADF', async () => {
  const { call, calls } = await connect(ENV, {
    'GET /wiki/rest/api/search': { totalSize: 1, results: [{ title: '@@@hl@@@Retro@@@endhl@@@', content: { id: '5', type: 'page' }, excerpt: 'notes', url: '/spaces/T/pages/5', lastModified: '2026-02-01T00:00:00Z' }] },
    'GET /wiki/api/v2/pages/5': { id: '5', title: 'Retro', spaceId: '9', version: { number: 4 }, _links: { webui: '/spaces/T/pages/5/Retro' },
      body: { atlas_doc_format: { value: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Went well' }] }] }) } } },
  });
  const s = await call('confluence_search', { query: 'say "hi"', space_key: 'T' });
  assert.equal(calls[0].query.cql, 'type = page AND text ~ "say \\"hi\\"" AND space = "T" ORDER BY lastmodified DESC');
  assert.match(s.text, /\*\*Retro\*\*/);
  assert.match(s.text, /https:\/\/example\.atlassian\.net\/wiki\/spaces\/T\/pages\/5/);
  const p = await call('confluence_get_page', { page_id: '5' });
  assert.match(p.text, /Version: 4/);
  assert.match(p.text, /Went well/);
});

test('confluence_update_page refuses when the page changed meanwhile, appends otherwise', async () => {
  let put;
  const { call } = await connect({ ...ENV, ALLOW_WRITE_TOOLS: 'true' }, {
    'GET /wiki/api/v2/pages/5': { id: '5', title: 'T', version: { number: 7 }, body: { storage: { value: '<p>old</p>' } } },
    'PUT /wiki/api/v2/pages/5': (u, init) => { put = JSON.parse(init.body); return { title: 'T', version: { number: 8 }, _links: { webui: '/x' } }; },
  });
  const stale = await call('confluence_update_page', { page_id: '5', expected_version: 6, mode: 'append', body: 'new' });
  assert.equal(stale.isError, true);
  assert.match(stale.text, /now at version 7/);
  assert.equal(put, undefined);
  const ok = await call('confluence_update_page', { page_id: '5', expected_version: 7, mode: 'append', body: 'new <i>' });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(put.body.value, '<p>old</p><p>new &lt;i&gt;</p>');
  assert.equal(put.version.number, 8);
});

test('jira_transition_issue resolves names and lists options when unknown', async () => {
  let posted;
  const { call } = await connect({ ...ENV, ALLOW_WRITE_TOOLS: 'true' }, {
    'GET /rest/api/3/issue/ABC-1/transitions': { transitions: [{ id: '31', name: 'Start', to: { name: 'In Progress' } }] },
    'POST /rest/api/3/issue/ABC-1/transitions': (u, init) => { posted = JSON.parse(init.body); return null; },
  });
  const bad = await call('jira_transition_issue', { key: 'ABC-1', transition: 'Done' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /Options: Start \(id 31\)/);
  const good = await call('jira_transition_issue', { key: 'ABC-1', transition: 'in progress' });
  assert.equal(good.isError, false, good.text);
  assert.deepEqual(posted, { transition: { id: '31' } });
});
