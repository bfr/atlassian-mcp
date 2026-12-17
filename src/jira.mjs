// Jira Cloud: shared helpers (createJira) and the core issue tools.
// Boards/sprints/backlog live in agile.mjs, summaries (changes, epic progress) in reports.mjs.
import { z } from 'zod';
import { adfToText, adfEditableAsText, markdownToAdf, day } from './format.mjs';
import { UserError, issueKey, projectKey, numericId, limit } from './tool.mjs';

const enc = encodeURIComponent;

/** Quote a value for use inside a JQL string literal. */
export const jqlString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** Remove a trailing ORDER BY so a user's JQL can be combined with other conditions. */
export const stripOrderBy = (jql) => String(jql).replace(/\s+ORDER\s+BY\s+[\s\S]*$/i, '').trim();

const CATEGORY_LABEL = { new: 'To do', indeterminate: 'In progress', done: 'Done' };
/** Jira's status category: 'new' (to do), 'indeterminate' (in progress) or 'done'. */
export const statusCategory = (fields) => {
  const k = fields?.status?.statusCategory?.key;
  return k === 'done' || k === 'indeterminate' ? k : 'new';
};
export const categoryLabel = (k) => CATEGORY_LABEL[k] || k;
export const round1 = (n) => Math.round(n * 10) / 10;

