// Optional online mode (`--http`): the same tools over MCP "Streamable HTTP", for AI tools that connect to a URL
// (Claude custom connectors, GitHub Copilot in VS Code, Microsoft Copilot Studio).
//
// Security model: the server stores NO Atlassian credentials. Every request must carry the caller's own
//   Authorization: Bearer <atlassian email>:<atlassian API token>
// and runs as that person, so Jira's permissions and history apply per person and a stranger without a token can
// do nothing. The site comes only from the server's own settings (never from a request). A fresh MCP server is
// built for every request, so one person's credentials can never be used for another's request.
// Never log headers, emails or bodies.
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { loadConfig } from './config.mjs';

export const PATH = '/mcp';
const MAX_BODY_BYTES = 1024 * 1024;
const CREDENTIAL_VARS = ['ATLASSIAN_EMAIL', 'ATLASSIAN_TOKEN', 'ATLASSIAN_API_TOKEN'];
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
export const AUTH_HINT = 'Atlassian rejected the credentials - check the key in your AI tool\'s connector settings: '
  + '"your Atlassian email:your API token" (tokens expire)';

/** Read "Bearer email:token" (or "Basic base64(email:token)") from an Authorization header; null if missing or malformed. */
export function parseCredentials(header) {
  const m = /^(Bearer|Basic)\s+(\S+)$/i.exec(String(header || '').trim());
  if (!m) return null;
  let value = m[2];
  if (m[1].toLowerCase() === 'basic') {
    try { value = Buffer.from(value, 'base64').toString('utf8'); } catch { return null; }
  }
  const i = value.indexOf(':');
  const email = value.slice(0, i).trim(), token = value.slice(i + 1).trim();
  if (i < 1 || !token || !/^[^\s@:]+@[^\s@:]+$/.test(email) || token.length > 1000) return null;
  return { email, token };
}

/**
 * Check the settings for online mode. Returns { problems: [...] } (refuse to start if any) and the base env without
 * credentials. `opts`: { host, port, tlsCert, tlsKey }.
 */
export function checkHttpSettings(env, opts) {
  const problems = [];
  const stored = CREDENTIAL_VARS.filter((k) => (env[k] || '').trim());
  if (stored.length) {
    problems.push(`${stored.join(' and ')} must not be set in online mode: every person connects with their own `
      + 'email and token as the key, and the server keeps none (remove them from the environment and from the .env file)');
  }
  const baseEnv = { ...env };
  for (const k of CREDENTIAL_VARS) delete baseEnv[k];
  const config = loadConfig({ ...baseEnv, ATLASSIAN_EMAIL: 'check@example.com', ATLASSIAN_TOKEN: 'check' });
  problems.push(...config.problems);
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) problems.push('--port must be a number from 1 to 65535 (0 = any free port)');
  if ((opts.tlsCert && !opts.tlsKey) || (!opts.tlsCert && opts.tlsKey)) problems.push('--tls-cert and --tls-key go together');
  if (!LOOPBACK.has(opts.host) && !opts.tlsCert) {
    problems.push(`listening on ${opts.host} needs HTTPS (--tls-cert and --tls-key): the key is a password. `
      + 'Without them, keep the default 127.0.0.1 and put an HTTPS proxy or tunnel in front');
  }
  return { problems, baseEnv, config };
}

const reply = (res, status, error, headers = {}) => {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: error }, id: null }));
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/**
 * Handle one HTTP request. `makeServer(env)` builds a configured MCP server (createServer from server.mjs).
 * Exported for tests.
 */
export function requestHandler({ baseEnv, makeServer, log = () => {} }) {
  return async (req, res) => {
    const started = Date.now();
    res.on('finish', () => log(`${req.method} ${res.statusCode} ${Date.now() - started}ms`));
    const path = new URL(req.url, 'http://x').pathname;
    if (path !== PATH) return reply(res, 404, `Not found: the MCP address ends in ${PATH}`);
    if (req.method !== 'POST') return reply(res, 405, 'Only POST is supported', { Allow: 'POST' });
    const creds = parseCredentials(req.headers.authorization);
    if (!creds) {
      return reply(res, 401, 'Missing key: send the header "Authorization: Bearer <your Atlassian email>:<your Atlassian API token>"',
        { 'WWW-Authenticate': 'Bearer realm="atlassian-mcp"' });
    }
    let body;
    try { body = await readBody(req); } catch (e) { return reply(res, e.status || 400, e.message); }

    // A fresh server and transport per request: nothing (credentials, clients, caches) is shared between requests.
    const { server } = makeServer({ ...baseEnv, ATLASSIAN_EMAIL: creds.email, ATLASSIAN_TOKEN: creds.token });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      reply(res, 500, 'Internal error');
    }
  };
}

/** Start the online mode. Throws (with all problems listed) if the settings are not safe. */
export async function startHttpServer({ env, makeServer, host = '127.0.0.1', port = 3333, tlsCert, tlsKey, log }) {
  const { problems, baseEnv, config } = checkHttpSettings(env, { host, port, tlsCert, tlsKey });
  if (problems.length) throw new Error(`Online mode not started:\n- ${problems.join('\n- ')}`);
  const handler = requestHandler({ baseEnv, makeServer, log });
  const web = tlsCert
    ? https.createServer({ cert: readFileSync(tlsCert), key: readFileSync(tlsKey) }, handler)
    : http.createServer(handler);
  web.headersTimeout = 20_000;
  web.requestTimeout = 300_000;
  await new Promise((resolve, reject) => { web.once('error', reject); web.listen(port, host, resolve); });
  const address = `${tlsCert ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${web.address().port}${PATH}`;
  return { web, address, config };
}
