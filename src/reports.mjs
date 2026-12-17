// Jira summaries built from several requests: recent changes (for daily stand-ups) and epic progress.
import { z } from 'zod';
import { adfToText, day } from './format.mjs';
import { UserError, issueKey, projectKey, numericId, limit } from './tool.mjs';
import { stripOrderBy, statusCategory, categoryLabel, round1 } from './jira.mjs';

const enc = encodeURIComponent;
const MAX_EPIC_CHILDREN = 500;
const NO_PARENT = { showParent: false }; // children of an epic all share the same parent

/** Default look-back: since the same time on the previous working day (Monday looks back to Friday). */
export function defaultHours(now = new Date()) {
  const dow = now.getDay(); // 0 = Sunday
  return dow === 1 ? 72 : dow === 0 ? 48 : 24;
}

const short = (s, n = 80) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
/** "12-17 14:02" in the Jira user's own time zone (Jira timestamps carry their offset). */
const when = (ts) => (ts ? `${String(ts).slice(5, 10)} ${String(ts).slice(11, 16)}` : '');

const SKIP_FIELDS = new Set(['rank', 'worklogid', 'timespent', 'timeestimate', 'timeoriginalestimate', 'remoteissuelink', 'environment']);

/** Describe one changelog item in a few words, or null to skip it. */
export function describeChange(item) {
  const field = String(item.field || '');
  const f = field.toLowerCase();
  const from = item.fromString ?? item.from ?? '';
  const to = item.toString ?? item.to ?? '';
  if (SKIP_FIELDS.has(f)) return null;
  if (f === 'status') return { kind: 'status', text: `status ${short(from) || '-'} → ${short(to) || '-'}` };
  if (f === 'assignee') return { kind: 'assignee', text: `assignee ${short(from) || 'unassigned'} → ${short(to) || 'unassigned'}` };
  if (f === 'flagged') return to ? { kind: 'flagged', text: `FLAGGED (${short(to)})` } : { kind: 'unflagged', text: 'flag removed' };
  if (f === 'sprint') return { kind: 'sprint', text: `sprint ${short(from) || '-'} → ${short(to) || '-'}` };
  if (f === 'description') return { kind: 'edit', text: 'description edited' };
  if (f === 'summary') return { kind: 'edit', text: `title changed to "${short(to)}"` };
  if (f === 'comment') return null; // comments are listed from the comment field instead
  if (f === 'attachment') return to ? { kind: 'edit', text: 'attachment added' } : null;
  if (f === 'link') return { kind: 'edit', text: `link: ${short(to || from)}` };
  return { kind: 'edit', text: `${field} ${short(from) || '-'} → ${short(to) || '-'}` };
}

