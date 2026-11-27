#!/usr/bin/env node
// The owner's actions file as an index: one line per open item, each item in its own small file.
// Format, limits and why: the blueprint's docs/claude-setup.md, "The owner's files". No
// dependencies: it runs from a bare checkout and in the blueprint for its own global file.
//
//   node ops/actions-index.mjs build <actions.md>    rebuild the index between the markers. First,
//                                                    what the owner changed there since the last
//                                                    build (actions/.last-index) moves into the
//                                                    items as "> owner:" lines, a ticked box into
//                                                    the step's status; what cannot be placed
//                                                    exactly stops the build before any write
//   node ops/actions-index.mjs check <actions.md>    exit 1 if the index is stale, a header is bad,
//                                                    an item file passes 40 lines or the index 200
//   node ops/actions-index.mjs new <actions.md> <kind> <prefix> <title>
//                                                    a new item file with the next free id,
//                                                    created exclusively (two sessions never clash)
//   node ops/actions-index.mjs split <actions.md>    one-time migration of a whole-text actions file
//                                                    into item files (it never deletes text: each
//                                                    item's text is copied as it was)
//
// Items live in `actions/` beside the index (`<id>.md`; detail too long for an item goes in
// `actions/detail/`, which is never indexed or capped). Sections come from `actions/_config.json`.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const START = '<!-- actions-index:start: built by actions-index.mjs from the item files; '
  + 'edit the items, not these lines (a "> owner:" reply or a ticked box here is moved into the item '
  + 'at the next build) -->';
export const END = '<!-- actions-index:end -->';
export const ITEM_MAX_LINES = 40;
export const INDEX_MAX_LINES = 200;
export const TITLE_MAX = 160;
export const DEFAULT_CONFIG = {
  sections: [
    { kind: 'step', heading: 'A. Steps to run', checkbox: true },
    { kind: 'check', heading: 'B. Checks in the app', checkbox: true },
    { kind: 'decision', heading: 'C. Decisions needed' },
    { kind: 'comment', heading: 'D. Comments to know' },
    { kind: 'idea', heading: 'E. New ideas' },
  ],
};
const ID = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FIELDS = ['id', 'kind', 'title', 'date', 'status', 'group', 'blocks', 'order'];
const STATUSES = ['open', 'done'];

/** Header (`---` lines of `key: value`) and body of one item file. */
export function parseItem(text) {
  const lines = text.split('\n');
  if (lines[0] !== '---') throw new Error('no header: the file must start with a line "---"');
  const close = lines.indexOf('---', 1);
  if (close < 0) throw new Error('header not closed by a line "---"');
  const header = {};
  for (const line of lines.slice(1, close)) {
    const m = /^([a-z]+):\s?(.*)$/.exec(line);
    if (!m) throw new Error(`bad header line: ${line}`);
    if (!FIELDS.includes(m[1])) throw new Error(`unknown header field: ${m[1]}`);
    if (m[1] in header) throw new Error(`header field twice: ${m[1]}`);
    header[m[1]] = m[2].trim();
  }
  return { header, body: lines.slice(close + 1).join('\n') };
}

export function formatItem(header, body) {
  const head = FIELDS.filter((k) => header[k] !== undefined && header[k] !== '')
    .map((k) => `${k}: ${header[k]}`);
  return `---\n${head.join('\n')}\n---\n${body.replace(/^\n*/, '\n').replace(/\n*$/, '\n')}`;
}

export function headerProblems(header) {
  const out = [];
  for (const k of ['id', 'kind', 'title', 'date']) if (!header[k]) out.push(`missing ${k}`);
  if (header.id && !ID.test(header.id)) out.push(`bad id: ${header.id}`);
  if (header.date && !DATE.test(header.date)) out.push(`bad date (YYYY-MM-DD): ${header.date}`);
  if (header.title && header.title.length > TITLE_MAX) out.push(`title over ${TITLE_MAX} characters`);
  if (header.status && !STATUSES.includes(header.status)) out.push(`bad status: ${header.status}`);
  if (header.order && !/^-?\d+(\.\d+)?$/.test(header.order)) out.push(`bad order: ${header.order}`);
  return out;
}

