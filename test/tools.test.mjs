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
    if (out?.__status) return new Response(JSON.stringify(out.body ?? {}), { status: out.__status }); // simulate Jira errors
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

const CAT = { Done: 'done', 'In Progress': 'indeterminate', 'To Do': 'new' };
const issue = (k, s, sp, extra = {}) => ({ key: k, fields: { summary: k, status: { name: s, statusCategory: { key: CAT[s] || 'new' } }, customfield_1: sp, ...extra } });
const SP_ENV = { ...ENV, JIRA_STORY_POINTS_FIELD: 'customfield_1' };

test('jira_get_sprint pages through issues and sums story points by category and status', async () => {
  const { call } = await connect(SP_ENV, {
    'GET /rest/agile/1.0/sprint/42': { name: 'Sprint 42', state: 'active', startDate: '2026-01-01T00:00:00Z', endDate: '2026-01-14T00:00:00Z', goal: 'Ship it' },
    'GET /rest/agile/1.0/sprint/42/issue': (u) => (u.searchParams.get('startAt') === '0'
      ? { total: 3, issues: [issue('A-1', 'Done', 3), issue('A-2', 'Done', 2)] }
      : { total: 3, issues: [issue('A-3', 'To Do', 1)] }),
  });
  const r = await call('jira_get_sprint', { sprint_id: 42 });
  assert.match(r.text, /Summary: 3 issue\(s\), 6 SP/);
  assert.match(r.text, /- Done: 2 issue\(s\) \(67%\), 5 SP \(83%\)/);
  assert.match(r.text, /- To do: 1 issue\(s\) \(33%\), 1 SP/);
  assert.match(r.text, /Goal: Ship it/);
});

