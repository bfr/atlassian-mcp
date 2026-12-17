// Shared input schemas and the tool-registration wrapper used by every tool.
import { z } from 'zod';
import { AtlassianError } from './http.mjs';
import { clip } from './format.mjs';

export const MAX_OUTPUT_CHARS = 40000;

/** An error caused by bad input or a missing setting; its message is shown to the user. */
export class UserError extends Error {}

// ─────────────── input schemas ───────────────
// IDs end up in URL paths, so they are validated strictly (and also URL-encoded when used).

export const issueKey = z.string().trim()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,49}-\d{1,10}$/, 'An issue key looks like ABC-123')
  .describe('Jira issue key, e.g. ABC-123');

export const projectKey = z.string().trim()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,49}$/, 'A project key looks like ABC')
  .describe('Jira project key, e.g. ABC');

/** A numeric ID; models sometimes send numbers, sometimes strings, so both are accepted. */
export const numericId = (what) => z.coerce.string().trim()
  .regex(/^\d{1,20}$/, `${what} must be a number`)
  .describe(what);

export const spaceKey = z.string().trim()
  .regex(/^~?[A-Za-z0-9_-]{1,255}$/, 'A space key looks like TEAM or ~123456')
  .describe('Confluence space key, e.g. TEAM');

export const limit = (def, max) => z.coerce.number().int().min(1).max(max).default(def)
  .describe(`How many results to return (1-${max}, default ${def})`);

// ─────────────── registration ───────────────

/** A handler returns text, or { text, data } where data (a plain object) becomes structuredContent for programs. */
const ok = (out) => {
  const { text, data } = typeof out === 'string' ? { text: out } : out;
  return { content: [{ type: 'text', text: clip(text, MAX_OUTPUT_CHARS) }], ...(data ? { structuredContent: data } : {}) };
};
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

/**
 * Returns a `tool(name, spec, handler)` function that registers tools on `server` with uniform
 * config checks, error handling and output limits. Write tools are only registered when allowed.
 *
 * spec: { title, description, input (zod shape), write?: boolean, destructive?: boolean, needs?: 'jira'|'confluence' }
 * handler: async (args) => string | { text: string, data: object }
 */
export function toolRegistrar(server, config, { log = () => {} } = {}) {
  const registered = [];
  function tool(name, spec, handler) {
    if (spec.write && !config.allowWrite) return;
    registered.push(name);
    server.registerTool(name, {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.input || {},
      annotations: {
        readOnlyHint: !spec.write,
        destructiveHint: !!spec.destructive,
        idempotentHint: !spec.write,
        openWorldHint: true,
      },
    }, async (args) => {
      if (!config.ok) {
        return fail(`The Atlassian connection is not set up: ${config.problems.join('; ')}. `
          + 'Put the missing values in the .env file and restart.');
      }
      try {
        return ok(await handler(args ?? {}));
      } catch (e) {
        if (e instanceof AtlassianError || e instanceof UserError) return fail(e.message);
        log(`tool ${name} failed: ${e?.stack || e}`);
        return fail(`Unexpected error in ${name}: ${e?.message || e}`);
      }
    });
  }
  tool.registered = registered;
  return tool;
}