/** True when an owner line comes after Claude's last reply (a line starting "Claude (<date>):"). */
export function ownerWroteLast(body) {
  const lines = body.split('\n');
  let owner = -1;
  lines.forEach((l, k) => { if (/^>\s*owner\b/i.test(l)) owner = k; });
  if (owner < 0) return false;
  return !lines.slice(owner + 1).some((l) => /^(>\s*)?Claude \(\d{4}-\d{2}-\d{2}\):/.test(l));
}

function natural(a, b) {
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
}

export function itemsDir(indexPath) {
  return join(dirname(indexPath), 'actions');
}

export function loadConfig(dir) {
  const path = join(dir, '_config.json');
  if (!existsSync(path)) return DEFAULT_CONFIG;
  const config = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(config.sections) || config.sections.length === 0) {
    throw new Error(`${path}: "sections" must be a non-empty list`);
  }
  const kinds = new Set();
  for (const s of config.sections) {
    if (!s.kind || !s.heading) throw new Error(`${path}: each section needs "kind" and "heading"`);
    if (kinds.has(s.kind)) throw new Error(`${path}: kind "${s.kind}" twice`);
    kinds.add(s.kind);
  }
  return config;
}

/** Every item file in the folder (not `_config.json`, not `detail/`), parsed. */
export function loadItems(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => {
      const text = readFileSync(join(dir, e.name), 'utf8');
      let parsed;
      try {
        parsed = parseItem(text);
      } catch (err) {
        return { file: e.name, text, error: err.message };
      }
      return { file: e.name, text, ...parsed };
    })
    .sort((a, b) => natural(a.file, b.file));
}

function itemLine(item, section, relDir) {
  const h = item.header;
  const box = section.checkbox ? (h.status === 'done' ? '[x] ' : '[ ] ') : '';
  const tail = [h.blocks ? `blocks ${h.blocks}` : '', h.date].filter(Boolean).join('; ');
  const flags = [
    h.status === 'done' && !section.checkbox ? 'done' : '',
    ownerWroteLast(item.body) ? 'your reply waits' : '',
  ].filter(Boolean);
  const flag = flags.length ? ` **(${flags.join(', ')})**` : '';
  return `- ${box}[${h.id}](${relDir}/${item.file}) ${h.title} (${tail})${flag}`;
}

/** The index lines between the markers, from the items and the sections. */
export function buildIndex(items, config, relDir = 'actions') {
  const out = [];
  for (const section of config.sections) {
    out.push('', `## ${section.heading}`);
    if (section.intro) out.push('', ...section.intro.split('\n'));
    const mine = items.filter((i) => i.header.kind === section.kind);
    if (mine.length === 0) {
      out.push('', 'None open.');
      continue;
    }
    const order = section.groups ?? [];
    const groups = [...new Set(mine.map((i) => i.header.group ?? ''))].sort((a, b) => {
      if (a === '' || b === '') return a === '' ? -1 : 1;
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      if (ia >= 0 || ib >= 0) return (ia < 0 ? Infinity : ia) - (ib < 0 ? Infinity : ib);
      return natural(a, b);
    });
    for (const group of groups) {
      if (group) out.push('', `### ${group}`);
      const gIntro = section.groupIntros?.[group];
      if (gIntro) out.push('', ...gIntro.split('\n'));
      out.push('');
      const rows = mine.filter((i) => (i.header.group ?? '') === group).sort((a, b) => {
        const oa = a.header.order === undefined ? Infinity : Number(a.header.order);
        const ob = b.header.order === undefined ? Infinity : Number(b.header.order);
        return oa === ob ? natural(a.header.id, b.header.id) : oa - ob;
      });
      for (const item of rows) out.push(itemLine(item, section, relDir));
    }
  }
  out.push('');
  return out;
}

