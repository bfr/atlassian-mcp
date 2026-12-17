// Text conversions:
//  - adfToText: Atlassian Document Format (Jira descriptions/comments, Confluence pages) -> readable Markdown-ish text
//  - markdownToAdf / markdownToStorage: a small Markdown subset (headings, bullet/numbered lists,
//    code blocks, paragraphs; for ADF also **bold**, _italic_, `code`, ~~strike~~ and links) -> Jira ADF or Confluence storage XHTML. Everything else is kept as plain text
//    and HTML-escaped, so model-written text can't inject markup or macros.

// ─────────────── ADF -> text ───────────────

function applyMarks(text, marks = []) {
  let out = text;
  for (const m of marks) {
    if (m.type === 'code') out = `\`${out}\``;
    else if (m.type === 'strong') out = `**${out}**`;
    else if (m.type === 'em') out = `_${out}_`;
    else if (m.type === 'strike') out = `~~${out}~~`;
  }
  const link = marks.find((m) => m.type === 'link');
  if (link?.attrs?.href) out = out === link.attrs.href ? out : `[${out}](${link.attrs.href})`;
  return out;
}

function formatDate(ts) {
  const d = new Date(Number(ts));
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

function inline(nodes = []) {
  return nodes.map(inlineNode).join('');
}

function inlineNode(n) {
  if (!n || typeof n !== 'object') return '';
  const a = n.attrs || {};
  switch (n.type) {
    case 'text': return applyMarks(n.text || '', n.marks);
    case 'hardBreak': return '\n';
    case 'mention': return a.text ? (a.text.startsWith('@') ? a.text : `@${a.text}`) : '@someone';
    case 'emoji': return a.text || a.shortName || '';
    case 'inlineCard': return a.url || '';
    case 'status': return `[${a.text || ''}]`;
    case 'date': return formatDate(a.timestamp);
    case 'mediaInline': return '[attachment]';
    case 'inlineExtension': return `[${a.extensionKey || 'macro'}]`;
    case 'placeholder': return '';
    default: return n.content ? inline(n.content) : (n.text || '');
  }
}

const indentLines = (text, prefix) => text.split('\n').map((l) => (l ? prefix + l : l)).join('\n');

function listItem(item, marker) {
  const blocks = (item.content || []).map(block).filter((b) => b !== '');
  if (!blocks.length) return marker.trimEnd();
  const pad = ' '.repeat(marker.length);
  const [first, ...rest] = blocks;
  const head = marker + indentLines(first, pad).slice(pad.length);
  return [head, ...rest.map((b) => indentLines(b, pad))].join('\n');
}

function cellText(cell) {
  return (cell.content || []).map(block).join(' ').replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim();
}

function block(n) {
  if (!n || typeof n !== 'object') return '';
  const a = n.attrs || {};
  const kids = n.content || [];
  switch (n.type) {
    case 'doc':
    case 'panel':
    case 'layoutSection':
    case 'layoutColumn':
    case 'bodiedExtension':
      return kids.map(block).filter((b) => b !== '').join('\n\n');
    case 'paragraph': return inline(kids);
    case 'heading': return `${'#'.repeat(Math.min(Math.max(a.level || 1, 1), 6))} ${inline(kids)}`;
    case 'bulletList': return kids.map((li) => listItem(li, '- ')).join('\n');
    case 'orderedList': {
      const start = Number(a.order) || 1;
      return kids.map((li, i) => listItem(li, `${start + i}. `)).join('\n');
    }
    case 'taskList': return kids.map((t) => (t.type === 'taskItem' ? `- [${t.attrs?.state === 'DONE' ? 'x' : ' '}] ${inline(t.content)}` : block(t))).join('\n');
    case 'decisionList': return kids.map((d) => `- Decision: ${inline(d.content)}`).join('\n');
    case 'codeBlock': return `\`\`\`${a.language || ''}\n${kids.map((k) => k.text || '').join('')}\n\`\`\``;
    case 'blockquote': return indentLines(kids.map(block).join('\n\n'), '> ');
    case 'rule': return '---';
    case 'expand':
    case 'nestedExpand': return [a.title ? `**${a.title}**` : '', ...kids.map(block)].filter(Boolean).join('\n\n');
    case 'table': {
      const rows = kids.filter((r) => r.type === 'tableRow');
      if (!rows.length) return '';
      const lines = rows.map((r) => `| ${(r.content || []).map(cellText).join(' | ')} |`);
      const isHeader = (rows[0].content || []).every((c) => c.type === 'tableHeader');
      if (isHeader) lines.splice(1, 0, `|${(rows[0].content || []).map(() => ' --- |').join('')}`);
      return lines.join('\n');
    }
    case 'mediaSingle':
    case 'mediaGroup':
    case 'media': return '[attachment]';
    case 'blockCard':
    case 'embedCard': return a.url || '';
    case 'extension': return `[${a.extensionKey || 'macro'}]`;
    default:
      if (!kids.length) return inlineNode(n);
      // Unknown container: inline children if they look inline, otherwise blocks.
      return kids.every((k) => ['text', 'hardBreak', 'mention', 'emoji', 'inlineCard', 'status', 'date'].includes(k.type))
        ? inline(kids)
        : kids.map(block).filter((b) => b !== '').join('\n\n');
  }
}

/** Convert ADF (object or JSON string) to readable text. Plain strings are returned as is. */
export function adfToText(doc) {
  if (doc == null) return '';
  let d = doc;
  if (typeof d === 'string') {
    const t = d.trim();
    if (!t.startsWith('{')) return d;
    try { d = JSON.parse(t); } catch { return d; }
  }
  return block(d).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ─────────────── Markdown subset -> blocks ───────────────

/** Parse a small, predictable Markdown subset into blocks. */
export function parseMarkdownLite(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let para = [];
  const flushPara = () => { if (para.length) { blocks.push({ type: 'paragraph', lines: para }); para = []; } };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```\s*([\w+-]*)\s*$/);
    if (fence) {
      flushPara();
      const code = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) code.push(lines[i]);
      blocks.push({ type: 'code', language: fence[1] || '', text: code.join('\n') });
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) { flushPara(); blocks.push({ type: 'heading', level: heading[1].length, text: heading[2].trim() }); continue; }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || numbered) {
      flushPara();
      const ordered = !!numbered;
      const last = blocks[blocks.length - 1];
      const item = (bullet || numbered)[1];
      if (last?.type === 'list' && last.ordered === ordered) last.items.push(item);
      else blocks.push({ type: 'list', ordered, items: [item] });
      continue;
    }
    if (!line.trim()) { flushPara(); continue; }
    para.push(line);
  }
  flushPara();
  return blocks;
}

// ─────────────── blocks -> ADF (Jira) ───────────────

const adfText = (text) => (text ? [{ type: 'text', text }] : []);

// Inline Markdown -> ADF text nodes with marks: **bold**, _italic_, `code`, ~~strike~~, [text](https://…) and bare
// https:// links. These are exactly the forms adfToText writes, so simple descriptions survive text -> ADF unchanged.
const INLINE = [
  { re: /`([^`\n]+)`/, mark: () => ({ type: 'code' }), plain: true },
  { re: /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/, mark: (m) => ({ type: 'link', attrs: { href: m[2] } }) },
  { re: /\*\*(?=\S)([^\n]*?\S)\*\*/, mark: () => ({ type: 'strong' }) },
  { re: /~~(?=\S)([^\n]*?\S)~~/, mark: () => ({ type: 'strike' }) },
  { re: /(?<![\p{L}\p{N}_])_(?=\S)([^\n]*?\S)_(?![\p{L}\p{N}_])/u, mark: () => ({ type: 'em' }) },
  { re: /https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"]/, mark: (m) => ({ type: 'link', attrs: { href: m[0] } }), whole: true },
];

function inlineAdf(text, marks = []) {
  const out = [];
  const push = (t, ms) => { if (t) out.push(ms.length ? { type: 'text', text: t, marks: ms } : { type: 'text', text: t }); };
  let rest = String(text ?? '');
  while (rest) {
    let best = null;
    for (const p of INLINE) {
      const m = p.re.exec(rest);
      if (m && (!best || m.index < best.m.index)) best = { p, m };
    }
    if (!best) { push(rest, marks); break; }
    const { p, m } = best;
    push(rest.slice(0, m.index), marks);
    const ms = [...marks, p.mark(m)];
    if (p.plain || p.whole) push(p.whole ? m[0] : m[1], ms);
    else out.push(...inlineAdf(m[1], ms));
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}

function adfLines(lines) {
  const content = [];
  lines.forEach((l, i) => {
    if (i > 0) content.push({ type: 'hardBreak' });
    content.push(...inlineAdf(l));
  });
  return content;
}

export function markdownToAdf(text) {
  const content = parseMarkdownLite(text).map((b) => {
    switch (b.type) {
      case 'heading': return { type: 'heading', attrs: { level: b.level }, content: inlineAdf(b.text) };
      case 'code': return { type: 'codeBlock', attrs: b.language ? { language: b.language } : {}, content: adfText(b.text) };
      case 'list': return {
        type: b.ordered ? 'orderedList' : 'bulletList',
        content: b.items.map((it) => ({ type: 'listItem', content: [{ type: 'paragraph', content: inlineAdf(it) }] })),
      };
      default: return { type: 'paragraph', content: adfLines(b.lines) };
    }
  });
  return { type: 'doc', version: 1, content: content.length ? content : [{ type: 'paragraph', content: [] }] };
}

/** ADF for comparing: no localIds, empty attrs or empty paragraphs; marks sorted; neighbouring text with the same marks joined. */
function canonicalAdf(n) {
  if (!n || typeof n !== 'object') return n;
  const out = { type: n.type };
  const attrs = { ...(n.attrs || {}) };
  delete attrs.localId;
  if (n.type === 'orderedList' && Number(attrs.order) === 1) delete attrs.order;
  if (Object.keys(attrs).length) out.attrs = attrs;
  if (n.type === 'text') {
    out.text = n.text || '';
    const marks = (n.marks || []).map((m) => JSON.stringify(m)).sort();
    if (marks.length) out.marks = marks;
    return out;
  }
  let kids = [];
  for (const k of (n.content || []).map(canonicalAdf).flatMap(splitParagraph)) {
    if (k?.type === 'paragraph' && !k.content.length && n.type !== 'listItem') continue;
    const prev = kids[kids.length - 1];
    if (k?.type === 'text' && prev?.type === 'text' && JSON.stringify(prev.marks) === JSON.stringify(k.marks)) prev.text += k.text;
    else kids.push(k);
  }
  if (n.type === 'paragraph' || n.type === 'heading') kids = trimInline(kids);
  out.content = kids;
  return out;
}

// Whitespace that doesn't show: spaces and line breaks at the start or end of a paragraph or heading.
function trimInline(kids) {
  while (kids[0]?.type === 'hardBreak') kids.shift();
  while (kids.at(-1)?.type === 'hardBreak') kids.pop();
  if (kids[0]?.type === 'text') kids[0].text = kids[0].text.replace(/^\s+/, '');
  if (kids.at(-1)?.type === 'text') kids.at(-1).text = kids.at(-1).text.replace(/\s+$/, '');
  kids.forEach((k, i) => {
    if (k.type !== 'text') return;
    if (kids[i + 1]?.type === 'hardBreak') k.text = k.text.replace(/[ \t]+$/, '');
    if (kids[i - 1]?.type === 'hardBreak') k.text = k.text.replace(/^[ \t]+/, '');
  });
  return kids.filter((k) => k.type !== 'text' || k.text);
}

// A blank line typed inside a paragraph (two line breaks) looks the same as two paragraphs.
function splitParagraph(k) {
  if (k?.type !== 'paragraph') return [k];
  const parts = [[]];
  k.content.forEach((c, i) => {
    if (c.type === 'hardBreak' && (k.content[i + 1]?.type === 'hardBreak' || k.content[i - 1]?.type === 'hardBreak')) {
      if (parts.at(-1).length) parts.push([]);
    } else parts.at(-1).push(c);
  });
  return parts.map((content) => ({ ...k, content: trimInline(content) }));
}

/**
 * True when `doc` (a Jira description or comment in ADF) can be edited as text: converting it to text and back
 * gives the same document. False for images, tables, mentions, panels, colours, nested lists and the like.
 */
export function adfEditableAsText(doc) {
  if (doc == null) return true;
  if (typeof doc !== 'object' || doc.type !== 'doc') return false;
  const back = markdownToAdf(adfToText(doc));
  return JSON.stringify(canonicalAdf(back)) === JSON.stringify(canonicalAdf(doc));
}

// ─────────────── blocks -> Confluence storage format ───────────────

export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function markdownToStorage(text) {
  return parseMarkdownLite(text).map((b) => {
    switch (b.type) {
      case 'heading': return `<h${b.level}>${escapeHtml(b.text)}</h${b.level}>`;
      case 'code': return `<pre>${escapeHtml(b.text)}</pre>`;
      case 'list': {
        const tag = b.ordered ? 'ol' : 'ul';
        return `<${tag}>${b.items.map((it) => `<li>${escapeHtml(it)}</li>`).join('')}</${tag}>`;
      }
      default: return `<p>${b.lines.map(escapeHtml).join('<br />')}</p>`;
    }
  }).join('');
}

// ─────────────── misc ───────────────

/** Cut long text so a single tool result can't flood the model's context. */
export function clip(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, max)}\n\n[... cut: ${s.length - max} more characters. Ask for fewer results or a narrower query.]`;
}

export const day = (iso) => (iso ? String(iso).slice(0, 10) : '-');