export function createJira(http, config) {
  const browse = (key) => `${config.jiraBase}/browse/${enc(key)}`;

  // Story points live in a site-specific custom field. Use the configured one, otherwise look up
  // "Story Points" (company-managed) and "Story point estimate" (team-managed) once.
  let spFieldsPromise = null;
  function storyPointFields() {
    if (config.storyPointsField) return Promise.resolve([config.storyPointsField]);
    spFieldsPromise ??= http.get('/rest/api/3/field')
      .then((fields) => (Array.isArray(fields) ? fields : [])
        .filter((f) => /^story point(s| estimate)$/i.test(f?.name || '') && /^customfield_\d+$/.test(f?.id || ''))
        .map((f) => f.id))
      .catch(() => { spFieldsPromise = null; return []; });
    return spFieldsPromise;
  }
  const storyPoints = (fields, spFields) => {
    for (const id of spFields) if (typeof fields?.[id] === 'number') return fields[id];
    return null;
  };

  function issueLine(issue, spFields) {
    const f = issue.fields || {};
    const sp = storyPoints(f, spFields);
    const bits = [
      f.issuetype?.name,
      `assignee: ${f.assignee?.displayName || 'unassigned'}`,
      f.priority?.name && `priority: ${f.priority.name}`,
      sp != null && `SP: ${sp}`,
      f.parent?.key && `parent: ${f.parent.key}${f.parent.fields?.summary ? ` (${f.parent.fields.summary})` : ''}`,
      f.labels?.length && `labels: ${f.labels.join(', ')}`,
      f.updated && `updated: ${day(f.updated)}`,
    ].filter(Boolean);
    return `- **${issue.key}** [${f.status?.name || '?'}] ${f.summary || ''}\n  ${bits.join(' | ')}\n  ${browse(issue.key)}`;
  }

  /** Plain data for programs (structuredContent). */
  const issueData = (issue, spFields = []) => {
    const f = issue.fields || {};
    return {
      key: issue.key, summary: f.summary ?? null, status: f.status?.name ?? null, statusCategory: f.status ? statusCategory(f) : null,
      type: f.issuetype?.name ?? null, assignee: f.assignee?.displayName ?? null, storyPoints: storyPoints(f, spFields),
      url: browse(issue.key),
    };
  };

  /** One short line, for long ranked lists. */
  function shortLine(issue, spFields, prefix = '-', { showParent = true } = {}) {
    const f = issue.fields || {};
    const sp = storyPoints(f, spFields);
    const bits = [sp != null && `${sp} SP`, f.assignee?.displayName, showParent && f.parent?.key && `parent ${f.parent.key}`, f.labels?.length && f.labels.join(', ')]
      .filter(Boolean);
    return `${prefix} ${issue.key} [${f.status?.name || '?'}] ${f.summary || ''}${bits.length ? ` (${bits.join(' | ')})` : ''}`;
  }

  /** Count issues and story points per status category and per status. */
  function summarize(issues, spFields) {
    const byCategory = { new: { n: 0, sp: 0 }, indeterminate: { n: 0, sp: 0 }, done: { n: 0, sp: 0 } };
    const byStatus = new Map();
    let sp = 0;
    let unestimated = 0;
    for (const i of issues) {
      const p = storyPoints(i.fields, spFields);
      if (p == null) unestimated++;
      const v = p || 0;
      sp += v;
      const c = byCategory[statusCategory(i.fields)];
      c.n++; c.sp += v;
      const name = i.fields?.status?.name || '?';
      const s = byStatus.get(name) || { n: 0, sp: 0 };
      s.n++; s.sp += v;
      byStatus.set(name, s);
    }
    return { n: issues.length, sp, unestimated, byCategory, byStatus };
  }

  /** JQL search through all pages (enhanced search API), up to `max` issues. */
  async function searchAll(jql, fields, { max = 500, expand } = {}) {
    const issues = [];
    let token;
    let more = false;
    do {
      const page = await http.post('/rest/api/3/search/jql', {
        jql, fields, maxResults: Math.min(100, max - issues.length), nextPageToken: token, ...(expand ? { expand } : {}),
      }, { idempotent: true });
      issues.push(...(page?.issues || []));
      token = page?.nextPageToken;
      more = !!token && page?.isLast === false && (page?.issues || []).length > 0;
    } while (more && issues.length < max);
    return { issues, truncated: more };
  }

  /** Issues from an Agile API list (sprint, backlog) through all pages, in Jira's order (rank), up to `max`. */
  async function agileIssues(path, query, max) {
    const issues = [];
    let total = 0;
    while (issues.length < max) {
      const page = await http.get(path, { ...query, startAt: issues.length, maxResults: Math.min(50, max - issues.length) });
      const got = page?.issues || [];
      total = page?.total ?? got.length;
      issues.push(...got);
      if (!got.length || issues.length >= total) break;
    }
    return { issues, total: Math.max(total, issues.length) };
  }

  /** Board basics: { id, name, type: 'scrum' | 'kanban' | 'simple' }. */
  const board = (id) => http.get(`/rest/agile/1.0/board/${enc(id)}`);

  /** JQL that selects exactly the issues of a board (its saved filter). */
  async function boardScopeJql(id) {
    const conf = await http.get(`/rest/agile/1.0/board/${enc(id)}/configuration`);
    const filterId = Number(conf?.filter?.id);
    if (!Number.isInteger(filterId) || filterId <= 0) throw new UserError(`Could not read the filter of board ${id}.`);
    return `filter = ${filterId}`;
  }

  const LIST_FIELDS = ['summary', 'status', 'issuetype', 'assignee', 'priority', 'parent', 'labels', 'updated'];

  return { browse, storyPointFields, storyPoints, issueLine, issueData, shortLine, summarize, searchAll, agileIssues, board, boardScopeJql, LIST_FIELDS };
}