/** Splits the index file into the text before, the region's lines and the text after. */
export function splitMarkers(text) {
  const lines = text.split('\n');
  const starts = lines.flatMap((l, i) => (l.startsWith('<!-- actions-index:start') ? [i] : []));
  const ends = lines.flatMap((l, i) => (l === END ? [i] : []));
  if (starts.length !== 1 || ends.length !== 1 || ends[0] < starts[0]) {
    throw new Error('the index needs exactly one start marker and one end marker after it');
  }
  return {
    before: lines.slice(0, starts[0]),
    region: lines.slice(starts[0] + 1, ends[0]),
    after: lines.slice(ends[0] + 1),
  };
}

export const LAST = '.last-index';
const LINK = /^- (?:\[([ xX])\] )?\[([^\]]+)\]\(([^)\s]+)\)/;
// The exact shape of a line the build writes (see itemLine).
const BUILT = /^- (\[[ xX]\] )?\[[A-Za-z0-9][A-Za-z0-9-]*\]\([^)\s]+\.md\) .* \((blocks [^;]*; )?\d{4}-\d{2}-\d{2}\)( \*\*\((done|your reply waits|done, your reply waits)\)\*\*)?$/;

export function lineCount(text) {
  return text.replace(/\n$/, '').split('\n').length;
}

/** Every problem with the items themselves; the build refuses to write while there is one. */
export function itemProblems(items, config) {
  const problems = [];
  const kinds = new Set(config.sections.map((s) => s.kind));
  const ids = new Map();
  for (const item of items) {
    if (item.error) {
      problems.push(`${item.file}: ${item.error}`);
      continue;
    }
    for (const p of headerProblems(item.header)) problems.push(`${item.file}: ${p}`);
    if (item.header.kind && !kinds.has(item.header.kind)) {
      problems.push(`${item.file}: kind "${item.header.kind}" is not a section in _config.json`);
    }
    if (item.header.id && item.file !== `${item.header.id}.md`) problems.push(`${item.file}: the file must be ${item.header.id}.md`);
    if (ids.has(item.header.id)) problems.push(`${item.file}: id ${item.header.id} also in ${ids.get(item.header.id)}`);
    ids.set(item.header.id, item.file);
  }
  return problems;
}

/** Longest-common-subsequence diff of two line lists: ops of `eq`, `del` (from a), `ins` (from b). */
export function diffLines(a, b) {
  const n = a.length;
  const m = b.length;
  const t = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) t[i][j] = a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push({ op: 'eq', line: b[j] });
      i += 1;
      j += 1;
    } else if (j < m && (i === n || t[i][j + 1] >= t[i + 1][j])) {
      ops.push({ op: 'ins', line: b[j] });
      j += 1;
    } else {
      ops.push({ op: 'del', line: a[i] });
      i += 1;
    }
  }
  return ops;
}

/** Owner text as a quote that starts "> owner:", so the index flags it; blank lines kept. */
export function asOwnerQuote(lines) {
  const l = [...lines];
  while (l.length && l[0].trim() === '') l.shift();
  while (l.length && l[l.length - 1].trim() === '') l.pop();
  if (l.length === 0) return [];
  if (/^>\s*owner\b/i.test(l[0]) && l.every((x) => x.startsWith('>'))) return l;
  return l.map((x, k) => {
    const bare = x.replace(/^>\s?/, '');
    if (k === 0) return /^owner\b/i.test(bare) ? `> ${bare}` : `> owner: ${bare}`;
    return bare === '' ? '>' : `> ${bare}`;
  });
}

/**
 * What the owner changed between the markers, against what the last build wrote there (`base`).
 * An added line goes to the item whose index line is above it; an edited index line goes to its
 * item whole; a tick or untick of a step's box changes its status. Anything that cannot be placed
 * exactly is a problem: the build then writes nothing.
 */
