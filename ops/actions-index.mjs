#!/usr/bin/env node
// The owner's actions file as an index: one line per open item, each item in its own small file.
// Format, limits and why: the blueprint's docs/claude-setup.md, "The owner's files". No
// dependencies: it runs from a bare checkout and in the blueprint for its own global file.
//
//   node ops/actions-index.mjs build <actions.md>    move the owner's edits in the index since the last
//                                                    build (actions/.last-index) into the items, then
//                                                    rebuild it (on any problem, nothing is written)
//   node ops/actions-index.mjs check <actions.md>    exit 1 if the index is stale, a header is bad,
//                                                    an item file passes 40 lines or the index 200
//   node ops/actions-index.mjs new <actions.md> <kind> <prefix> <title>
//                                                    a new item file with the next free id,
//                                                    created exclusively (two sessions never clash)
//   node ops/actions-index.mjs done <actions.md> <id> <entry text>
//                                                    move an item out: its text to detail/<id>.md,
//                                                    "- <date>: <id> (<title>): ..." in the done file
//   node ops/actions-index.mjs split <actions.md>    one-time migration of a whole-text actions file
//                                                    into item files (each item's text copied as is)
//
// Items live in `actions/` beside the index (`<id>.md`; detail too long for an item goes in
// `actions/detail/`, which is never indexed or capped). Sections come from `actions/_config.json`.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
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
  // Each kind's `##` heading in the done file (templates/private/ops/actions-done.md); none: no `done`.
  doneHeadings: { step: 'Steps run', check: 'Checks in the app', decision: 'Decisions settled',
    comment: 'Comments read', idea: 'Ideas answered' },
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
  for (const [kind, heading] of Object.entries(config.doneHeadings ?? {})) {
    if (!kinds.has(kind) || typeof heading !== 'string' || !heading.trim()) throw new Error(`${path}: "doneHeadings": bad entry "${kind}" (a section's kind: a heading)`);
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
            // An untick reopens a step: an owner line, so done stops until Claude has answered it.
            if (!done) add(t.file, ['> owner: unticked the box on the index line']);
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
  for (const [file] of deleted) {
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
  const last = lastBase(dir);
  const { edits, problems } = ownerEdits(parts.region, last ?? fallbackBase(parts.region, buildIndex(items, config, rel)), items, config, rel);
  // A built item leaves only through done, whose entry keeps its id taken (W22); split's <kind>-<n> ids may be renamed.
  const files = new Set(items.map((i) => `${rel}/${i.file}`));
  const doneText = [doneFile(indexPath)].filter(existsSync).map((f) => readFileSync(f, 'utf8')).join('');
  const made = new RegExp(`^(${config.sections.map((sct) => sct.kind).join('|')})-\\d+$`);
  const lost = (last ?? []).filter((l) => BUILT.test(l)).map((l) => LINK.exec(l)).filter(([, , id, f]) => f === `${rel}/${id}.md` && !files.has(f) && !made.test(id) && !ownEntry(id, rel).test(doneText));
  problems.push(...lost.map((m) => `${m[3]} deleted by hand: put it back, then move it with done`));
  if (problems.length) throw new Error(`nothing written:\n${problems.join('\n')}`);
  // check (write false): owner edits not yet in their items need a build, even when the index looks current.
  if (!write && edits.size) throw new Error(`owner edits wait in ${[...edits.keys()].join(', ')}: run build`);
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
    if (n > ITEM_MAX_LINES) problems.push(`${item.file}: ${n} lines, over ${ITEM_MAX_LINES} (split it, or move detail not needed to decide word for word to detail/; never cut)`);
  }
  const text = readFileSync(indexPath, 'utf8');
  // The whole file counts, work log included (counting only the markers' lines would loosen it).
  const n = lineCount(text);
  if (n > INDEX_MAX_LINES) problems.push(`${basename(indexPath)}: ${n} lines, over ${INDEX_MAX_LINES} (move done items out with done, or the work log word for word to a linked file; never cut)`);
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
  // split's <kind>-<n> ids may leave without done (build's guard lets them go), so new never makes one.
  if (config.sections.some((sct) => prefix === `${sct.kind}-`)) throw new Error(`prefix "${prefix}" gives split's <kind>-<n> ids, which build lets go when deleted: pick another`);
  // Ids leave with their items: count those in the index, its done file and detail/, so none is reused.
  const texts = [indexPath, doneFile(indexPath)].filter(existsSync).map((f) => readFileSync(f, 'utf8'));
  const kept = existsSync(join(dir, 'detail')) ? readdirSync(join(dir, 'detail')).map((f) => f.replace(/\.md$/, '')) : [];
  const ids = [...loadItems(dir).map((i) => i.header?.id ?? ''), ...kept, ...texts.flatMap((t) => t.match(new RegExp(`\\b${prefix}\\d+\\b`, 'g')) ?? [])];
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

export const doneFile = (indexPath) => indexPath.replace(/\.md$/, '-done.md');
const ownEntry = (id, rel) => new RegExp(`^- \\d{4}-\\d{2}-\\d{2}: ${id} \\(.*; detail: ${rel}/detail/${id}\\.md$`, 'm'); // done's own entry, any date (never a hand-written line)

const MOVED = /^moved out \(\d{4}-\d{2}-\d{2}\)$/gm; // one per finished done, in detail/<id>.md
function writeWhole(path, text) { // through a temporary file and a rename: never half written
  writeFileSync(`${path}.tmp-${process.pid}`, text);
  renameSync(`${path}.tmp-${process.pid}`, path);
}

// Moves an item out without dropping text (W21, W22), one run at a time (actions/.lock): (0) build, then
// stop if that changed the item (an owner edit from the index) or owner text waits; (1) the item word for
// word to detail/<id>.md; (2) an entry first under the kind's heading; (3) the file deleted; (4) build. A
// stop before (3) leaves both copies and a rerun finishes (1-2 skipped if done); past (3), run build.
export function doneItem(indexPath, id, text, { today = localDate(), after = () => {} } = {}) {
  const dir = itemsDir(indexPath);
  const rel = basename(dir);
  const path = join(dir, `${id}.md`);
  const lock = join(dir, '.lock');
  const entryText = text.replace(/\s+/g, ' ').trim();
  if (!ID.test(id)) throw new Error(`bad id: ${id}`);
  if (!entryText) throw new Error('the done entry needs a text: what was done or decided');
  if (!existsSync(path)) throw new Error(`no item file ${rel}/${id}.md (if a done run stopped after deleting it, run build)`);
  for (let n = 0; ; n += 1) { // a lock over a minute old was left by a stopped run (done takes under a second): taken over once
    try { writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' }); break; } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (n || Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 60e3) throw new Error(`nothing written: another done runs (${rel}/.lock): wait a minute, then rerun`);
      rmSync(lock, { force: true });
    }
  }
  try {
    const before = readFileSync(path, 'utf8');
    const { header } = parseItem(before);
    const heading = loadConfig(dir).doneHeadings?.[header.kind];
    const done = doneFile(indexPath);
    if (header.id !== id) throw new Error(`nothing written: ${rel}/${id}.md holds id ${header.id}`);
    if (!heading) throw new Error(`nothing written: no done heading for kind "${header.kind}": add one to ${basename(done)} and "doneHeadings" in ${rel}/_config.json first (never move an item by hand)`);
    if (!existsSync(done)) throw new Error(`nothing written: no done file ${basename(done)}`);
    const atHeading = (l) => l.trimEnd() === `## ${heading}`;
    if (readFileSync(done, 'utf8').split('\n').filter(atHeading).length !== 1) throw new Error(`nothing written: ${basename(done)} needs exactly one heading "## ${heading}"`);
    build(indexPath);
    after(0);
    const itemText = readFileSync(path, 'utf8');
    const { header: { title, status }, body } = parseItem(itemText);
    const open = (t) => { const p = parseItem(t); return formatItem({ ...p.header, status: undefined }, p.body); };
    const ticked = status === 'done' && open(itemText) === open(before); // a tick brought in by (0) is no edit to read
    if ((itemText !== before && !ticked) || ownerWroteLast(body)) throw new Error(`nothing moved: owner edits wait in ${rel}/${id}.md: read them, answer with a "Claude (<date>):" line, then rerun done`);
    const detailPath = join(dir, 'detail', `${id}.md`);
    const old = existsSync(detailPath) ? readFileSync(detailPath, 'utf8') : null;
    if (!old?.endsWith(itemText)) {
      mkdirSync(dirname(detailPath), { recursive: true });
      const head = old === null ? `# ${id}: ${title}\n` : old.replace(/\n*$/, '\n');
      writeWhole(detailPath, `${head}\n## Item text when done (${today})\n\n${itemText}`);
    }
    after(1);
    const doneText = readFileSync(done, 'utf8');
    const lines = doneText.split('\n');
    const entry = `- ${today}: ${id} (${title}): ${entryText}; detail: ${rel}/detail/${id}.md`;
    const at = lines.findIndex((l) => ownEntry(id, rel).test(l));
    // Kept: the newest entry, when it has the same text after the date and no finished move (a "moved out" line in detail) followed it.
    const moves = (readFileSync(detailPath, 'utf8').match(MOVED) ?? []).length;
    const kept = lines.filter((l) => ownEntry(id, rel).test(l)).length > moves && lines[at]?.slice(14) === entry.slice(14) ? lines[at] : null;
    const earlier = kept ? undefined : lines[at];
    if (!kept) {
      const h = lines.findIndex(atHeading);
      let k = lines.findIndex((l, j) => j > h && /^(- |#{1,3} )/.test(l));
      if (k < 0) k = lines.length;
      // An earlier entry with another text (a reopened item, a rerun, an owner's wording) stays below the new one.
      if (lines[k]?.startsWith('- ')) lines.splice(k, 0, entry);
      else { // no entry yet: after the section's own text, before a ### or the next heading
        while (k - 1 > h && lines[k - 1].trim() === '') k -= 1;
        lines.splice(k, 0, '', entry, ...(lines[k]?.trim() ? [''] : []));
      }
      writeWhole(done, lines.join('\n'));
    }
    after(2);
    // Another session's build may have brought an owner reply in since (0): deleting would lose it.
    if (readFileSync(path, 'utf8') !== itemText) { // and its entry, written before the reply was read, is taken back
      if (!kept && readFileSync(done, 'utf8') === lines.join('\n')) writeWhole(done, doneText);
      throw new Error(`nothing deleted: ${rel}/${id}.md changed during done: rerun done`);
    }
    writeWhole(detailPath, `${readFileSync(detailPath, 'utf8')}\nmoved out (${today})\n`);
    unlinkSync(path);
    after(3);
    build(indexPath);
    return kept ? `kept the existing entry: ${kept}` : `${entry}${earlier ? `\nkept the earlier entry: ${earlier}` : ''}`;
  } finally { // release only our own lock, and never hide the outcome
    try { if (readFileSync(lock, 'utf8') === `${process.pid}\n`) unlinkSync(lock); } catch { /* already gone */ }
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
    // directly by an item, with no code-like line (W23: a fence, ___, a shell or Python prompt, a
    // Node.js footer, a [TAG]: a paste is no intro). Anything else stays in the item above it.
    let fence = false;
    const inFence = s.lines.map((l) => { const mark = /^\s*(```|~~~)/.test(l); fence = fence !== mark; return mark || fence; });
    const codeLike = (k) => inFence[k] || /^\s*_{3,}\s*$|^(\$|\S+@\S+[$#]|PS [^>]*>|>>>) |^Node\.js v\d|^\[[^\]\s]+\](?!\()/.test(s.lines[k]);
    const groupStart = new Set();
    s.lines.forEach((line, i) => {
      if (style === 'bold' || i === 0 || s.lines[i - 1].trim() !== '' || !/^[^\s\->`|_]/.test(line)) return;
      if (startsItem(line) || /^### /.test(line)) return;
      let j = i;
      while (j < s.lines.length && s.lines[j].trim() !== '' && !startsItem(s.lines[j])) j += 1;
      const code = Array.from({ length: j - i }, (_, k) => i + k).some(codeLike);
      while (j < s.lines.length && s.lines[j].trim() === '') j += 1;
      if (j < s.lines.length && startsItem(s.lines[j]) && !code) groupStart.add(i);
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
  // split writes no doneHeadings: until each is added (with its heading in the done file), done refuses that kind.
  const noDone = config.sections.map((sct) => sct.kind);
  return { count: items.length, long, auto: items.filter((i) => i.auto).map((i) => `${i.header.id}.md`), unsure, made, noDone };
}

function main(argv) {
  const [cmd, path, ...rest] = argv;
  if (!['build', 'check', 'split', 'new', 'done'].includes(cmd) || !path || rest.length < ({ new: 3, done: 2 }[cmd] ?? 0)) {
    process.stderr.write('usage: actions-index.mjs build|check|split <actions.md>\n'
      + '       actions-index.mjs new <actions.md> <kind> <id prefix> <title...>\n'
      + '       actions-index.mjs done <actions.md> <id> <entry text...>\n');
    return 2;
  }
  try {
    if (cmd === 'build') build(path);
    if (cmd === 'new') process.stdout.write(`${newItem(path, rest[0], rest[1], rest.slice(2).join(' '))}\n`);
    if (cmd === 'done') process.stdout.write(`${doneItem(path, rest[0], rest.slice(1).join(' '))}\n`);
    if (cmd === 'split') {
      const { count, long, auto, unsure, made, noDone } = split(path);
      process.stdout.write(`${count} items written to ${itemsDir(path)}\n`);
      if (long.length) process.stdout.write(`over ${ITEM_MAX_LINES} lines, to split or move detail word for word: ${long.join(' ')}\n`);
      if (auto.length) process.stdout.write(`no id in the text, given one: ${auto.join(' ')}\n`);
      if (unsure.length) process.stdout.write(`a plain paragraph inside, maybe section text: ${unsure.join(' ')}\n`);
      if (made.length) process.stdout.write(`groups made from text between items, to check:\n  ${made.join('\n  ')}\n`);
      process.stdout.write(`no done heading, so done refuses them until "doneHeadings" in _config.json and the headings in ${basename(doneFile(path))} are added: ${noDone.join(' ')}\n`);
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
