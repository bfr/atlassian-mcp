// Confluence Cloud tools (REST API v2 for pages/spaces, v1 for CQL search).
import { z } from 'zod';
import { adfToText, markdownToStorage, clip, day } from './format.mjs';
import { UserError, numericId, spaceKey, limit } from './tool.mjs';

const enc = encodeURIComponent;

/** Quote a value for use inside a CQL string literal. */
export const cqlString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export function registerConfluenceTools(tool, http, config) {
  const webUrl = (links) => (links?.webui ? `${config.confluenceBase}${links.webui}` : '');

  async function spaceIdFor(key) {
    const d = await http.get('/api/v2/spaces', { keys: key, limit: 1 });
    const s = d?.results?.[0];
    if (!s) throw new UserError(`Confluence space "${key}" was not found, or you cannot see it.`);
    return s;
  }

  tool('confluence_search', {
    title: 'Search Confluence',
    description: 'Search Confluence pages. Give plain words in `query` (optionally limited to a space), '
      + 'or a full CQL query in `cql`, e.g. `type = page AND space = TEAM AND lastmodified > now("-7d")`.',
    input: {
      query: z.string().trim().max(500).optional().describe('Words to search for'),
      space_key: spaceKey.optional().describe('Only search this space'),
      cql: z.string().trim().max(4000).optional().describe('Advanced: a full CQL query (overrides query and space_key)'),
      max_results: limit(20, 50),
    },
  }, async ({ query, space_key, cql, max_results }) => {
    let q = cql;
    if (!q) {
      if (!query) throw new UserError('Give either query or cql.');
      q = `type = page AND text ~ ${cqlString(query)}${space_key ? ` AND space = ${cqlString(space_key)}` : ''} ORDER BY lastmodified DESC`;
    }
    const d = await http.get('/rest/api/search', { cql: q, limit: max_results });
    const results = d?.results || [];
    if (!results.length) return 'No Confluence results.';
    const clean = (s) => String(s || '').replace(/@@@(end)?hl@@@/g, '').replace(/\s+/g, ' ').trim();
    return [`${results.length} result(s)${d.totalSize ? ` of ${d.totalSize}` : ''}:`, ...results.map((r) => {
      const id = r.content?.id ? `id ${r.content.id}` : '';
      const where = r.resultGlobalContainer?.title ? ` | space: ${r.resultGlobalContainer.title}` : '';
      const url = r.url ? `${config.confluenceBase}${r.url}` : '';
      return `- **${clean(r.title || r.content?.title)}** (${[r.content?.type, id].filter(Boolean).join(', ')}${where} | modified ${day(r.lastModified)})\n  ${clip(clean(r.excerpt), 300)}\n  ${url}`;
    })].join('\n');
  });

  tool('confluence_get_page', {
    title: 'Read a Confluence page',
    description: 'Read a Confluence page as text by its id (the number in the page URL, or from confluence_search). Also returns its version number, needed for updates.',
    input: {
      page_id: numericId('Confluence page id'),
      max_chars: z.coerce.number().int().min(500).max(35000).default(20000).describe('Cut the page text after this many characters (default 20000)'),
    },
  }, async ({ page_id, max_chars }) => {
    const p = await http.get(`/api/v2/pages/${enc(page_id)}`, { 'body-format': 'atlas_doc_format' });
    const text = adfToText(p?.body?.atlas_doc_format?.value);
    return [
      `# ${p.title}`,
      `Page id: ${p.id} | Space id: ${p.spaceId} | Parent id: ${p.parentId || '-'} | Version: ${p.version?.number ?? '?'} (edited ${day(p.version?.createdAt)})`,
      `Link: ${webUrl(p._links)}`,
      '',
      clip(text || '(empty page)', max_chars),
    ].join('\n');
  });

  tool('confluence_get_child_pages', {
    title: 'List child pages',
    description: 'List the direct child pages of a Confluence page.',
    input: { page_id: numericId('Parent page id'), max_results: limit(50, 250) },
  }, async ({ page_id, max_results }) => {
    const d = await http.get(`/api/v2/pages/${enc(page_id)}/children`, { limit: max_results });
    const vals = d?.results || [];
    if (!vals.length) return `Page ${page_id} has no child pages.`;
    const more = d?._links?.next ? '\n(More child pages exist; raise max_results to see them.)' : '';
    return [`${vals.length} child page(s):`, ...vals.map((c) => `- id ${c.id}: ${c.title}${c.status && c.status !== 'current' ? ` [${c.status}]` : ''}`)].join('\n') + more;
  });

  tool('confluence_list_spaces', {
    title: 'List Confluence spaces',
    description: 'List Confluence spaces you can see (key, name, id), optionally only the given keys.',
    input: {
      keys: z.array(spaceKey).max(50).optional().describe('Only these space keys'),
      max_results: limit(50, 250),
    },
  }, async ({ keys, max_results }) => {
    const d = await http.get('/api/v2/spaces', { keys, limit: max_results, status: 'current', sort: 'name' });
    const vals = d?.results || [];
    if (!vals.length) return 'No spaces found.';
    const more = d?._links?.next ? '\n(More spaces exist; raise max_results or filter by keys.)' : '';
    return [`${vals.length} space(s):`, ...vals.map((s) => `- ${s.key}: ${s.name} (id ${s.id}, ${s.type})`)].join('\n') + more;
  });

  // ─────────────── write tools (only registered when ALLOW_WRITE_TOOLS=true) ───────────────

  tool('confluence_create_page', {
    title: 'Create a Confluence page',
    description: 'Create a new Confluence page. Confirm title, space and content with the user first. Body supports simple Markdown (headings, lists, code blocks).',
    write: true,
    input: {
      space_key: spaceKey,
      title: z.string().trim().min(1).max(255),
      body: z.string().max(200000).describe('Page content (simple Markdown)'),
      parent_page_id: numericId('Parent page id (optional; default is the space home)').optional(),
    },
  }, async ({ space_key, title, body, parent_page_id }) => {
    const space = await spaceIdFor(space_key);
    const p = await http.post('/api/v2/pages', {
      spaceId: space.id,
      status: 'current',
      title,
      ...(parent_page_id ? { parentId: parent_page_id } : {}),
      body: { representation: 'storage', value: markdownToStorage(body) },
    });
    return `Created page "${p.title}" (id ${p.id}) in ${space.key}.\n${webUrl(p._links)}`;
  });

  tool('confluence_update_page', {
    title: 'Update a Confluence page',
    description: 'Append to or replace the content of a Confluence page. Read it first with confluence_get_page and pass its version '
      + 'number as expected_version, so changes made meanwhile by others are not overwritten. "replace" deletes the old content: confirm with the user first.',
    write: true,
    destructive: true,
    input: {
      page_id: numericId('Page id'),
      expected_version: z.coerce.number().int().min(1).describe('The version number you read with confluence_get_page'),
      mode: z.enum(['append', 'replace']).describe('append = add to the end, replace = overwrite all content'),
      body: z.string().max(200000).describe('Content to add or the new content (simple Markdown)'),
      title: z.string().trim().min(1).max(255).optional().describe('New title (optional)'),
      version_message: z.string().max(500).optional().describe('Short note shown in the page history'),
    },
  }, async ({ page_id, expected_version, mode, body, title, version_message }) => {
    const p = await http.get(`/api/v2/pages/${enc(page_id)}`, { 'body-format': 'storage' });
    const current = p?.version?.number;
    if (current !== expected_version) {
      throw new UserError(`Page ${page_id} is now at version ${current}, not ${expected_version}: someone changed it. Read it again before updating.`);
    }
    const old = p?.body?.storage?.value || '';
    const value = mode === 'append' ? old + markdownToStorage(body) : markdownToStorage(body);
    const u = await http.put(`/api/v2/pages/${enc(page_id)}`, {
      id: String(p.id),
      status: 'current',
      title: title || p.title,
      body: { representation: 'storage', value },
      version: { number: current + 1, message: version_message || 'Updated via Atlassian MCP' },
    });
    return `Page "${u.title}" updated (${mode}) to version ${u.version?.number ?? current + 1}.\n${webUrl(u._links)}`;
  });
}