export function ownerEdits(region, base, items, config, relDir) {
  const byTarget = new Map(items.map((i) => [`${relDir}/${i.file}`, i]));
  const checkbox = new Set(config.sections.filter((s) => s.checkbox).map((s) => s.kind));
  const target = (line) => {
    const m = LINK.exec(line);
    return m && byTarget.has(m[3]) ? { box: m[1], file: m[3], rest: line.replace(/^- (\[[ xX]\] )?/, '') } : null;
  };
  const edits = new Map();
  const problems = [];
  const add = (file, lines) => {
    if (!edits.has(file)) edits.set(file, { lines: [], status: undefined });
    edits.get(file).lines.push(...lines);
  };
  const ops = diffLines(base, region);
  const deleted = new Map();
  for (const o of ops) {
    const t = o.op === 'del' && target(o.line);
    if (t) deleted.set(t.file, t);
  }
  const seen = new Set();
  let current = null;
  let pending = [];
  const flush = () => {
    if (pending.some((l) => l.trim() !== '')) {
      if (current?.startsWith('gone:')) {
        problems.push(`a reply under ${current.slice(5)}, which has no item file any more: ${pending.filter((l) => l.trim()).join(' / ')}`);
      } else if (current) add(current, pending);
      else problems.push(`text between the markers under no item line: ${pending.filter((l) => l.trim()).join(' / ')}`);
    }
    pending = [];
  };
  for (const o of ops) {
    if (o.op === 'del') continue;
    if (/^#{2,3} /.test(o.line)) {
      flush();
      current = null;
      continue;
    }
    if (o.op === 'ins' && o.line === 'None open.') continue;
    if (o.op === 'eq' && o.line.trim() === '') {
      if (pending.length) pending.push('');
      continue;
    }
    const t = target(o.line);
    const link = LINK.exec(o.line);
    if (o.op === 'eq') {
      flush();
      if (link) current = t ? t.file : `gone:${link[3]}`;
      if (t) seen.add(t.file);
      continue;
    }
    if (t && !seen.has(t.file) && deleted.has(t.file)) {
      flush();
      current = t.file;
      seen.add(t.file);
      const old = deleted.get(t.file);
      if (old.rest === t.rest) {
        const item = byTarget.get(t.file);
        if (checkbox.has(item.header.kind)) {
          const done = /x/i.test(t.box ?? ' ');
          if (done !== (item.header.status === 'done')) {
            if (!edits.has(t.file)) edits.set(t.file, { lines: [], status: undefined });
            edits.get(t.file).status = done ? 'done' : 'open';
          }
        } else if (t.box) add(t.file, [`> owner: ticked [${t.box}] on the index line`]);
      } else if (BUILT.test(o.line)) {
        problems.push(`the index looks older than the last build (or a title was edited) at: ${o.line}`);
      } else add(t.file, ['> owner: edited the index line to:', `> ${o.line}`]);
      continue;
    }
    if (link && BUILT.test(o.line) && !t) {
      // A built line of an item whose file is gone: an older copy of the index. Only text under it counts.
      flush();
      current = `gone:${link[3]}`;
      continue;
    }
    if (link && BUILT.test(o.line) && t) {
      problems.push(`the index looks older than the last build at: ${o.line}`);
      continue;
    }
    pending.push(o.line);
  }
  flush();
  for (const [file, t] of deleted) {
    if (!seen.has(file)) problems.push(`the index line of ${file} was removed: put it back and say in the item what to do`);
  }
  return { edits, problems };
}

const unboxed = (line) => line.replace(/^- \[[ xX]\] /, '- ');

/**
 * With no record of the last build (a first build, or a lost `.last-index`): the region's lines
 * that this build would also write count as written by it (a step line in its generated form, so a
 * changed box still reads as a tick); every other line is the owner's.
 */
export function fallbackBase(region, generated) {
  const gen = new Set(generated);
  const byUnboxed = new Map(generated.filter((l) => LINK.test(l)).map((l) => [unboxed(l), l]));
  return region.flatMap((l) => (gen.has(l) ? [l] : byUnboxed.has(unboxed(l)) ? [byUnboxed.get(unboxed(l))] : []));
}