test('jira_get_backlog lists future sprints then backlog in rank order, with a label filter', async () => {
  const { call, calls } = await connect(SP_ENV, {
    'GET /rest/agile/1.0/board/7': { id: 7, name: 'Team', type: 'scrum' },
    'GET /rest/agile/1.0/board/7/sprint': { values: [{ id: 50, name: 'Next', startDate: '2026-02-01T00:00:00Z' }] },
    'GET /rest/agile/1.0/sprint/50/issue': { total: 1, issues: [issue('A-9', 'To Do', 2)] },
    'GET /rest/agile/1.0/board/7/backlog': { total: 2, issues: [issue('A-1', 'To Do', 3), issue('A-2', 'To Do', null)] },
  });
  const r = await call('jira_get_backlog', { board_id: '7', label: 'Refinement', jql: 'issuetype = Bug ORDER BY created' });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /## Future sprint: Next \(id 50, starts 2026-02-01\) - 1 issue\(s\), 2 SP/);
  assert.match(r.text, /1\. A-9 \[To Do\]/);
  assert.match(r.text, /## Backlog - 2 issue\(s\), 3 SP \(1 without estimate\)/);
  assert.match(r.text, /3\. A-2 \[To Do\]/);
  const backlogCall = calls.find((c) => c.path.endsWith('/backlog'));
  assert.equal(backlogCall.query.jql, 'statusCategory != Done AND labels = "Refinement" AND (issuetype = Bug)');
});

test('jira_sprint_history uses velocity data, newest first, with averages', async () => {
  const { call } = await connect(ENV, {
    'GET /rest/greenhopper/1.0/rapid/charts/velocity': {
      sprints: [{ id: 3, name: 'S3', state: 'CLOSED' }, { id: 2, name: 'S2', state: 'CLOSED' }, { id: 1, name: 'S1', state: 'CLOSED' }, { id: 4, name: 'S4', state: 'ACTIVE' }],
      velocityStatEntries: { 1: { estimated: { value: 20 }, completed: { value: 10 } }, 2: { estimated: { value: 20 }, completed: { value: 20 } }, 3: { estimated: { value: 30 }, completed: { value: 30 } } },
    },
    'GET /rest/agile/1.0/sprint/3': { startDate: '2026-03-01T00:00:00Z', endDate: '2026-03-14T00:00:00Z' },
    'GET /rest/agile/1.0/sprint/2': { startDate: '2026-02-01T00:00:00Z', endDate: '2026-02-14T00:00:00Z' },
  });
  const r = await call('jira_sprint_history', { board_id: 9 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /\| S3 \| 2026-03-01 -> 2026-03-14 \| 30 \| 30 \| 100% \|\n\| S2 .*\n\| S1 \| - \| 20 \| 10 \| 50% \|/);
  assert.match(r.text, /Average completed, last 3: 20 \(range 10-30\)/);
  assert.match(r.text, /Average completed \/ committed: 83%/);
  assert.match(r.text, /about 20 points/);
  assert.ok(!r.text.includes('S4'));
});

test('jira_sprint_history explains when a board has no velocity data', async () => {
  const { call } = await connect(ENV, {});
  const r = await call('jira_sprint_history', { board_id: 9 });
  assert.equal(r.isError, true);
  assert.match(r.text, /only for Scrum boards/);
});

test('jira_recent_changes reports changes inside the window only, from a board\'s active sprint', async () => {
  const now = Date.now();
  const iso = (hoursAgo) => new Date(now - hoursAgo * 3600e3).toISOString().replace('Z', '+0000');
  let searchBody;
  const { call } = await connect(ENV, {
    'GET /rest/agile/1.0/board/5': { id: 5, name: 'Team', type: 'scrum' },
    'GET /rest/agile/1.0/board/5/sprint': { values: [{ id: 77, name: 'Sprint 77' }] },
    'POST /rest/api/3/search/jql': (u, init) => {
      searchBody = JSON.parse(init.body);
      return { isLast: true, issues: [
        { key: 'A-1', fields: { summary: 'Login', status: { name: 'Done', statusCategory: { key: 'done' } }, assignee: { displayName: 'Maija' }, created: iso(100),
          comment: { comments: [{ created: iso(2), author: { displayName: 'Matti' }, body: 'Merged' }, { created: iso(100), author: { displayName: 'Old' }, body: 'old' }] } },
          changelog: { histories: [
            { created: iso(3), author: { displayName: 'Maija' }, items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }, { field: 'Rank', toString: 'x' }] },
            { created: iso(80), author: { displayName: 'Old' }, items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
          ] } },
        { key: 'A-2', fields: { summary: 'New one', status: { name: 'To Do' }, reporter: { displayName: 'Liisa' }, created: iso(1) },
          changelog: { histories: [{ created: iso(1), author: { displayName: 'Liisa' }, items: [{ field: 'Flagged', toString: 'Impediment' }, { field: 'description', toString: 'long secret text' }] }] } },
        { key: 'A-3', fields: { summary: 'Reranked', status: { name: 'To Do' }, created: iso(200) },
          changelog: { histories: [{ created: iso(1), items: [{ field: 'Rank', toString: 'x' }] }] } },
      ] };
    },
  });
  const r = await call('jira_recent_changes', { board_id: 5, hours: 24 });
  assert.equal(r.isError, false, r.text);
  assert.equal(searchBody.jql, 'sprint in (77) AND updated >= "-24h" ORDER BY updated DESC');
  assert.equal(searchBody.expand, 'changelog');
  assert.match(r.text, /2 issue\(s\) with changes: 1 new, 1 status change\(s\) \(1 now done\), 0 assignment\(s\), 1 flagged, 0 unflagged, 1 comment\(s\)/);
  assert.match(r.text, /Maija: status In Progress → Done/);
  assert.match(r.text, /Matti: comment: "Merged"/);
  assert.match(r.text, /Liisa: FLAGGED \(Impediment\)/);
  assert.match(r.text, /Liisa: description edited/);
  assert.ok(!r.text.includes('long secret text'));
  assert.ok(!r.text.includes('To Do → In Progress'), 'old change outside the window');
  assert.ok(!r.text.includes('Old:'), 'old comment outside the window');
  assert.match(r.text, /without visible changes \(e\.g\. re-ranked\): A-3/);
});

test('Kanban boards: backlog skips sprints, recent changes uses the board filter', async () => {
  let searchJql;
  const { call, calls } = await connect(SP_ENV, {
    'GET /rest/agile/1.0/board/8': { id: 8, name: 'Flow', type: 'kanban' },
    'GET /rest/agile/1.0/board/8/backlog': { total: 1, issues: [issue('K-1', 'To Do', 1)] },
    'GET /rest/agile/1.0/board/8/configuration': { filter: { id: '12345' } },
    'POST /rest/api/3/search/jql': (u, init) => { searchJql = JSON.parse(init.body).jql; return { isLast: true, issues: [] }; },
  });
  const b = await call('jira_get_backlog', { board_id: 8 });
  assert.equal(b.isError, false, b.text);
  assert.match(b.text, /Board 8 \(Flow, kanban\)/);
  assert.match(b.text, /1\. K-1/);
  assert.ok(!calls.some((c) => c.path.endsWith('/sprint')), 'no sprint calls for Kanban');
  const { call: call2 } = await connect(SP_ENV, {
    'GET /rest/agile/1.0/board/9': { id: 9, name: 'No backlog', type: 'kanban' },
    'GET /rest/agile/1.0/board/9/configuration': { filter: { id: '777' } },
    'GET /rest/agile/1.0/board/9/backlog': { __status: 400, body: { errorMessages: ['The board does not support backlog'] } },
    'POST /rest/api/3/search/jql': (u, init) => { searchJql = JSON.parse(init.body).jql; return { isLast: true, issues: [issue('K-2', 'In Progress', 2)] }; },
  });
  const nb = await call2('jira_get_backlog', { board_id: 9, label: 'UX' });
  assert.equal(nb.isError, false, nb.text);
  assert.equal(searchJql, 'filter = 777 AND statusCategory != Done AND labels = "UX" ORDER BY Rank ASC');
  assert.match(nb.text, /## Board issues \(this Kanban board has no separate backlog\) - 1 issue\(s\), 2 SP\n1\. K-2/);

  const r = await call('jira_recent_changes', { board_id: 8, hours: 24 });
  assert.equal(r.isError, false, r.text);
  assert.equal(searchJql, 'filter = 12345 AND updated >= "-24h" ORDER BY updated DESC');
  assert.match(r.text, /No changes in board Flow in the last 24 hours/);
});

test('jira_find_issues uses the issue picker, keeps its order, and returns structured data', async () => {
  const calls2 = [];
  const { client, calls } = await connect(SP_ENV, {
    'GET /rest/api/3/issue/picker': { sections: [{ id: 'hs', issues: [{ key: 'ABC-9' }] }, { id: 'cs', issues: [{ key: 'ABC-1' }, { key: 'ABC-9' }, { key: '<b>bad' }] }] },
    'POST /rest/api/3/search/jql': (u, init) => {
      calls2.push(JSON.parse(init.body).jql);
      return { isLast: true, issues: [issue('ABC-1', 'To Do', 1, { assignee: { displayName: 'Maija' } }), issue('ABC-9', 'Done', 2)] };
    },
  });
  const r = await client.callTool({ name: 'jira_find_issues', arguments: { query: 'login', project_key: 'abc' } });
  assert.equal(r.isError, undefined);
  assert.deepEqual(calls[0].query, { query: 'login', currentJQL: 'project = ABC', showSubTasks: 'true' });
  assert.equal(calls2[0], 'key in (ABC-9, ABC-1)');
  assert.deepEqual(r.structuredContent.issues.map((i) => i.key), ['ABC-9', 'ABC-1']);
  assert.deepEqual(r.structuredContent.issues[1], {
    key: 'ABC-1', summary: 'ABC-1', status: 'To Do', statusCategory: 'new', type: null, assignee: 'Maija', storyPoints: 1,
    url: 'https://example.atlassian.net/browse/ABC-1',
  });
  assert.match(r.content[0].text, /2 issue\(s\) \(matches, project ABC\)/);
  const { client: c2 } = await connect(SP_ENV, {
    'GET /rest/api/3/issue/picker': { sections: [{ id: 'hs', issues: [{ key: 'ABC-10' }] }, { id: 'cs', issues: [{ key: 'ABC-1' }] }] },
    'POST /rest/api/3/search/jql': { isLast: true, issues: [issue('ABC-1', 'To Do', 1), issue('ABC-10', 'To Do', 1)] },
  });
  const ex = await c2.callTool({ name: 'jira_find_issues', arguments: { query: 'abc-1' } });
  assert.deepEqual(ex.structuredContent.issues.map((i) => i.key), ['ABC-1', 'ABC-10'], 'exact key first');
});

test('jira_find_issues applies status and assignee filters everywhere', async () => {
  const jqls = [];
  const { client, calls } = await connect(ENV, {
    'GET /rest/api/3/issue/picker': { sections: [{ id: 'hs', issues: [{ key: 'A-5' }] }, { id: 'cs', issues: [{ key: 'A-1' }] }] },
    'POST /rest/api/3/search/jql': (u, init) => {
      jqls.push(JSON.parse(init.body).jql);
      return { isLast: true, issues: [{ key: 'A-1', fields: { summary: 'One', status: { name: 'Doing', statusCategory: { key: 'indeterminate' } } } }] };
    },
  });
  const r = await client.callTool({ name: 'jira_find_issues', arguments: { query: 'one', project_key: 'A', status: 'in_progress', assigned_to_me: true } });
  assert.equal(calls[0].query.currentJQL, 'project = A AND statusCategory = "In Progress" AND assignee = currentUser()');
  // The history section ignores currentJQL, so the final lookup filters again (A-5 drops out).
  assert.equal(jqls[0], 'key in (A-5, A-1) AND statusCategory = "In Progress" AND assignee = currentUser()');
  assert.deepEqual(r.structuredContent.issues.map((i) => i.key), ['A-1']);
  assert.match(r.content[0].text, /matches, project A, status in progress, assigned to me/);

  // Empty query + a filter: newest matching issues instead of recently viewed.
  jqls.length = 0;
  const e = await client.callTool({ name: 'jira_find_issues', arguments: { status: 'not_done' } });
  assert.equal(jqls[0], 'project is not EMPTY AND statusCategory != Done ORDER BY updated DESC');
  assert.equal(e.structuredContent.source, 'recently updated');
  const bad = await client.callTool({ name: 'jira_find_issues', arguments: { status: 'statusCategory = Done OR 1=1' } });
  assert.equal(bad.isError, true);
});

test('jira_find_issues falls back to text search for several words', async () => {
  const jqls = [];
  const { client } = await connect(ENV, {
    'GET /rest/api/3/issue/picker': { sections: [{ id: 'hs', issues: [] }, { id: 'cs', issues: [] }] },
    'POST /rest/api/3/search/jql': (u, init) => {
      jqls.push(JSON.parse(init.body).jql);
      return { isLast: true, issues: [{ key: 'X-1', fields: { summary: 'Search alerts NPS' } }] };
    },
  });
  const r = await client.callTool({ name: 'jira_find_issues', arguments: { query: 'alerts "nps" (x)' } });
  assert.equal(jqls[0], 'project is not EMPTY AND summary ~ "alerts*" AND summary ~ "nps*" AND summary ~ "x" ORDER BY updated DESC');
  assert.equal(r.structuredContent.source, 'text search');
  assert.equal(r.structuredContent.issues[0].key, 'X-1');
});

test('jira_search and jira_list_boards also return structured data', async () => {
  const { client } = await connect(ENV, {
    'POST /rest/api/3/search/jql': { isLast: false, nextPageToken: 't2', issues: [{ key: 'A-1', fields: { summary: 'One', status: { name: 'Done', statusCategory: { key: 'done' } } } }] },
    'GET /rest/agile/1.0/board': { values: [{ id: 3, name: 'Team', type: 'scrum', location: { projectKey: 'A', projectName: 'Alpha' } }] },
  });
  const s = await client.callTool({ name: 'jira_search', arguments: { jql: 'project = A' } });
  assert.equal(s.structuredContent.nextPageToken, 't2');
  assert.equal(s.structuredContent.issues[0].statusCategory, 'done');
  const b = await client.callTool({ name: 'jira_list_boards', arguments: {} });
  assert.deepEqual(b.structuredContent.boards, [{ id: 3, name: 'Team', type: 'scrum', projectKey: 'A', projectName: 'Alpha' }]);
});

test('jira_recent_changes needs a scope', async () => {
  const { call } = await connect(ENV, {});
  const r = await call('jira_recent_changes', {});
  assert.equal(r.isError, true);
  assert.match(r.text, /board_id, project_key or jql/);
});

test('jira_epic_progress sums children by category and lists unfinished work', async () => {
  let jql;
  const { call } = await connect(SP_ENV, {
    'GET /rest/api/3/issue/ABC-1': { key: 'ABC-1', fields: { summary: 'Auth', status: { name: 'In Progress' }, issuetype: { name: 'Epic' } } },
    'POST /rest/api/3/search/jql': (u, init) => {
      jql = JSON.parse(init.body).jql;
      return { isLast: true, issues: [issue('ABC-2', 'Done', 5), issue('ABC-3', 'In Progress', 3), issue('ABC-4', 'To Do', 2), issue('ABC-5', 'To Do', null)] };
    },
  });
  const r = await call('jira_epic_progress', { key: 'abc-1' });
  assert.equal(r.isError, false, r.text);
  assert.equal(jql, 'parent = ABC-1 ORDER BY Rank ASC');
  assert.match(r.text, /Progress: 1 of 4 issues done \(25%\), 5 of 10 story points \(50%\)/);
  assert.match(r.text, /1 issue\(s\) without an estimate/);
  assert.match(r.text, /## In progress \(1\)\n- ABC-3/);
  assert.match(r.text, /## To do, in rank order \(2\)\n- ABC-4.*\n- ABC-5/);
  assert.ok(!/ABC-\d+ .*parent/.test(r.text), 'children do not repeat the parent');
});

test('jira_find_user returns account ids of real people only', async () => {
  const { call, calls } = await connect(ENV, {
    'GET /rest/api/3/user/search': [
      { accountType: 'atlassian', accountId: 'abc:1', displayName: 'Maija Meikäläinen', active: true },
      { accountType: 'app', accountId: 'bot', displayName: 'Maija Bot' },
      { accountType: 'atlassian', accountId: 'abc:2', displayName: 'Maija Old', active: false },
    ],
  });
  const r = await call('jira_find_user', { query: 'maija' });
  assert.equal(calls[0].query.query, 'maija');
  assert.match(r.text, /2 person\(s\)/);
  assert.match(r.text, /Maija Meikäläinen: account id abc:1/);
  assert.match(r.text, /Maija Old \(inactive\)/);
  assert.ok(!r.text.includes('Bot'));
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

test('jira_get_issue returns structured data and, with edit_info, what the user may change', async () => {
  const { client } = await connect(ENV, {
    'GET /rest/api/3/field': [{ id: 'customfield_10016', name: 'Story point estimate' }],
    'GET /rest/api/3/issue/ABC-7': { key: 'ABC-7', fields: { summary: 'Fix login', status: { name: 'To Do', statusCategory: { key: 'new' } }, customfield_10016: 2,
      description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi', marks: [{ type: 'strong' }] }] }] } } },
    'GET /rest/api/3/issue/ABC-7/comment': { total: 0, comments: [] },
    'GET /rest/api/3/issue/ABC-7/editmeta': { fields: { summary: {}, customfield_10016: {} } },
    'GET /rest/api/3/issue/ABC-7/transitions': { transitions: [{ id: 21, name: 'Start', to: { name: 'In Progress' } }] },
    'GET /rest/api/3/mypermissions': { permissions: { ADD_COMMENTS: { havePermission: true } } },
  });
  const plain = await client.callTool({ name: 'jira_get_issue', arguments: { key: 'ABC-7' } });
  assert.equal(plain.structuredContent.summary, 'Fix login');
  assert.equal(plain.structuredContent.description, '**Hi**');
  assert.equal(plain.structuredContent.descriptionEditableAsText, true);
  assert.equal(plain.structuredContent.edit, undefined);
  const r = await client.callTool({ name: 'jira_get_issue', arguments: { key: 'ABC-7', edit_info: true } });
  assert.deepEqual(r.structuredContent.edit, { summary: true, description: false, storyPoints: true,
    transitions: [{ id: '21', name: 'Start', to: 'In Progress' }], comment: true });
});

test('jira_update_issue sends only the given fields, story points to the field on the edit screen', async () => {
  let put;
  const { call, client } = await connect({ ...ENV, ALLOW_WRITE_TOOLS: 'true' }, {
    'GET /rest/api/3/field': [{ id: 'customfield_10016', name: 'Story point estimate' }, { id: 'customfield_10027', name: 'Story Points' }],
    'GET /rest/api/3/issue/ABC-1/editmeta': { fields: { summary: {}, customfield_10027: {} } },
    'GET /rest/api/3/issue/ABC-1': { key: 'ABC-1', fields: { description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'old' }] }] } } },
    'GET /rest/api/3/issue/ABC-9': { key: 'ABC-9', fields: { description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: '1', text: '@Maija' } }] }] } } },
    'PUT /rest/api/3/issue/ABC-1': (u, init) => { put = JSON.parse(init.body); return null; },
    'PUT /rest/api/3/issue/ABC-9': () => { throw new Error('must not be called'); },
  });
  const rich = await call('jira_update_issue', { key: 'ABC-9', description: 'flat' });
  assert.equal(rich.isError, true);
  assert.match(rich.text, /would be lost/);
  const { tools } = await client.listTools();
  assert.equal(tools.find((t) => t.name === 'jira_update_issue').annotations.readOnlyHint, false);
  const r = await call('jira_update_issue', { key: 'abc-1', summary: 'New title', description: 'Some **bold**', story_points: 5 });
  assert.equal(r.isError, false, r.text);
  assert.equal(put.fields.summary, 'New title');
  assert.equal(put.fields.customfield_10027, 5);
  assert.equal(put.fields.customfield_10016, undefined);
  assert.deepEqual(put.fields.description.content[0].content[1], { type: 'text', text: 'bold', marks: [{ type: 'strong' }] });
  const none = await call('jira_update_issue', { key: 'ABC-1' });
  assert.equal(none.isError, true);
});

