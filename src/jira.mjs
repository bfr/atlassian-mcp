// Jira Cloud tools (REST API v3 + Agile API 1.0).
import { z } from 'zod';
import { adfToText, markdownToAdf, day } from './format.mjs';
import { UserError, issueKey, projectKey, numericId, limit } from './tool.mjs';

const enc = encodeURIComponent;
const MAX_SPRINT_ISSUES = 500;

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

  const LIST_FIELDS = ['summary', 'status', 'issuetype', 'assignee', 'priority', 'parent', 'labels', 'updated'];

  return { browse, storyPointFields, storyPoints, issueLine, LIST_FIELDS };
}

export function registerJiraTools(tool, http, config) {
  const jira = createJira(http, config);
  const { browse, storyPointFields, storyPoints, issueLine, LIST_FIELDS } = jira;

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
      + 'or `text ~ "login" ORDER BY updated DESC`. Returns key, status, summary, type, assignee, priority, story points, parent and link.',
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
    if (!issues.length) return 'No issues match this query.';
    const lines = [`${issues.length} issue(s):`, ...issues.map((i) => issueLine(i, spFields))];
    if (data.nextPageToken && data.isLast === false) {
      lines.push(`\nMore results exist. To get them, call jira_search again with next_page_token="${data.nextPageToken}".`);
    }
    return lines.join('\n');
  });

  tool('jira_get_issue', {
    title: 'Get a Jira issue',
    description: 'Get one Jira issue by key: summary, status, people, dates, story points, parent/epic, description, subtasks, links and latest comments.',
    input: {
      key: issueKey,
      comments: z.coerce.number().int().min(0).max(50).default(5).describe('How many latest comments to include (0-50, default 5)'),
    },
  }, async ({ key, comments }) => {
    const spFields = await storyPointFields();
    const fields = ['summary', 'status', 'issuetype', 'assignee', 'reporter', 'priority', 'parent', 'labels', 'components',
      'fixVersions', 'created', 'updated', 'duedate', 'resolution', 'description', 'subtasks', 'issuelinks', ...spFields];
    const d = await http.get(`/rest/api/3/issue/${enc(key)}`, { fields });
    const f = d.fields || {};
    const sp = storyPoints(f, spFields);
    const out = [
      `# ${d.key}: ${f.summary || ''}`,
      `Link: ${browse(d.key)}`,
      `Type: ${f.issuetype?.name || '-'} | Status: ${f.status?.name || '-'}${f.resolution?.name ? ` (${f.resolution.name})` : ''} | Priority: ${f.priority?.name || '-'}`,
      `Assignee: ${f.assignee?.displayName || 'unassigned'} | Reporter: ${f.reporter?.displayName || '-'}`,
      `Story points: ${sp ?? '-'}`,
      `Parent: ${f.parent ? `${f.parent.key} - ${f.parent.fields?.summary || ''}` : '-'}`,
      `Labels: ${f.labels?.join(', ') || '-'} | Components: ${f.components?.map((c) => c.name).join(', ') || '-'} | Fix versions: ${f.fixVersions?.map((v) => v.name).join(', ') || '-'}`,
      `Created: ${day(f.created)} | Updated: ${day(f.updated)} | Due: ${day(f.duedate)}`,
      '', '## Description', adfToText(f.description) || '(no description)',
    ];
    if (f.subtasks?.length) {
      out.push('', '## Subtasks', ...f.subtasks.map((s) => `- ${s.key} [${s.fields?.status?.name || '?'}] ${s.fields?.summary || ''}`));
    }
    if (f.issuelinks?.length) {
      out.push('', '## Links', ...f.issuelinks.map((l) => {
        const other = l.outwardIssue || l.inwardIssue;
        const rel = l.outwardIssue ? l.type?.outward : l.type?.inward;
        return `- ${rel || 'relates to'} ${other?.key || '?'} [${other?.fields?.status?.name || '?'}] ${other?.fields?.summary || ''}`;
      }));
    }
    if (comments > 0) {
      const c = await http.get(`/rest/api/3/issue/${enc(key)}/comment`, { orderBy: '-created', maxResults: comments });
      const list = c?.comments || [];
      out.push('', `## Latest comments (${list.length} of ${c?.total ?? list.length})`);
      if (!list.length) out.push('(no comments)');
      for (const cm of list) out.push(`**${cm.author?.displayName || '?'}**, ${day(cm.created)}:\n${adfToText(cm.body)}\n`);
    }
    return out.join('\n');
  });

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

  tool('jira_list_boards', {
    title: 'List Jira boards',
    description: 'List Scrum/Kanban boards, optionally for one project or by name. Use the board id with jira_list_sprints.',
    input: {
      project_key: projectKey.optional(),
      name: z.string().trim().max(200).optional().describe('Part of the board name'),
      max_results: limit(50, 50),
    },
  }, async ({ project_key, name, max_results }) => {
    const d = await http.get('/rest/agile/1.0/board', { projectKeyOrId: project_key, name, maxResults: max_results });
    const vals = d?.values || [];
    if (!vals.length) return 'No boards found.';
    return [`${vals.length} board(s):`, ...vals.map((b) => `- id ${b.id}: ${b.name} (${b.type}${b.location?.projectKey ? `, project ${b.location.projectKey}` : ''})`)].join('\n');
  });

  tool('jira_list_sprints', {
    title: 'List sprints of a board',
    description: 'List sprints of a Scrum board with dates and goals. Defaults to active and future sprints.',
    input: {
      board_id: numericId('Board id (from jira_list_boards)'),
      state: z.array(z.enum(['active', 'future', 'closed'])).min(1).default(['active', 'future'])
        .describe('Which sprints: active, future and/or closed'),
      max_results: limit(20, 50),
    },
  }, async ({ board_id, state, max_results }) => {
    // Closed sprints are returned oldest first; fetch the last page so the newest are shown.
    let startAt = 0;
    if (state.includes('closed')) {
      const probe = await http.get(`/rest/agile/1.0/board/${enc(board_id)}/sprint`, { state, maxResults: 1 });
      if (typeof probe?.total === 'number') startAt = Math.max(0, probe.total - max_results);
    }
    const d = await http.get(`/rest/agile/1.0/board/${enc(board_id)}/sprint`, { state, maxResults: max_results, startAt });
    const vals = d?.values || [];
    if (!vals.length) return `No ${state.join('/')} sprints on board ${board_id}.`;
    return [`${vals.length} sprint(s):`, ...vals.map((s) => `- id ${s.id}: ${s.name} [${s.state}] ${day(s.startDate)} -> ${day(s.endDate)}${s.goal ? `\n  Goal: ${s.goal}` : ''}`)].join('\n');
  });

  tool('jira_get_sprint', {
    title: 'Sprint overview',
    description: 'Overview of one sprint: dates, goal, issue counts and story points by status, and the issue list.',
    input: { sprint_id: numericId('Sprint id (from jira_list_sprints)') },
  }, async ({ sprint_id }) => {
    const spFields = await storyPointFields();
    const sprint = await http.get(`/rest/agile/1.0/sprint/${enc(sprint_id)}`);
    const issues = [];
    let total = 0;
    while (issues.length < MAX_SPRINT_ISSUES) {
      const page = await http.get(`/rest/agile/1.0/sprint/${enc(sprint_id)}/issue`, {
        startAt: issues.length, maxResults: 100, fields: [...LIST_FIELDS, ...spFields],
      });
      const got = page?.issues || [];
      total = page?.total ?? got.length;
      issues.push(...got);
      if (!got.length || issues.length >= total) break;
    }
    const byStatus = new Map();
    let spTotal = 0;
    for (const i of issues) {
      const s = i.fields?.status?.name || '?';
      const sp = storyPoints(i.fields, spFields) || 0;
      spTotal += sp;
      const e = byStatus.get(s) || { n: 0, sp: 0 };
      e.n += 1; e.sp += sp;
      byStatus.set(s, e);
    }
    const r = (n) => Math.round(n * 10) / 10;
    return [
      `# ${sprint.name} [${sprint.state}]`,
      `${day(sprint.startDate)} -> ${day(sprint.endDate)}${sprint.completeDate ? ` (completed ${day(sprint.completeDate)})` : ''}`,
      sprint.goal ? `Goal: ${sprint.goal}` : 'Goal: -',
      '',
      `## Summary: ${issues.length} issue(s)${spFields.length ? `, ${r(spTotal)} story points` : ''}`,
      ...[...byStatus].map(([s, e]) => `- ${s}: ${e.n} issue(s)${spFields.length ? `, ${r(e.sp)} SP` : ''}`),
      total > issues.length ? `\n(Showing the first ${issues.length} of ${total} issues.)` : '',
      '', '## Issues', ...issues.map((i) => issueLine(i, spFields)),
    ].join('\n');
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

  return jira;
}
