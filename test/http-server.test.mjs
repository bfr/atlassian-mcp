// Online mode (--http): every request carries the caller's own credentials; the server stores none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer, parseArgs } from '../server.mjs';
import { startHttpServer, parseCredentials, checkHttpSettings, AUTH_HINT } from '../src/http-server.mjs';

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const SITE = { ATLASSIAN_SITE_URL: 'https://example.atlassian.net' };
const key = (email, token) => `Bearer ${email}:${token}`;

/** Start the online mode on a free port with a stubbed Atlassian; returns its URL and every call the stub saw. */
async function online(env = SITE) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.Authorization });
    if (new URL(url).pathname === '/rest/api/3/myself') {
      const who = Buffer.from(init.headers.Authorization.slice(6), 'base64').toString().split(':')[0];
      return who === 'bad@example.com'
        ? new Response('{}', { status: 401 })
        : new Response(JSON.stringify({ displayName: `User ${who}`, emailAddress: who, accountId: '1', active: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ errorMessages: ['no route'] }), { status: 404 });
  };
  const { web, address } = await startHttpServer({
    env, port: 0, log: () => {},
    makeServer: (e) => createServer(e, { fetchImpl, sleep: async () => {}, authHint: AUTH_HINT, log: () => {} }),
  });
  return { web, url: address, calls };
}

async function clientFor(url, authorization) {
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: authorization } } });
  const client = new Client({ name: 't', version: '1' });
  await client.connect(transport);
  return client;
}

const whoami = async (client) => (await client.callTool({ name: 'atlassian_whoami', arguments: {} }));

test('parseCredentials: Bearer email:token and Basic; rejects anything else', () => {
  assert.deepEqual(parseCredentials('Bearer a@example.com:tok:en='), { email: 'a@example.com', token: 'tok:en=' });
  assert.deepEqual(parseCredentials(`Basic ${Buffer.from('a@example.com:t').toString('base64')}`), { email: 'a@example.com', token: 't' });
  for (const bad of [undefined, '', 'Bearer', 'Bearer tokenonly', 'Bearer a@example.com:', 'Bearer :t', 'Bearer notanemail:t', 'Token a@example.com:t']) {
    assert.equal(parseCredentials(bad), null, String(bad));
  }
});

test('refuses to start with a stored token, a bad site, or on a network address without HTTPS', () => {
  const opts = { host: '127.0.0.1', port: 3333 };
  assert.deepEqual(checkHttpSettings(SITE, opts).problems, []);
  assert.match(checkHttpSettings({ ...SITE, ATLASSIAN_TOKEN: 'x' }, opts).problems.join(), /ATLASSIAN_TOKEN must not be set/);
  assert.match(checkHttpSettings({ ...SITE, ATLASSIAN_API_TOKEN: 'x', ATLASSIAN_EMAIL: 'a@example.com' }, opts).problems.join(), /ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN/);
  assert.match(checkHttpSettings({}, opts).problems.join(), /ATLASSIAN_SITE_URL/);
  assert.match(checkHttpSettings({ ATLASSIAN_SITE_URL: 'https://evil.example.com' }, opts).problems.join(), /not an \*\.atlassian\.net/);
  assert.match(checkHttpSettings(SITE, { host: '0.0.0.0', port: 3333 }).problems.join(), /needs HTTPS/);
  assert.deepEqual(checkHttpSettings(SITE, { host: '0.0.0.0', port: 3333, tlsCert: 'c', tlsKey: 'k' }).problems, []);
  assert.match(checkHttpSettings(SITE, { ...opts, tlsCert: 'c' }).problems.join(), /go together/);
  assert.deepEqual(parseArgs(['--http', '--port', '4000']), { http: true, host: '127.0.0.1', port: 4000 });
  assert.throws(() => parseArgs(['--http', '--site', 'x']), /Unknown option/);
});

test('without a valid key: 401 and nothing is sent to Atlassian; only POST /mcp', async () => {
  const { web, url, calls } = await online();
  try {
    const post = (headers, path = '/mcp') => fetch(new URL(path, url), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    for (const h of [{}, { Authorization: 'Bearer nope' }, { Authorization: 'Bearer secret-without-email' }]) {
      const r = await post(h);
      assert.equal(r.status, 401);
      assert.doesNotMatch(await r.text(), /nope|secret/, 'the header is never echoed');
    }
    assert.equal((await post({ Authorization: key('a@example.com', 't') }, '/other')).status, 404);
    assert.equal((await fetch(url)).status, 405);
    assert.equal(calls.length, 0);
  } finally { web.close(); }
});

test('each request runs as its own caller, only against the configured site', async () => {
  const { web, url, calls } = await online({ ...SITE, ALLOW_WRITE_TOOLS: 'false' });
  try {
    const alice = await clientFor(url, key('alice@example.com', 'token-a'));
    const bob = await clientFor(url, key('bob@example.com', 'token-b'));
    const { tools } = await alice.listTools();
    assert.ok(tools.length >= 10 && tools.every((t) => t.annotations?.readOnlyHint === true), 'read-only by default');
    assert.match((await whoami(alice)).content[0].text, /User alice@example\.com/);
    assert.match((await whoami(bob)).content[0].text, /User bob@example\.com/);
    assert.match((await whoami(alice)).content[0].text, /User alice@example\.com/);
    const basic = (e, t) => `Basic ${Buffer.from(`${e}:${t}`).toString('base64')}`;
    assert.deepEqual(calls.map((c) => c.auth), [basic('alice@example.com', 'token-a'), basic('bob@example.com', 'token-b'), basic('alice@example.com', 'token-a')]);
    assert.ok(calls.every((c) => c.url.startsWith('https://example.atlassian.net/')));
    await alice.close(); await bob.close();
  } finally { web.close(); }
});

test('a wrong token gives a plain message about the connector key', async () => {
  const { web, url } = await online();
  try {
    const client = await clientFor(url, key('bad@example.com', 'wrong'));
    const r = await whoami(client);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /check the key in your AI tool's connector settings/);
    await client.close();
  } finally { web.close(); }
});

test('started with --http and a token in the environment, it refuses to start', async () => {
  const child = spawn(process.execPath, [SERVER, '--http', '--port', '0'], {
    cwd: '/', env: { PATH: process.env.PATH, ATLASSIAN_MCP_SKIP_DOTENV: '1', ...SITE, ATLASSIAN_TOKEN: 'shared' },
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 1);
  assert.match(stderr, /ATLASSIAN_TOKEN must not be set in online mode/);
  assert.doesNotMatch(stderr, /shared/);
});