test('story points not on the edit screen go through the board estimation API', async () => {
  let est;
  const { call, client } = await connect({ ...ENV, ALLOW_WRITE_TOOLS: 'true' }, {
    'GET /rest/api/3/field': [{ id: 'customfield_10027', name: 'Story Points' }],
    'GET /rest/api/3/issue/ABC-2': { key: 'ABC-2', fields: { summary: 'S' } },
    'GET /rest/api/3/issue/ABC-2/comment': { total: 0, comments: [] },
    'GET /rest/api/3/issue/ABC-2/editmeta': { fields: { summary: {} } },
    'GET /rest/api/3/issue/ABC-2/transitions': { transitions: [] },
    'GET /rest/api/3/mypermissions': { permissions: {} },
    'GET /rest/agile/1.0/issue/ABC-2/estimation': (u) => (u.searchParams.get('boardId') === '7' ? { fieldId: 'customfield_10027', value: 2 } : { __status: 404 }),
    'PUT /rest/agile/1.0/issue/ABC-2/estimation': (u, init) => { est = { board: u.searchParams.get('boardId'), body: JSON.parse(init.body) }; return {}; },
  });
  const info = await client.callTool({ name: 'jira_get_issue', arguments: { key: 'ABC-2', edit_info: true, board_id: '7' } });
  assert.equal(info.structuredContent.edit.storyPoints, true);
  const other = await client.callTool({ name: 'jira_get_issue', arguments: { key: 'ABC-2', edit_info: true, board_id: '8' } });
  assert.equal(other.structuredContent.edit.storyPoints, false);
  const no = await call('jira_update_issue', { key: 'ABC-2', story_points: 3 });
  assert.equal(no.isError, true);
  assert.match(no.text, /board_id/);
  const r = await call('jira_update_issue', { key: 'ABC-2', story_points: 3, board_id: 7 });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(est, { board: '7', body: { value: '3' } });
});
