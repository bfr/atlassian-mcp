import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adfToText, adfEditableAsText, markdownToAdf, markdownToStorage, clip } from '../src/format.mjs';
import { loadConfig, parseBaseUrl } from '../src/config.mjs';
import { cqlString } from '../src/confluence.mjs';
import { issueKey, numericId } from '../src/tool.mjs';
import { defaultHours, describeChange } from '../src/reports.mjs';
import { jqlString, stripOrderBy } from '../src/jira.mjs';

test('recent-changes helpers', () => {
  assert.equal(defaultHours(new Date('2026-12-14T09:00:00')), 72); // Monday
  assert.equal(defaultHours(new Date('2026-12-15T09:00:00')), 24);
  assert.equal(defaultHours(new Date('2026-12-20T09:00:00')), 48); // Sunday
  assert.equal(describeChange({ field: 'Rank' }), null);
  assert.equal(describeChange({ field: 'Flagged', toString: '' }).kind, 'unflagged');
  assert.equal(describeChange({ field: 'description', toString: 'secret' }).text, 'description edited');
  assert.equal(describeChange({ field: 'Story point estimate', fromString: '1', toString: '3' }).text, 'Story point estimate 1 → 3');
});

test('JQL helpers', () => {
  assert.equal(jqlString('a "b" \\'), '"a \\"b\\" \\\\"');
  assert.equal(stripOrderBy('project = A ORDER BY rank'), 'project = A');
  assert.equal(stripOrderBy('summary ~ "order"'), 'summary ~ "order"');
});

test('adfToText handles common nodes', () => {
  const doc = {
    type: 'doc', version: 1, content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Goal' }] },
      { type: 'paragraph', content: [
        { type: 'text', text: 'See ' },
        { type: 'text', text: 'docs', marks: [{ type: 'link', attrs: { href: 'https://x.fi' } }] },
        { type: 'hardBreak' },
        { type: 'mention', attrs: { text: '@Maija' } },
        { type: 'text', text: ' ' }, { type: 'text', text: 'code', marks: [{ type: 'code' }] },
      ] },
      { type: 'bulletList', content: [
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] },
          { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'nested' }] }] }] }] },
      ] },
      { type: 'orderedList', attrs: { order: 3 }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'three' }] }] }] },
      { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'x()' }] },
      { type: 'table', content: [
        { type: 'tableRow', content: [{ type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }] }] },
        { type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '1|2' }] }] }] },
      ] },
      { type: 'taskList', content: [{ type: 'taskItem', attrs: { state: 'DONE' }, content: [{ type: 'text', text: 'done' }] }] },
      { type: 'mediaSingle', content: [{ type: 'media' }] },
      { type: 'extension', attrs: { extensionKey: 'jira' } },
      { type: 'somethingNew', content: [{ type: 'text', text: 'kept' }] },
    ],
  };
  assert.equal(adfToText(doc), [
    '## Goal',
    'See [docs](https://x.fi)\n@Maija `code`',
    '- one\n  - nested',
    '3. three',
    '```js\nx()\n```',
    '| A |\n| --- |\n| 1\\|2 |',
    '- [x] done',
    '[attachment]',
    '[jira]',
    'kept',
  ].join('\n\n'));
});

test('adfToText accepts JSON strings, plain strings and null', () => {
  assert.equal(adfToText(null), '');
  assert.equal(adfToText('plain'), 'plain');
  assert.equal(adfToText(JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] })), 'hi');
});

test('markdown subset converts to ADF and to escaped storage XHTML', () => {
  const md = '# Title\n\nHello <b>x</b>\nline 2\n\n- a\n- b\n\n1. one\n\n```\n<script>\n```';
  const adf = markdownToAdf(md);
  assert.deepEqual(adf.content.map((b) => b.type), ['heading', 'paragraph', 'bulletList', 'orderedList', 'codeBlock']);
  assert.equal(adf.content[1].content[1].type, 'hardBreak');
  const html = markdownToStorage(md);
  assert.equal(html, '<h1>Title</h1><p>Hello &lt;b&gt;x&lt;/b&gt;<br />line 2</p><ul><li>a</li><li>b</li></ul><ol><li>one</li></ol><pre>&lt;script&gt;</pre>');
  assert.match(markdownToStorage('<ac:structured-macro ac:name="html">'), /^<p>&lt;ac:structured-macro/);
  assert.deepEqual(markdownToAdf('').content, [{ type: 'paragraph', content: [] }]);
});

