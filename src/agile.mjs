// Jira Software (Agile API 1.0): boards, sprints, backlog and velocity.
import { z } from 'zod';
import { day } from './format.mjs';
import { UserError, projectKey, numericId, limit } from './tool.mjs';
import { jqlString, stripOrderBy, categoryLabel, round1 } from './jira.mjs';
import { AtlassianError } from './http.mjs';

const enc = encodeURIComponent;
const MAX_SPRINT_ISSUES = 500;

export function registerAgileTools(tool, http, config, jira) {
  const { storyPointFields, issueLine, shortLine, summarize, agileIssues, searchAll, board, boardScopeJql, LIST_FIELDS } = jira;

  /** "12 issues, 30 SP (5 unestimated)" */
  const totals = (s, spFields) => `${s.n} issue(s)${spFields.length ? `, ${round1(s.sp)} SP${s.unestimated ? ` (${s.unestimated} without estimate)` : ''}` : ''}`;

  tool('jira_list_boards', {
    title: 'List Jira boards',
    description: 'List Scrum/Kanban boards, optionally for one project or by name. Use the board id with the sprint and backlog tools.',
    input: {
      project_key: projectKey.optional(),
      name: z.string().trim().max(200).optional().describe('Part of the board name'),
      max_results: limit(50, 50),
    },
  }, async ({ project_key, name, max_results }) => {
    const d = await http.get('/rest/agile/1.0/board', { projectKeyOrId: project_key, name, maxResults: max_results });
    const vals = d?.values || [];
    const boards = vals.map((b) => ({ id: b.id, name: b.name, type: b.type, projectKey: b.location?.projectKey || null, projectName: b.location?.projectName || null }));
    if (!vals.length) return { text: 'No boards found.', data: { boards } };
    return {
      text: [`${vals.length} board(s):`, ...boards.map((b) => `- id ${b.id}: ${b.name} (${b.type}${b.projectKey ? `, project ${b.projectKey}` : ''})`)].join('\n'),
      data: { boards },
    };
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
    description: 'Overview of one sprint: dates, goal, progress (to do / in progress / done) with story points, counts by status, and the issue list.',
    input: { sprint_id: numericId('Sprint id (from jira_list_sprints)') },
  }, async ({ sprint_id }) => {
    const spFields = await storyPointFields();
    const sprint = await http.get(`/rest/agile/1.0/sprint/${enc(sprint_id)}`);
    const { issues, total } = await agileIssues(`/rest/agile/1.0/sprint/${enc(sprint_id)}/issue`, { fields: [...LIST_FIELDS, ...spFields] }, MAX_SPRINT_ISSUES);
    const s = summarize(issues, spFields);
    const pct = (part, whole) => (whole ? ` (${Math.round((100 * part) / whole)}%)` : '');
    return [
      `# ${sprint.name} [${sprint.state}]`,
      `${day(sprint.startDate)} -> ${day(sprint.endDate)}${sprint.completeDate ? ` (completed ${day(sprint.completeDate)})` : ''}`,
      sprint.goal ? `Goal: ${sprint.goal}` : 'Goal: -',
      '',
      `## Summary: ${totals(s, spFields)}`,
      ...['done', 'indeterminate', 'new'].map((k) => {
        const c = s.byCategory[k];
        return `- ${categoryLabel(k)}: ${c.n} issue(s)${pct(c.n, s.n)}${spFields.length ? `, ${round1(c.sp)} SP${pct(c.sp, s.sp)}` : ''}`;
      }),
      '', 'By status:',
      ...[...s.byStatus].map(([name, e]) => `- ${name}: ${e.n}${spFields.length ? `, ${round1(e.sp)} SP` : ''}`),
      total > issues.length ? `\n(Showing the first ${issues.length} of ${total} issues.)` : '',
      '', '## Issues', ...issues.map((i) => issueLine(i, spFields)),
    ].join('\n');
  });

  tool('jira_get_backlog', {
    title: 'Backlog in ranked order',
    description: 'The ranked backlog of a Scrum board (or a Kanban board with a backlog), exactly in Jira\'s priority order: '
      + 'future sprints first (optional), then the backlog. Can be limited to one label (e.g. "Refinement") or extra JQL.',
    input: {
      board_id: numericId('Board id (from jira_list_boards)'),
      label: z.string().trim().regex(/^\S{1,255}$/, 'One label, without spaces').optional().describe('Only issues with this label'),
      jql: z.string().trim().max(2000).optional().describe('Extra JQL filter, e.g. `issuetype = Bug` (optional)'),
      include_future_sprints: z.boolean().default(true).describe('Also list issues already planned into future sprints (default true)'),
      include_done: z.boolean().default(false).describe('Also list finished issues (default false)'),
      max_results: limit(50, 200),
    },
  }, async ({ board_id, label, jql, include_future_sprints, include_done, max_results }) => {
    const spFields = await storyPointFields();
    const fields = [...LIST_FIELDS, ...spFields];
    const filter = [!include_done && 'statusCategory != Done', label && `labels = ${jqlString(label)}`, jql && `(${stripOrderBy(jql)})`]
      .filter(Boolean).join(' AND ') || undefined;
    const out = [];
    let left = max_results;
    let rank = 0;

    // Only Scrum boards have sprints; for Kanban boards go straight to the backlog.
    const b = await board(board_id);
    if (include_future_sprints && b?.type === 'scrum') {
      const sprints = (await http.get(`/rest/agile/1.0/board/${enc(board_id)}/sprint`, { state: 'future', maxResults: 10 }))?.values || [];
      for (const sp of sprints) {
        if (left <= 0) break;
        const { issues, total } = await agileIssues(`/rest/agile/1.0/sprint/${enc(sp.id)}/issue`, { fields, jql: filter }, left);
        left -= issues.length;
        const s = summarize(issues, spFields);
        out.push(`## Future sprint: ${sp.name} (id ${sp.id}${sp.startDate ? `, starts ${day(sp.startDate)}` : ''}) - ${totals(s, spFields)}${total > issues.length ? `, showing ${issues.length} of ${total}` : ''}`);
        out.push(...(issues.length ? issues.map((i) => shortLine(i, spFields, `${++rank}.`)) : ['(no issues)']), '');
      }
    }

    if (left > 0) {
      let section = 'Backlog';
      let result;
      try {
        result = await agileIssues(`/rest/agile/1.0/board/${enc(board_id)}/backlog`, { fields, jql: filter }, left);
      } catch (e) {
        // Kanban boards without a backlog column: list the board's own issues in rank order instead.
        if (!(e instanceof AtlassianError && e.status === 400 && b?.type !== 'scrum')) throw e;
        const scope = [await boardScopeJql(board_id), filter].filter(Boolean).join(' AND ');
        const r = await searchAll(`${scope} ORDER BY Rank ASC`, fields, { max: left });
        result = { issues: r.issues, total: r.truncated ? r.issues.length + 1 : r.issues.length };
        section = 'Board issues (this Kanban board has no separate backlog)';
      }
      const { issues, total } = result;
      const s = summarize(issues, spFields);
      out.push(`## ${section} - ${totals(s, spFields)}${total > issues.length ? ' shown; there are more (raise max_results to see them)' : ''}`);
      out.push(...(issues.length ? issues.map((i) => shortLine(i, spFields, `${++rank}.`)) : ['(empty)']));
    } else {
      out.push('(max_results reached before the backlog; raise it or set include_future_sprints=false)');
    }
    const head = `Board ${board_id}${b?.name ? ` (${b.name}, ${b.type})` : ''}${label ? `, label "${label}"` : ''}${jql ? `, filter: ${jql}` : ''}. Numbers = rank order (top = highest priority).`;
    return [head, '', ...out].join('\n');
  });

  tool('jira_sprint_history', {
    title: 'Velocity and sprint history',
    description: 'Committed vs. completed story points for the last closed sprints of a Scrum board (the same numbers as Jira\'s Velocity Chart), '
      + 'with averages and a suggested commitment for the next sprint.',
    input: {
      board_id: numericId('Scrum board id (from jira_list_boards)'),
      sprints: z.coerce.number().int().min(1).max(12).default(6).describe('How many recent closed sprints (1-12, default 6)'),
    },
  }, async ({ board_id, sprints }) => {
    // Jira's own Velocity Chart data. This endpoint is not part of the documented API (it's what the Jira UI uses),
    // so failures are reported plainly instead of guessing numbers.
    let v;
    try {
      v = await http.get('/rest/greenhopper/1.0/rapid/charts/velocity', { rapidViewId: board_id });
    } catch (e) {
      if (e instanceof AtlassianError && (e.status === 404 || e.status === 400)) {
        throw new UserError(`No velocity data for board ${board_id}: it works only for Scrum boards with closed sprints.`);
      }
      throw e;
    }
    const entries = v?.velocityStatEntries || {};
    const closed = (v?.sprints || []).filter((s) => String(s.state).toUpperCase() === 'CLOSED' && entries[s.id]).slice(0, sprints);
    if (!closed.length) return `Board ${board_id} has no closed sprints with velocity data yet.`;

    const details = await Promise.all(closed.map((s) => http.get(`/rest/agile/1.0/sprint/${enc(s.id)}`).catch(() => null)));
    const rows = closed.map((s, i) => {
      const e = entries[s.id];
      const committed = Number(e.estimated?.value) || 0;
      const completed = Number(e.completed?.value) || 0;
      return { name: s.name, d: details[i], committed, completed, rate: committed ? completed / committed : null };
    });

    const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    const last3 = rows.slice(0, 3).map((r) => r.completed);
    const rates = rows.map((r) => r.rate).filter((r) => r != null);
    return [
      `# Sprint history, board ${board_id} (newest first)`,
      '',
      '| Sprint | Dates | Committed | Completed | Completed % |',
      '|---|---|---|---|---|',
      ...rows.map((r) => `| ${r.name} | ${r.d ? `${day(r.d.startDate)} -> ${day(r.d.endDate)}` : '-'} | ${round1(r.committed)} | ${round1(r.completed)} | ${r.rate == null ? '-' : `${Math.round(r.rate * 100)}%`} |`),
      '',
      `Average completed, last ${last3.length}: ${round1(avg(last3))} (range ${round1(Math.min(...last3))}-${round1(Math.max(...last3))})`,
      `Average completed, all ${rows.length}: ${round1(avg(rows.map((r) => r.completed)))}`,
      ...(rates.length ? [`Average completed / committed: ${Math.round(avg(rates) * 100)}%`] : []),
      `Suggested commitment for the next sprint: about ${Math.round(avg(last3))} points (average of the last ${last3.length}), adjusted for absences.`,
      '',
      'Numbers use the board\'s estimation field, as in Jira\'s Velocity Chart. "Committed" = estimate of the issues in the sprint when it started.',
    ].join('\n');
  });
}
