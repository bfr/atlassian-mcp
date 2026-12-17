import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, AtlassianError, describeError } from '../src/http.mjs';

const TOKEN = 'super-secret-token';

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    const { status = 200, body = '', headers = {} } = r;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  };
  fn.calls = calls;
  return fn;
}

const client = (fetchImpl, extra = {}) => createClient({
  baseUrl: 'https://example.atlassian.net/wiki', email: 'a@example.com', token: TOKEN, service: 'Confluence',
  fetchImpl, sleep: async () => {}, ...extra,
});

test('sends basic auth, refuses redirects, builds query string', async () => {
  const f = fakeFetch([{ body: { ok: 1 } }]);
  const res = await client(f).get('/api/v2/spaces', { keys: ['A', 'B'], limit: 5, skip: undefined });
  assert.deepEqual(res, { ok: 1 });
  const { url, init } = f.calls[0];
  assert.equal(url, 'https://example.atlassian.net/wiki/api/v2/spaces?keys=A%2CB&limit=5');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, 'Basic ' + Buffer.from(`a@example.com:${TOKEN}`).toString('base64'));
  assert.ok(init.signal);
});

test('paths cannot escape the configured site', () => {
  const c = client(fakeFetch([]));
  assert.throws(() => c.buildUrl('//evil.com/x'));
  assert.throws(() => c.buildUrl('https://evil.com/x'));
  assert.throws(() => c.buildUrl('/../rest/api/3/myself'));
});

test('retries 429 using Retry-After, then succeeds', async () => {
  const waits = [];
  const f = fakeFetch([{ status: 429, headers: { 'retry-after': '2' } }, { body: { ok: true } }]);
  const c = client(f, { sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(await c.get('/x'), { ok: true });
  assert.deepEqual(waits, [2000]);
});

test('retries 5xx for GET but not for POST', async () => {
  const f1 = fakeFetch([{ status: 503 }, { body: [1] }]);
  assert.deepEqual(await client(f1).get('/x'), [1]);

  const f2 = fakeFetch([{ status: 503, body: '<html>oops</html>' }, { body: [1] }]);
  await assert.rejects(client(f2).post('/x', {}), (e) => e instanceof AtlassianError && e.status === 503);
  assert.equal(f2.calls.length, 1);
});

test('gives up after maxRetries', async () => {
  const f = fakeFetch([{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }]);
  await assert.rejects(client(f).get('/x'), /error 500/);
  assert.equal(f.calls.length, 4);
});

test('network errors and timeouts become readable errors without the token', async () => {
  const netErr = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  const f = fakeFetch([netErr, netErr, netErr, netErr]);
  await assert.rejects(client(f).get('/x'), (e) => e instanceof AtlassianError && /ENOTFOUND/.test(e.message) && !e.message.includes(TOKEN));

  const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
  const f2 = fakeFetch([timeout]);
  await assert.rejects(client(f2, { maxRetries: 0 }).get('/x'), /did not answer within 30 s/);
});

test('error messages are short, helpful, and do not echo HTML', () => {
  const m = describeError(401, '<html>login page</html>', 'Jira');
  assert.match(m, /Jira error 401: .*ATLASSIAN_TOKEN/);
  assert.ok(!m.includes('html'));
  const m2 = describeError(400, JSON.stringify({ errorMessages: ['Bad JQL'], errors: { jql: 'unknown field' } }), 'Jira');
  assert.match(m2, /Bad JQL; jql: unknown field/);
});

test('non-JSON success body is reported clearly', async () => {
  const f = fakeFetch([{ body: '<html>not api</html>' }]);
  await assert.rejects(client(f).get('/x'), /not JSON/);
});