function lastBase(dir) {
  const path = join(dir, LAST);
  return existsSync(path) ? readFileSync(path, 'utf8').replace(/\n$/, '').split('\n') : null;
}

export function build(indexPath, { write = true } = {}) {
  const dir = itemsDir(indexPath);
  const config = loadConfig(dir);
  let items = loadItems(dir);
  const bad = itemProblems(items, config);
  if (bad.length) throw new Error(`fix the items first:\n${bad.join('\n')}`);
  const text = readFileSync(indexPath, 'utf8');
  const parts = splitMarkers(text);
  const rel = basename(dir);
  const base = lastBase(dir) ?? fallbackBase(parts.region, buildIndex(items, config, rel));
  const { edits, problems } = ownerEdits(parts.region, base, items, config, rel);
  if (problems.length) throw new Error(`nothing written:\n${problems.join('\n')}`);
  const writes = [];
  for (const [target, edit] of edits) {
    const item = items.find((i) => `${rel}/${i.file}` === target);
    const header = edit.status ? { ...item.header, status: edit.status === 'done' ? 'done' : undefined } : item.header;
    const quote = asOwnerQuote(edit.lines);
    const trimmed = item.body.replace(/\n*$/, '');
    const applied = quote.length && trimmed.endsWith(quote.join('\n'));
    const body = quote.length && !applied ? `${trimmed}\n\n${quote.join('\n')}\n` : item.body;
    writes.push({ file: item.file, text: formatItem(header, body) });
  }
  if (write) for (const w of writes) writeFileSync(join(dir, w.file), w.text);
  if (write) items = loadItems(dir);
  else for (const w of writes) {
    const i = items.findIndex((x) => x.file === w.file);
    items[i] = { file: w.file, text: w.text, ...parseItem(w.text) };
  }
  const region = buildIndex(items, config, rel);
  const out = [...parts.before, START, ...region, END, ...parts.after].join('\n');
  if (write) {
    if (out !== text) writeFileSync(indexPath, out);
    writeFileSync(join(dir, LAST), `${region.join('\n')}\n`);
  }
  return out;
}

export function check(indexPath) {
  const dir = itemsDir(indexPath);
  let config;
  try {
    config = loadConfig(dir);
  } catch (err) {
    return [err.message];
  }
  const items = loadItems(dir);
  const problems = itemProblems(items, config);
  for (const item of items) {
    const n = item.error ? 0 : lineCount(item.text);
    if (n > ITEM_MAX_LINES) problems.push(`${item.file}: ${n} lines, over ${ITEM_MAX_LINES} (move detail to detail/)`);
  }
  const text = readFileSync(indexPath, 'utf8');
  const n = lineCount(text);
  if (n > INDEX_MAX_LINES) problems.push(`${basename(indexPath)}: ${n} lines, over ${INDEX_MAX_LINES}`);
  try {
    if (build(indexPath, { write: false }) !== text) problems.push(`${basename(indexPath)}: stale, or owner text waits in it: run build`);
  } catch (err) {
    if (!/^fix the items first/.test(err.message)) problems.push(err.message);
  }
  return problems;
}