test('clip shortens long text with a note', () => {
  assert.equal(clip('abc', 5), 'abc');
  assert.match(clip('abcdefgh', 3), /^abc\n\n\[\.\.\. cut: 5 more/);
});

test('cqlString escapes quotes and backslashes', () => {
  assert.equal(cqlString('a "b" \\c'), '"a \\"b\\" \\\\c"');
});

test('ID validation', () => {
  assert.ok(issueKey.safeParse('ABC-123').success);
  assert.ok(issueKey.safeParse('ab2_X-1').success);
  for (const bad of ['../x', 'ABC-1/comment', 'ABC', '1ABC-2', 'ABC-1?x=1']) assert.ok(!issueKey.safeParse(bad).success, bad);
  const id = numericId('id');
  assert.equal(id.parse(123), '123');
  assert.ok(!id.safeParse('12/../3').success);
});

test('config: https Atlassian hosts only, Confluence derived from site', () => {
  const c = loadConfig({ ATLASSIAN_EMAIL: 'a@example.com', ATLASSIAN_TOKEN: 't', JIRA_DOMAIN: 'https://example.atlassian.net/' });
  assert.equal(c.ok, true);
  assert.equal(c.jiraBase, 'https://example.atlassian.net');
  assert.equal(c.confluenceBase, 'https://example.atlassian.net/wiki');
  assert.equal(c.allowWrite, false);

  assert.match(parseBaseUrl('http://x.atlassian.net', 'X').error, /https/);
  assert.match(parseBaseUrl('https://evil.example.com', 'X').error, /not an \*\.atlassian\.net/);
  assert.match(parseBaseUrl('https://u:p@x.atlassian.net', 'X').error, /user name/);
  assert.match(parseBaseUrl('https://x.atlassian.net.evil.com', 'X').error, /not an/);
  assert.equal(parseBaseUrl('https://jira.example.com', 'X', ['jira.example.com']).value, 'https://jira.example.com');

  const bad = loadConfig({ JIRA_STORY_POINTS_FIELD: 'x', ALLOW_WRITE_TOOLS: 'true' });
  assert.equal(bad.ok, false);
  assert.equal(bad.allowWrite, true);
  assert.ok(bad.problems.some((p) => p.includes('ATLASSIAN_TOKEN')));
  assert.ok(bad.problems.some((p) => p.includes('JIRA_STORY_POINTS_FIELD')));
});

test('markdownToAdf turns inline Markdown into marks, and adfToText output converts back unchanged', () => {
  const p = markdownToAdf('Use **bold _both_** and `x_y` or ~~old~~, see [docs](https://example.com/a) and https://example.com/b. snake_case stays.').content[0].content;
  assert.deepEqual(p.map((n) => [n.text, (n.marks || []).map((m) => m.type).join('+')]), [
    ['Use ', ''], ['bold ', 'strong'], ['both', 'strong+em'], [' and ', ''], ['x_y', 'code'], [' or ', ''], ['old', 'strike'],
    [', see ', ''], ['docs', 'link'], [' and ', ''], ['https://example.com/b', 'link'], ['. snake_case stays.', ''],
  ]);
  const doc = { type: 'doc', version: 1, content: [
    { type: 'heading', attrs: { level: 2, localId: 'h1' }, content: [{ type: 'text', text: 'Goal ' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Do ' }, { type: 'text', text: 'this', marks: [{ type: 'em' }, { type: 'strong' }] }, { type: 'hardBreak' }, { type: 'hardBreak' }, { type: 'text', text: 'Then that' }] },
    { type: 'paragraph', content: [] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a', marks: [{ type: 'link', attrs: { href: 'https://e.com' } }] }] }] }] },
    { type: 'orderedList', attrs: { order: 1 }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] }] },
    { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'let **a** = 1' }] },
  ] };
  assert.equal(adfEditableAsText(doc), true);
  assert.equal(adfEditableAsText(null), true);
});

test('adfEditableAsText refuses descriptions that would lose something', () => {
  const doc = (...content) => ({ type: 'doc', version: 1, content });
  const para = (...content) => ({ type: 'paragraph', content });
  assert.equal(adfEditableAsText(doc(para({ type: 'mention', attrs: { id: '1', text: '@Maija' } }))), false);
  assert.equal(adfEditableAsText(doc({ type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'x' } }] })), false);
  assert.equal(adfEditableAsText(doc(para({ type: 'text', text: 'red', marks: [{ type: 'textColor', attrs: { color: '#f00' } }] }))), false);
  assert.equal(adfEditableAsText(doc(para({ type: 'text', text: 'a ' }), para({ type: 'inlineCard', attrs: { url: 'https://figma.com/x' } }))), false);
  assert.equal(adfEditableAsText(doc(para({ type: 'text', text: '1. looks like a list' }))), false);
  assert.equal(adfEditableAsText(doc({ type: 'bulletList', content: [{ type: 'listItem', content: [para({ type: 'text', text: 'a' }),
    { type: 'bulletList', content: [{ type: 'listItem', content: [para({ type: 'text', text: 'nested' })] }] }] }] })), false);
  assert.equal(adfEditableAsText('plain string'), false);
});