export function registerJiraTools(tool, http, config, jira) {
  const { browse, storyPointFields, storyPoints, issueLine, issueData, searchAll, LIST_FIELDS } = jira;

  tool('atlassian_whoami', {
    title: 'Check Atlassian connection',
    description: 'Check that the Atlassian connection works and show which account and site are used.',
  }, async () => {
    const me = await http.get('/rest/api/3/myself');
    return `Connected to ${config.jiraBase} as ${me?.displayName || 'unknown'}${me?.emailAddress ? ` (${me.emailAddress})` : ''}.\n`
      + `Confluence: ${config.confluenceBase}\nWrite tools: ${config.allowWrite ? 'ENABLED' : 'disabled (read-only)'}`;
  });

  tool('jira_search', {
    title: 'Search Jira issues',
    description: 'Search Jira issues with JQL, e.g. `project = ABC AND sprint in openSprints() AND assignee = currentUser()` '
      + 'or `text ~ "login" ORDER BY updated DESC`. People must be given by account id (see jira_find_user) or currentUser(). '
      + 'Returns key, status, summary, type, assignee, priority, story points, parent and link.',
    input: {
      jql: z.string().trim().min(1).max(4000).describe('JQL query'),
      max_results: limit(25, 100),
      next_page_token: z.string().max(2000).optional().describe('Token from a previous result to get the next page'),
    },
  }, async ({ jql, max_results, next_page_token }) => {
    const spFields = await storyPointFields();
    const data = await http.post('/rest/api/3/search/jql', {
      jql, maxResults: max_results, fields: [...LIST_FIELDS, ...spFields], nextPageToken: next_page_token || undefined,
    }, { idempotent: true });
    const issues = data?.issues || [];
    const more = !!data?.nextPageToken && data?.isLast === false;
    const structured = { issues: issues.map((i) => issueData(i, spFields)), nextPageToken: more ? data.nextPageToken : null };
    if (!issues.length) return { text: 'No issues match this query.', data: structured };
    const lines = [`${issues.length} issue(s):`, ...issues.map((i) => issueLine(i, spFields))];
    if (more) lines.push(`\nMore results exist. To get them, call jira_search again with next_page_token="${data.nextPageToken}".`);
    return { text: lines.join('\n'), data: structured };
  });

  tool('jira_get_issue', {
    title: 'Get a Jira issue',
    description: 'Get one Jira issue by key: summary, status, people, dates, story points, parent/epic, description, subtasks, links and latest comments.',
    input: {
      key: issueKey,
      comments: z.coerce.number().int().min(0).max(50).default(5).describe('How many latest comments to include (0-50, default 5)'),
      edit_info: z.boolean().default(false).describe('Programs only: also return what the current user may change (fields, status moves, comments)'),
      board_id: numericId('Board id').optional().describe('Programs only, with edit_info: board whose estimate field may be used for story points'),
    },
  }, async ({ key, comments, edit_info, board_id }) => {
    const spFields = await storyPointFields();
    const fields = ['summary', 'status', 'issuetype', 'assignee', 'reporter', 'priority', 'parent', 'labels', 'components',
      'fixVersions', 'created', 'updated', 'duedate', 'resolution', 'description', 'subtasks', 'issuelinks', ...spFields];
    const d = await http.get(`/rest/api/3/issue/${enc(key)}`, { fields });
    const f = d.fields || {};
    const sp = storyPoints(f, spFields);
    const description = adfToText(f.description);
    const out = [
      `# ${d.key}: ${f.summary || ''}`,
      `Link: ${browse(d.key)}`,
      `Type: ${f.issuetype?.name || '-'} | Status: ${f.status?.name || '-'}${f.resolution?.name ? ` (${f.resolution.name})` : ''} | Priority: ${f.priority?.name || '-'}`,
      `Assignee: ${f.assignee?.displayName || 'unassigned'} | Reporter: ${f.reporter?.displayName || '-'}`,
      `Story points: ${sp ?? '-'}`,
      `Parent: ${f.parent ? `${f.parent.key} - ${f.parent.fields?.summary || ''}` : '-'}`,
      `Labels: ${f.labels?.join(', ') || '-'} | Components: ${f.components?.map((c) => c.name).join(', ') || '-'} | Fix versions: ${f.fixVersions?.map((v) => v.name).join(', ') || '-'}`,
      `Created: ${day(f.created)} | Updated: ${day(f.updated)} | Due: ${day(f.duedate)}`,
      '', '## Description', description || '(no description)',
    ];
    const subtasks = (f.subtasks || []).map((s) => ({ key: s.key, summary: s.fields?.summary ?? null, status: s.fields?.status?.name ?? null }));
    if (subtasks.length) out.push('', '## Subtasks', ...subtasks.map((s) => `- ${s.key} [${s.status || '?'}] ${s.summary || ''}`));
    const links = (f.issuelinks || []).map((l) => {
      const other = l.outwardIssue || l.inwardIssue;
      return { relation: (l.outwardIssue ? l.type?.outward : l.type?.inward) || 'relates to', key: other?.key ?? null,
        summary: other?.fields?.summary ?? null, status: other?.fields?.status?.name ?? null };
    });
    if (links.length) out.push('', '## Links', ...links.map((l) => `- ${l.relation} ${l.key || '?'} [${l.status || '?'}] ${l.summary || ''}`));
    let commentList = [];
    let commentTotal = 0;
    if (comments > 0) {
      const c = await http.get(`/rest/api/3/issue/${enc(key)}/comment`, { orderBy: '-created', maxResults: comments });
      commentList = (c?.comments || []).map((cm) => ({ author: cm.author?.displayName ?? null, created: cm.created ?? null, body: adfToText(cm.body) }));
      commentTotal = c?.total ?? commentList.length;
      out.push('', `## Latest comments (${commentList.length} of ${commentTotal})`);
      if (!commentList.length) out.push('(no comments)');
      for (const cm of commentList) out.push(`**${cm.author || '?'}**, ${day(cm.created)}:\n${cm.body}\n`);
    }
    const data = {
      ...issueData(d, spFields),
      priority: f.priority?.name ?? null, reporter: f.reporter?.displayName ?? null,
      parent: f.parent ? { key: f.parent.key, summary: f.parent.fields?.summary ?? null } : null,
      labels: f.labels || [], components: (f.components || []).map((c) => c.name), fixVersions: (f.fixVersions || []).map((v) => v.name),
      created: f.created ?? null, updated: f.updated ?? null, due: f.duedate ?? null, resolution: f.resolution?.name ?? null,
      description, descriptionEditableAsText: adfEditableAsText(f.description), subtasks, links, comments: commentList, commentTotal,
    };
    if (edit_info) data.edit = await editInfo(d.key, spFields, board_id);
    return { text: out.join('\n'), data };
  });

  /** The board's estimate of an issue ({ fieldId, value }), or null when the issue isn't on that board. */
  const boardEstimate = (key, boardId) => http.get(`/rest/agile/1.0/issue/${enc(key)}/estimation`, { boardId })
    .then((e) => (e?.fieldId ? e : null)).catch(() => null);

  /** What the current user may change on an issue, according to Jira itself. */
  async function editInfo(key, spFields, boardId) {
    const [meta, trans, perms, estimate] = await Promise.all([
      http.get(`/rest/api/3/issue/${enc(key)}/editmeta`).catch(() => ({})),
      http.get(`/rest/api/3/issue/${enc(key)}/transitions`).catch(() => ({})),
      http.get('/rest/api/3/mypermissions', { issueKey: key, permissions: 'ADD_COMMENTS' }).catch(() => ({})),
      boardId ? boardEstimate(key, boardId) : null,
    ]);
    const editable = meta?.fields || {};
    return {
      summary: !!editable.summary,
      description: !!editable.description,
      // Story points: on the edit screen, or (like Jira's own boards do) through the board's estimation field.
      storyPoints: spFields.some((id) => editable[id]) || !!estimate,
      transitions: (trans?.transitions || []).map((t) => ({ id: String(t.id), name: t.name ?? null, to: t.to?.name ?? null })),
      comment: perms?.permissions?.ADD_COMMENTS?.havePermission === true,
    };
  }

  tool('jira_list_projects', {
    title: 'List Jira projects',
    description: 'List Jira projects you can see, optionally filtered by name or key.',
    input: { query: z.string().trim().max(200).optional().describe('Part of the project name or key'), max_results: limit(50, 100) },
  }, async ({ query, max_results }) => {
    const d = await http.get('/rest/api/3/project/search', { query, maxResults: max_results, orderBy: 'name' });
    const vals = d?.values || [];
    if (!vals.length) return 'No projects found.';
    return [`${vals.length} of ${d.total ?? vals.length} project(s):`, ...vals.map((p) => `- ${p.key}: ${p.name}${p.projectTypeKey ? ` (${p.projectTypeKey})` : ''}`)].join('\n');
  });

  // Status categories are the same on every Jira site, unlike status names.
  const STATUS_FILTERS = {
    todo: 'statusCategory = "To Do"',
    in_progress: 'statusCategory = "In Progress"',
    done: 'statusCategory = Done',
    not_done: 'statusCategory != Done',
  };

  tool('jira_find_issues', {
    title: 'Find issues by key or words',
    description: 'Quick lookup when the user doesn\'t know the exact key: matches key prefixes ("ABC-12"), bare numbers within a project ("1234"), '
      + 'and words in the title, optionally only in a status category and/or assigned to the current user. With an empty query and no '
      + 'filters, returns the user\'s recently viewed issues; with filters, the most recently updated matching issues. '
      + 'For complex conditions use jira_search.',
    input: {
      query: z.string().trim().max(200).default('').describe('Key, number or words from the title (empty = recently viewed / filter only)'),
      project_key: projectKey.optional().describe('Only this project (recommended for bare numbers)'),
      status: z.enum(['any', 'todo', 'in_progress', 'done', 'not_done']).default('any')
        .describe('Status category: todo, in_progress, done, not_done (= todo or in progress), or any'),
      assigned_to_me: z.boolean().default(false).describe('Only issues assigned to the current user'),
      max_results: limit(15, 50),
    },
  }, async ({ query, project_key, status, assigned_to_me, max_results }) => {
    const P = project_key?.toUpperCase();
    // P is validated by the projectKey schema and the filters are fixed strings, so all of this is safe inside JQL.
    const filters = [STATUS_FILTERS[status], assigned_to_me ? 'assignee = currentUser()' : null].filter(Boolean);
    const scope = [P ? `project = ${P}` : 'project is not EMPTY', ...filters].join(' AND ');
    const what = [P && `project ${P}`, status !== 'any' && `status ${status.replace('_', ' ')}`, assigned_to_me && 'assigned to me']
      .filter(Boolean).join(', ');
    let keys = [];
    let how;

    if (!query && filters.length) {
      // Nothing to match, only filters: list the most recently updated matching issues.
      const r = await searchAll(`${scope} ORDER BY updated DESC`, ['summary'], { max: max_results });
      keys = r.issues.map((i) => i.key);
      how = 'recently updated';
    } else {
      const picked = await http.get('/rest/api/3/issue/picker', { query, currentJQL: scope, showSubTasks: true });
      const sections = picked?.sections || [];
      const fromSearch = sections.filter((s) => s.id === 'cs').flatMap((s) => s.issues || []);
      const fromHistory = sections.filter((s) => s.id !== 'cs').flatMap((s) => s.issues || []);
      const seen = new Set();
      // With a query, both sections only contain matches; recently viewed ones first.
      // (The history section ignores filters; the final lookup below applies them again.)
      keys = [...fromHistory, ...(query ? fromSearch : [])]
        .map((i) => i.key).filter((k) => /^[A-Z][A-Z0-9_]*-\d+$/.test(k || '') && !seen.has(k) && seen.add(k));
      how = query ? 'matches' : 'recently viewed';
      const exact = keys.indexOf(query.toUpperCase());
      if (exact > 0) keys.unshift(...keys.splice(exact, 1)); // an exact key match always comes first
    }

    // One more request for status/assignee (and to apply the filters to every key), keeping the order found above.
    const spFields = await storyPointFields();
    const lookup = async (list) => {
      if (!list.length) return [];
      const jql = [`key in (${list.join(', ')})`, ...filters].join(' AND ');
      const { issues } = await searchAll(jql, [...LIST_FIELDS, ...spFields], { max: list.length });
      const byKey = new Map(issues.map((i) => [i.key, i]));
      return list.map((k) => byKey.get(k)).filter(Boolean).slice(0, max_results);
    };
    let ordered = await lookup(keys);

    // The picker matches the title as one phrase; for several words fall back to Jira's text search.
    const words = query.replace(/[+\-&|!(){}[\]^~*?\\:"/]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!ordered.length && words && !/^[A-Za-z][A-Za-z0-9_]*-\d*$/.test(query)) {
      // Every word must appear in the title; words of 2+ letters also match as a prefix ("hakuv" -> "hakuvahti").
      const terms = words.split(' ').map((w) => `summary ~ ${jqlString(w.length >= 2 ? `${w}*` : w)}`).join(' AND ');
      const r = await searchAll(`${scope} AND ${terms} ORDER BY updated DESC`, ['summary'], { max: max_results });
      ordered = await lookup(r.issues.map((i) => i.key));
      how = 'text search';
    }
    if (!ordered.length) {
      return {
        text: query ? `No issues found for "${query}"${what ? ` (${what})` : ''}.` : filters.length ? `No issues found (${what}).` : 'No recently viewed issues.',
        data: { issues: [], source: how },
      };
    }
    return {
      text: [`${ordered.length} issue(s) (${how}${what ? `, ${what}` : ''}):`, ...ordered.map((i) => issueLine(i, spFields))].join('\n'),
      data: { issues: ordered.map((i) => issueData(i, spFields)), source: how },
    };
  });

  tool('jira_find_user', {
    title: 'Find a Jira user',
    description: 'Find people by name to get their account id, which JQL needs, e.g. `assignee = "<account id>"`. '
      + 'Use this when the user names a person ("what is Maija working on?").',
    input: { query: z.string().trim().min(2).max(100).describe('Part of the person\'s name'), max_results: limit(10, 50) },
  }, async ({ query, max_results }) => {
    const list = await http.get('/rest/api/3/user/search', { query, maxResults: max_results });
    const people = (Array.isArray(list) ? list : []).filter((u) => u?.accountType === 'atlassian');
    if (!people.length) return `No people found for "${query}".`;
    return [`${people.length} person(s):`,
      ...people.map((u) => `- ${u.displayName}${u.active === false ? ' (inactive)' : ''}: account id ${u.accountId}`),
      '', 'In JQL use the account id, e.g. `assignee = "<account id>" AND statusCategory != Done`.'].join('\n');
  });

  tool('jira_get_transitions', {
    title: 'List possible status changes',
    description: 'List the status transitions currently possible for an issue (needed before jira_transition_issue).',
    input: { key: issueKey },
  }, async ({ key }) => {
    const d = await http.get(`/rest/api/3/issue/${enc(key)}/transitions`);
    const t = d?.transitions || [];
    if (!t.length) return `No transitions available for ${key}.`;
    return [`Transitions for ${key}:`, ...t.map((x) => `- id ${x.id}: "${x.name}" -> ${x.to?.name || '?'}`)].join('\n');
  });

  // ─────────────── write tools (only registered when ALLOW_WRITE_TOOLS=true) ───────────────

  tool('jira_create_issue', {
    title: 'Create a Jira issue',
    description: 'Create a Jira issue. Confirm the details with the user before calling. Description supports simple Markdown (headings, lists, code blocks).',
    write: true,
    input: {
      project_key: projectKey,
      summary: z.string().trim().min(1).max(255).describe('Issue title'),
      issue_type: z.string().trim().min(1).max(60).default('Task').describe('Issue type name, e.g. Task, Story, Bug (default Task)'),
      description: z.string().max(30000).optional().describe('Description (simple Markdown)'),
      labels: z.array(z.string().trim().regex(/^\S{1,255}$/, 'Labels cannot contain spaces')).max(20).optional(),
      parent_key: issueKey.optional().describe('Parent issue / epic key, e.g. ABC-12'),
      priority: z.string().trim().max(60).optional().describe('Priority name, e.g. High'),
    },
  }, async ({ project_key, summary, issue_type, description, labels, parent_key, priority }) => {
    const fields = { project: { key: project_key.toUpperCase() }, summary, issuetype: { name: issue_type } };
    if (description) fields.description = markdownToAdf(description);
    if (labels?.length) fields.labels = labels;
    if (parent_key) fields.parent = { key: parent_key.toUpperCase() };
    if (priority) fields.priority = { name: priority };
    const d = await http.post('/rest/api/3/issue', { fields });
    return `Created ${d.key}: ${summary}\n${browse(d.key)}`;
  });

  tool('jira_update_issue', {
    title: 'Update a Jira issue',
    description: 'Change the summary, description and/or story points of a Jira issue. Only the fields given are changed. '
      + 'Confirm the change with the user before calling. Description supports simple Markdown and REPLACES the whole description: '
      + 'only change it when jira_get_issue shows it is plain text without images, tables or mentions.',
    write: true,
    input: {
      key: issueKey,
      summary: z.string().trim().min(1).max(255).optional().describe('New title'),
      description: z.string().max(30000).optional().describe('New description (simple Markdown); replaces the old one'),
      story_points: z.number().min(0).max(1000).nullable().optional().describe('New story points; null clears them'),
      board_id: numericId('Board id').optional().describe('Board of the issue; used for story points when the field is not on the edit screen'),
    },
  }, async ({ key: rawKey, summary, description, story_points, board_id }) => {
    const key = rawKey.toUpperCase();
    const fields = {};
    if (summary !== undefined) fields.summary = summary;
    if (description !== undefined) {
      // Never flatten a rich description (images, tables, mentions…): only replace one that text can represent fully.
      const cur = await http.get(`/rest/api/3/issue/${enc(key)}`, { fields: ['description'] });
      if (!adfEditableAsText(cur?.fields?.description)) {
        throw new UserError(`The description of ${key} has formatting that would be lost (images, tables, mentions, colours…). `
          + 'Change it in Jira instead, or add a comment.');
      }
      fields.description = markdownToAdf(description);
    }
    let viaBoard = false;
    if (story_points !== undefined) {
      const meta = await http.get(`/rest/api/3/issue/${enc(key)}/editmeta`);
      const id = (await storyPointFields()).find((f) => meta?.fields?.[f]);
      if (id) fields[id] = story_points;
      else if (board_id && await boardEstimate(key, board_id)) viaBoard = true;
      else throw new UserError(`Story points can't be changed on ${key}: the field is not on its edit screen`
        + (board_id ? ' and the issue is not on that board.' : '. Give the board_id of a board the issue is on.'));
    }
    if (!Object.keys(fields).length && !viaBoard) throw new UserError('Nothing to change: give summary, description or story_points.');
    if (Object.keys(fields).length) await http.put(`/rest/api/3/issue/${enc(key)}`, { fields });
    if (viaBoard) {
      await http.put(`/rest/agile/1.0/issue/${enc(key)}/estimation`, { value: story_points == null ? null : String(story_points) },
        { query: { boardId: board_id } });
    }
    const what = [summary !== undefined && 'title', description !== undefined && 'description', story_points !== undefined && 'story points'].filter(Boolean);
    return `Updated ${what.join(', ')} of ${key}: ${browse(key.toUpperCase())}`;
  });

  tool('jira_add_comment', {
    title: 'Comment on a Jira issue',
    description: 'Add a comment to a Jira issue. Confirm the text with the user before calling. Supports simple Markdown.',
    write: true,
    input: { key: issueKey, body: z.string().trim().min(1).max(30000).describe('Comment text (simple Markdown)') },
  }, async ({ key, body }) => {
    await http.post(`/rest/api/3/issue/${enc(key)}/comment`, { body: markdownToAdf(body) });
    return `Comment added to ${key.toUpperCase()}: ${browse(key.toUpperCase())}`;
  });

  tool('jira_transition_issue', {
    title: 'Change issue status',
    description: 'Move a Jira issue to another status using a transition id or name (see jira_get_transitions). Confirm with the user first.',
    write: true,
    input: { key: issueKey, transition: z.string().trim().min(1).max(100).describe('Transition id or name, e.g. "In Progress"') },
  }, async ({ key, transition }) => {
    const d = await http.get(`/rest/api/3/issue/${enc(key)}/transitions`);
    const list = d?.transitions || [];
    const want = transition.toLowerCase();
    const t = list.find((x) => x.id === transition)
      || list.find((x) => x.name?.toLowerCase() === want)
      || list.find((x) => x.to?.name?.toLowerCase() === want);
    if (!t) throw new UserError(`"${transition}" is not possible for ${key} now. Options: ${list.map((x) => `${x.name} (id ${x.id})`).join(', ') || 'none'}`);
    await http.post(`/rest/api/3/issue/${enc(key)}/transitions`, { transition: { id: t.id } });
    return `${key.toUpperCase()} moved to "${t.to?.name || t.name}". ${browse(key.toUpperCase())}`;
  });
}