/** A new item file, created exclusively, so two sessions never write the same id. */
export function newItem(indexPath, kind, prefix, title, today = localDate()) {
  const dir = itemsDir(indexPath);
  const config = loadConfig(dir);
  if (!config.sections.some((sct) => sct.kind === kind)) throw new Error(`kind "${kind}" is not a section in _config.json`);
  if (!/^[A-Za-z][A-Za-z-]*$/.test(prefix)) throw new Error(`bad prefix: ${prefix}`);
  // Ids leave with their items: count those named in the index and its done file too, so an id
  // is never given out twice.
  const done = indexPath.replace(/\.md$/, '-done.md');
  const texts = [indexPath, done].filter(existsSync).map((f) => readFileSync(f, 'utf8'));
  const ids = [...loadItems(dir).map((i) => i.header?.id ?? ''), ...texts.flatMap((t) => t.match(new RegExp(`\\b${prefix}\\d+\\b`, 'g')) ?? [])];
  const nums = ids.map((id) => new RegExp(`^${prefix}(\\d+)$`).exec(id)).filter(Boolean).map((m) => Number(m[1]));
  let n = nums.length ? Math.max(...nums) + 1 : 1;
  for (;;) {
    const id = `${prefix}${n}`;
    try {
      writeFileSync(join(dir, `${id}.md`), formatItem({ id, kind, title, date: today }, '<the item>'), { flag: 'wx' });
      return join(dir, `${id}.md`);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      n += 1;
    }
  }
}

export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---- one-time migration ----

function kindOf(heading) {
  const h = heading.toLowerCase();
  for (const [word, kind] of [['step', 'step'], ['check', 'check'], ['decision', 'decision'],
    ['comment', 'comment'], ['idea', 'idea']]) if (h.includes(word)) return kind;
  return h.replace(/^[a-z]\.\s*/, '').split(/[^a-z0-9]+/).filter(Boolean).slice(0, 2).join('-') || 'other';
}

const CHECKBOX = /^- \[([ xX])\] (?:(\d+[a-z]?|[A-Z]+\d+[a-z]?)\. )?(.*)$/;
const BOLD = /^\*\*([A-Z]+\d+[a-z]?)\. (.*)$/;
const BULLET = /^- (?:([A-Z]+\d+[a-z]?)\. )?(.*)$/;

/** Index of the first of `marks` followed by a space or the end, outside brackets; -1 if none. */
function stopAt(t, marks) {
  let depth = 0;
  for (let i = 0; i < t.length; i += 1) {
    if ('([{'.includes(t[i])) depth += 1;
    else if (')]}'.includes(t[i])) depth = Math.max(0, depth - 1);
    else if (depth === 0 && marks.includes(t[i]) && (i + 1 === t.length || t[i + 1] === ' ')) return i;
  }
  return -1;
}

/** The first sentence (a question keeps its mark); a long one is cut at a colon, then at a word. */
export function titleOf(text) {
  const t = text.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  const end = stopAt(t, '.?!');
  let cut = end < 0 ? t : t.slice(0, t[end] === '.' ? end : end + 1);
  if (cut.length > 100) {
    const colon = stopAt(cut, ':;');
    if (colon >= 15) cut = cut.slice(0, colon);
  }
  cut = cut.replace(/[:;,]$/, '');
  return cut.length > 120 ? `${cut.slice(0, 117).replace(/\s+\S*$/, '')}...` : cut;
}

/**
 * Parses a whole-text actions file. `##` headings are sections (a work log stays text), `###`
 * headings groups. In a section with checkboxes, a checkbox line starts an item; else a bold
 * "**X1." line; else every top-level bullet. Text before a section's first item is its intro.
 */
