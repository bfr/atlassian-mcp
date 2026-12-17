#!/usr/bin/env node
// Checks the Atlassian connection the way an AI client would: starts server.mjs over stdio, calls atlassian_whoami
// and prints its answer. Usage: npm run check   (exit code 0 = connected, 1 = not set up / failed)
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const transport = new StdioClientTransport({
  command: process.execPath, args: [join(root, 'server.mjs')], cwd: root,
  // Settings come from the .env next to server.mjs (like in an AI client); ATLASSIAN_*/JIRA_*/CONFLUENCE_* variables also work.
  env: { ...getDefaultEnvironment(), ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(ATLASSIAN_|JIRA_|CONFLUENCE_|ALLOW_WRITE_TOOLS$)/.test(k))) },
  stderr: 'ignore',
});
const client = new Client({ name: 'atlassian-mcp-check', version: '1.0.0' });
let ok = false;
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const res = await client.callTool({ name: 'atlassian_whoami', arguments: {} });
  const text = (res.content || []).map((c) => c.text || '').join('\n');
  ok = !res.isError && /^Connected to /.test(text.trim());
  console.log(text);
  console.log(`\n${tools.length} tools available (${tools.some((t) => !t.annotations?.readOnlyHint) ? 'including write tools' : 'read-only'}).`);
} catch (e) {
  console.log(`Could not start the MCP server: ${e.message}`);
} finally {
  await client.close().catch(() => {});
}
console.log(ok ? '\n✓ The Atlassian connection works.' : '\n✗ Not working yet (see the message above).');
process.exit(ok ? 0 : 1);