export function registerReportTools(tool, http, config, jira) {
  const { browse, storyPointFields, shortLine, summarize, searchAll, board, boardScopeJql, LIST_FIELDS } = jira;

  tool('jira_recent_changes', {
    title: 'What changed recently',
    description: 'What happened recently, for a daily stand-up: status changes, new and re-assigned issues, flags, sprint moves and new comments, '
      + 'with who and when. Scope: the active sprint(s) of a board, a project, or any JQL. '
      + 'Default period: since the previous working day (on Mondays since Friday).',
    input: {
      board_id: numericId('Board id: a Scrum board\'s active sprint(s), or all issues of a Kanban board').optional(),
      project_key: projectKey.optional().describe('Or: a whole project'),
      jql: z.string().trim().max(2000).optional().describe('Or: any JQL scope, e.g. `assignee = currentUser()`'),
      hours: z.coerce.number().int().min(1).max(336).optional().describe('Look back this many hours (default: since the previous working day)'),
      max_issues: limit(40, 100),
    },
  }, async ({ board_id, project_key, jql, hours, max_issues }) => {
    let scope;
    let scopeLabel;
    if (jql) {
      scope = `(${stripOrderBy(jql)})`;
      scopeLabel = jql;
    } else if (board_id) {
      const b = await board(board_id);
      const active = b?.type === 'scrum'
        ? (await http.get(`/rest/agile/1.0/board/${enc(board_id)}/sprint`, { state: 'active', maxResults: 10 }))?.values || []
        : [];
      if (active.length) {
        scope = `sprint in (${active.map((s) => Number(s.id)).join(', ')})`;
        scopeLabel = `active sprint ${active.map((s) => s.name).join(', ')}`;
      } else {
        // Kanban board, or a Scrum board between sprints: everything on the board.
        scope = await boardScopeJql(board_id);
        scopeLabel = `board ${b?.name || board_id}${b?.type === 'scrum' ? ' (no active sprint)' : ''}`;
      }
    } else if (project_key) {
      scope = `project = ${project_key.toUpperCase()}`;
      scopeLabel = `project ${project_key.toUpperCase()}`;
    } else {
      throw new UserError('Tell me where to look: give board_id, project_key or jql.');
    }

    const hrs = hours ?? defaultHours();
    const since = Date.now() - hrs * 3600 * 1000;
    const isNew = (ts) => ts && Date.parse(ts) >= since;
    const { issues, truncated } = await searchAll(`${scope} AND updated >= "-${hrs}h" ORDER BY updated DESC`,
      ['summary', 'status', 'assignee', 'reporter', 'created', 'comment'], { max: max_issues, expand: 'changelog' });

    const counts = { created: 0, done: 0, flagged: 0, unflagged: 0, comments: 0, assigned: 0, status: 0 };
    const blocks = [];
    const quiet = [];
    for (const issue of issues) {
      const f = issue.fields || {};
      const events = [];
      if (isNew(f.created)) {
        events.push({ at: f.created, who: f.reporter?.displayName, text: 'created' });
        counts.created++;
      }
      for (const h of issue.changelog?.histories || []) {
        if (!isNew(h.created)) continue;
        for (const item of h.items || []) {
          const c = describeChange(item);
          if (!c) continue;
          events.push({ at: h.created, who: h.author?.displayName, text: c.text });
          if (c.kind === 'status') counts.status++;
          if (c.kind === 'flagged') counts.flagged++;
          if (c.kind === 'unflagged') counts.unflagged++;
          if (c.kind === 'assignee') counts.assigned++;
        }
      }
      for (const cm of f.comment?.comments || []) {
        if (!isNew(cm.created)) continue;
        events.push({ at: cm.created, who: cm.author?.displayName, text: `comment: "${short(adfToText(cm.body), 160)}"` });
        counts.comments++;
      }
      if (!events.length) { quiet.push(issue.key); continue; }
      const cat = statusCategory(f);
      if (cat === 'done' && events.some((e) => e.text.startsWith('status '))) counts.done++;
      events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      blocks.push([
        `- **${issue.key}** [${f.status?.name || '?'}] ${f.summary || ''} (${f.assignee?.displayName || 'unassigned'})`,
        ...events.map((e) => `  - ${when(e.at)} ${e.who || '?'}: ${e.text}`),
      ].join('\n'));
    }

    if (!blocks.length && !quiet.length) return `No changes in ${scopeLabel} in the last ${hrs} hours.`;
    return [
      `# Changes in the last ${hrs} h - ${scopeLabel}`,
      `${blocks.length} issue(s) with changes: ${counts.created} new, ${counts.status} status change(s) (${counts.done} now done), `
        + `${counts.assigned} assignment(s), ${counts.flagged} flagged, ${counts.unflagged} unflagged, ${counts.comments} comment(s).`,
      '',
      ...blocks,
      quiet.length ? `\nAlso updated, without visible changes (e.g. re-ranked): ${quiet.join(', ')}` : '',
      truncated ? `\n(Only the ${issues.length} most recently updated issues are included; raise max_issues to see more.)` : '',
      '\nTimes are in your Jira time zone.',
    ].join('\n');
  });

  tool('jira_epic_progress', {
    title: 'Epic progress',
    description: 'Progress of an epic (or any parent issue): its child issues by to do / in progress / done with story points and percentages, '
      + 'and the list of unfinished work.',
    input: { key: issueKey.describe('Epic key, e.g. ABC-12') },
  }, async ({ key }) => {
    const K = key.toUpperCase();
    const spFields = await storyPointFields();
    const epic = await http.get(`/rest/api/3/issue/${enc(K)}`, { fields: ['summary', 'status', 'issuetype', 'duedate', 'fixVersions', 'assignee'] });
    const ef = epic.fields || {};
    // K is validated by the issueKey schema (letters, digits, _ and -), so it is safe inside JQL.
    const { issues, truncated } = await searchAll(`parent = ${K} ORDER BY Rank ASC`, [...LIST_FIELDS, ...spFields], { max: MAX_EPIC_CHILDREN });
    const head = [
      `# ${epic.key}: ${ef.summary || ''}`,
      `${ef.issuetype?.name || 'Issue'} | Status: ${ef.status?.name || '-'} | Owner: ${ef.assignee?.displayName || '-'}`
        + `${ef.duedate ? ` | Due: ${day(ef.duedate)}` : ''}${ef.fixVersions?.length ? ` | Fix versions: ${ef.fixVersions.map((v) => v.name).join(', ')}` : ''}`,
      browse(epic.key),
    ];
    if (!issues.length) return [...head, '', 'No child issues found.'].join('\n');

    const s = summarize(issues, spFields);
    const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '-');
    const done = s.byCategory.done;
    const group = (cat) => issues.filter((i) => statusCategory(i.fields) === cat);
    const doneList = group('done');
    return [
      ...head,
      '',
      `## Progress: ${done.n} of ${s.n} issues done (${pct(done.n, s.n)})`
        + `${spFields.length ? `, ${round1(done.sp)} of ${round1(s.sp)} story points (${pct(done.sp, s.sp)})` : ''}`,
      ...['done', 'indeterminate', 'new'].map((k) => `- ${categoryLabel(k)}: ${s.byCategory[k].n}${spFields.length ? `, ${round1(s.byCategory[k].sp)} SP` : ''}`),
      ...(s.unestimated && spFields.length ? [`- ${s.unestimated} issue(s) without an estimate (story point % may be misleading)`] : []),
      ...(truncated ? [`- Only the first ${issues.length} children were counted.`] : []),
      '', `## In progress (${group('indeterminate').length})`, ...group('indeterminate').map((i) => shortLine(i, spFields, '-', NO_PARENT)),
      '', `## To do, in rank order (${group('new').length})`, ...group('new').map((i) => shortLine(i, spFields, '-', NO_PARENT)),
      '', `## Done (${doneList.length})`,
      ...(doneList.length <= 30 ? doneList.map((i) => shortLine(i, spFields, '-', NO_PARENT)) : [`(${doneList.length} done issues not listed)`]),
    ].join('\n');
  });
}