export function parseWhole(text, today) {
  const lines = text.split('\n');
  const before = [];
  const after = [];
  const sections = [];
  let section = null;
  let tail = false;
  for (const line of lines) {
    const h2 = /^## (.*)$/.exec(line);
    if (h2) {
      tail = /work log/i.test(h2[1]) || tail;
      if (tail) {
        after.push(line);
        section = null;
        continue;
      }
      section = { heading: h2[1].trim(), kind: kindOf(h2[1]), lines: [] };
      sections.push(section);
      continue;
    }
    if (tail) after.push(line);
    else if (section) section.lines.push(line);
    else before.push(line);
  }
  const used = new Set();
  const items = [];
  const made = [];
  const config = { sections: [] };
  for (const s of sections) {
    let kind = s.kind;
    for (let n = 2; used.has(kind); n += 1) kind = `${s.kind}-${n}`;
    used.add(kind);
    const style = s.lines.some((l) => CHECKBOX.test(l)) ? 'checkbox'
      : s.lines.some((l) => BOLD.test(l)) ? 'bold' : 'bullet';
    const conf = { kind, heading: s.heading };
    if (style === 'checkbox') conf.checkbox = true;
    const intro = [];
    const groups = [];
    const groupIntros = {};
    let group;
    let gIntro = null;
    let cur = null;
    let auto = 0;
    const startsItem = (line) => (CHECKBOX.test(line) && style === 'checkbox')
      || (BOLD.test(line) && style !== 'bullet')
      || (BULLET.test(line) && (style === 'bullet' || Boolean(BULLET.exec(line)[1])));
    // Section text: one paragraph at the margin, after a blank line, followed (after blank lines)
    // directly by an item. Anything else at the margin stays in the item above it.
    const groupStart = new Set();
    s.lines.forEach((line, i) => {
      if (style === 'bold' || i === 0 || s.lines[i - 1].trim() !== '' || !/^[^\s\->`|_]/.test(line)) return;
      if (startsItem(line) || /^### /.test(line)) return;
      let j = i;
      while (j < s.lines.length && s.lines[j].trim() !== '' && !startsItem(s.lines[j])) j += 1;
      while (j < s.lines.length && s.lines[j].trim() === '') j += 1;
      if (j < s.lines.length && startsItem(s.lines[j])) groupStart.add(i);
    });
    const flush = () => {
      if (!cur) return;
      while (cur.lines.length && cur.lines[cur.lines.length - 1].trim() === '') cur.lines.pop();
      items.push(cur);
      cur = null;
    };
    const endIntro = () => {
      if (gIntro === null) return;
      while (gIntro.length && gIntro[gIntro.length - 1].trim() === '') gIntro.pop();
      const onlyTitle = gIntro.length === 1 && titleOf(gIntro[0]) === group;
      if (gIntro.length && group !== undefined && !onlyTitle) groupIntros[group] = gIntro.join('\n');
      else if (gIntro.length) intro.push(...gIntro);
      gIntro = null;
    };
    for (const [idx, line] of s.lines.entries()) {
      const h3 = /^### (.*)$/.exec(line);
      if (h3) {
        flush();
        endIntro();
        group = h3[1].trim();
        groups.push(group);
        gIntro = [];
        continue;
      }
      let m;
      let start = null;
      if ((m = CHECKBOX.exec(line)) && style === 'checkbox') start = { id: m[2], done: /x/i.test(m[1]), first: m[3] };
      else if ((m = BOLD.exec(line)) && style !== 'bullet') start = { id: m[1], first: m[2] };
      else if ((m = BULLET.exec(line)) && (style === 'bullet' || m[1])) start = { id: m[1], first: m[2] };
      // Plain text at the margin after a blank line, in a section whose items continue indented,
      // is section text: the start of a new group, with that text as the group's intro.
      const sectionText = !start && cur && groupStart.has(idx);
      if (start) {
        flush();
        endIntro();
        auto += 1;
        const id = start.id ?? `${kind}-${auto}`;
        cur = { kind, group, id, auto: !start.id, done: start.done, first: start.first, lines: [line] };
      } else if (sectionText) {
        flush();
        endIntro();
        group = titleOf(line) || `${s.heading} (more)`;
        groups.push(group);
        made.push(group);
        gIntro = [line];
      } else if (cur) cur.lines.push(line);
      else if (gIntro !== null) {
        if (line.trim() !== '' || gIntro.length) gIntro.push(line);
      } else if (line.trim() !== '' || intro.length) intro.push(line);
    }
    flush();
    endIntro();
    while (intro.length && intro[intro.length - 1].trim() === '') intro.pop();
    if (intro.length && !(intro.length === 1 && intro[0].trim() === 'None open.')) conf.intro = intro.join('\n');
    if (groups.length) conf.groups = [...new Set(groups)];
    if (Object.keys(groupIntros).length) conf.groupIntros = groupIntros;
    config.sections.push(conf);
  }
  const seen = new Map();
  for (const item of items) {
    const n = (seen.get(item.id) ?? 0) + 1;
    seen.set(item.id, n);
    if (n > 1) item.id = `${item.id}-${n}`;
    const body = item.lines.join('\n');
    // A bold title can wrap: take the text up to the closing "**".
    const blank = item.lines.findIndex((l) => l.trim() === '');
    const para = item.lines.slice(0, blank < 0 ? undefined : blank).join(' ');
    const raw = /^\*\*/.test(item.lines[0])
      ? para.replace(/^\*\*[A-Z]+\d+[a-z]?\. /, '').split('**')[0]
      : `${item.first} ${para.slice(item.lines[0].length)}`;
    item.header = {
      id: item.id,
      kind: item.kind,
      title: titleOf(raw) || item.id,
      date: (/\d{4}-\d{2}-\d{2}/.exec(para) ?? [today])[0],
      status: item.done ? 'done' : undefined,
      group: item.group,
    };
    item.body = body;
  }
  // Keep the file's own order inside each group.
  let order = 0;
  for (const item of items) item.header.order = String((order += 10));
  return { before, after, items, config, made };
}

export function split(indexPath, today = localDate()) {
  const text = readFileSync(indexPath, 'utf8');
  if (text.includes('<!-- actions-index:start')) throw new Error('already an index: nothing to split');
  const dir = itemsDir(indexPath);
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  const { before, after, items, config, made } = parseWhole(text, today);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '_config.json'), `${JSON.stringify(config, null, 2)}\n`);
  const names = new Set();
  for (const item of items) {
    const file = `${item.header.id}.md`;
    names.add(file);
    writeFileSync(join(dir, file), formatItem(item.header, item.body));
  }
  while (before.length && before[before.length - 1].trim() === '') before.pop();
  writeFileSync(indexPath, [...before, '', START, END, ...(after.length ? ['', ...after] : [''])].join('\n'));
  build(indexPath);
  const long = loadItems(dir).filter((i) => lineCount(i.text) > ITEM_MAX_LINES).map((i) => i.file);
  // In bold sections plain paragraphs stay in the item above them: list them for a person to check.
  const unsure = items.filter((i) => i.lines.slice(1).some((l, k) => /^[^\s\->`|*]/.test(l) && i.lines[k].trim() === ''))
    .map((i) => `${i.header.id}.md`);
  return { count: items.length, long, auto: items.filter((i) => i.auto).map((i) => `${i.header.id}.md`), unsure, made };
}

function main(argv) {
  const [cmd, path, ...rest] = argv;
  if (!['build', 'check', 'split', 'new'].includes(cmd) || !path || (cmd === 'new' && rest.length < 3)) {
    process.stderr.write('usage: actions-index.mjs build|check|split <actions.md>\n'
      + '       actions-index.mjs new <actions.md> <kind> <id prefix> <title...>\n');
    return 2;
  }
  try {
    if (cmd === 'build') build(path);
    if (cmd === 'new') process.stdout.write(`${newItem(path, rest[0], rest[1], rest.slice(2).join(' '))}\n`);
    if (cmd === 'split') {
      const { count, long, auto, unsure, made } = split(path);
      process.stdout.write(`${count} items written to ${itemsDir(path)}\n`);
      if (long.length) process.stdout.write(`over ${ITEM_MAX_LINES} lines, to shorten: ${long.join(' ')}\n`);
      if (auto.length) process.stdout.write(`no id in the text, given one: ${auto.join(' ')}\n`);
      if (unsure.length) process.stdout.write(`a plain paragraph inside, maybe section text: ${unsure.join(' ')}\n`);
      if (made.length) process.stdout.write(`groups made from text between items, to check:\n  ${made.join('\n  ')}\n`);
    }
    if (cmd === 'check') {
      const problems = check(path);
      for (const p of problems) process.stdout.write(`${p}\n`);
      return problems.length ? 1 : 0;
    }
    return 0;
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main(process.argv.slice(2)));
