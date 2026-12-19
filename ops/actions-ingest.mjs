// W135 part 2b: files the to-do entries Claude's VM pushed into this actions list. Loaded only by
// actions-index.mjs's `build` and `ingest` (never by check, new, done or split). Rules and why: the
// blueprint's docs/claude-setup.md, "The owner's files" (VM entries).
//
// An entry is a branch vm/todo-<key> of the private repo that holds the list, one commit adding
// vm-todo/<key>.md on top of main (todo-file on the VM writes it; the box carries it once the owner's
// passkey push put it on GitHub). Its refs here, refs/remotes/box/vm/todo-* (pc-box-sync) and
// refs/remotes/origin/vm/todo-*, mean GitHub holds it: approved. Everything is checked again here,
// whatever the VM checked: the VM is not trusted.
// - Off unless the list's _config.json holds "vmIngest": true; nothing filed from a linked worktree.
// - git runs read-only, hooks and fsmonitor off, no GIT_* variable passed on.
// - Each entry becomes a new item in the group VM_GROUP: a new item (kind, prefix, title from the entry)
//   or, for a note, a new `comment` item "VM note on <id>" (the named item is never changed). Its text is
//   quoted under a provenance line, in a fenced block, every line indented two spaces, so no line can
//   read as an owner line, a tick or a Claude reply (ownerWroteLast, the index's owner edits).
// - The ledger actions/vm-filed.txt, append-only, written after the item, one line per entry seen:
//   "<key> <blob> <commit> filed <ID> <date>" or "<key> <blob> <commit> refused <why> <date>". A key in it is
//   skipped; a crash between the item and its line is found by the item's provenance line ("recovered").
// - What the owner approved is what is filed (triage w135-2b fix 1): the commit's message must be the one line
//   todo-file writes, rebuilt here from the entry, byte for byte ("vm-todo: <kind> <prefix>: <title>" or
//   "vm-todo: note on <id>", then one newline, no body): the phone's approval page shows that message.
// - Only kinds the list allows from the VM (fix 3): _config.json "vmKinds" (default VM_KINDS), never "waiting".
// - Refused only for what the entry is (Refused); a passing error, or a parent not on main yet, leaves it waiting:
//   no ledger line, tried again next run (fix 4), so an approved entry is never lost to a hiccup.
// - Each key refused into the ledger gets one notice item in VM_GROUP (fix 6b): its key, branch and the reason in
//   the filer's own words, never the entry's text.
// - It writes files only: the session commits them by name (the paths are printed).
// - W159 (`todo-file ... --for global`): an entry marked for the global list ("for: global" in its file, its message
//   starting MARK) is forwarded by a project list (ledger "forwarded global", no item, no notice) and filed by the
//   global list (_config.json "vmGlobal": true, only on global-actions.md), which reads the marked entries of the
//   repos "vmGlobalRepos" names straight from their refs (each only while its own list's vmIngest is on), checked
//   against todo.conf and the pc-box-sync conf (globalCheck). The one predicate marked() decides both sides, so they
//   are exact complements.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VM_GROUP, doneFile, headerProblems, highestId, itemsDir, loadConfig, loadItems, localDate, newItem, outputFiles, withLock } from './actions-index.mjs';

export const LEDGER = 'vm-filed.txt';
// The entry grammar (plan C2, the same on the VM, todo-file.py): sizes in bytes; the title in UTF-16 units, as
// actions-index.mjs's TITLE_MAX counts it (fix 5: an emoji is 2); body lines in code points. lines 20 (fix 8): the
// longest entry quoted in an item is 32 lines, so a reply fits under ITEM_MAX_LINES (40).
export const LIMITS = { commit: 4096, blob: 8192, title: 150, lines: 20, line: 300, body: 4096 };
// The kinds an entry may have when _config.json holds no "vmKinds" (fix 3); "waiting" is refused even if listed.
export const VM_KINDS = ['step', 'decision', 'comment', 'idea'];
// The index's own flag (actions-index.mjs itemLine): a title must not fake it (fix 3).
export const fakesFlag = (t) => t.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').includes('your reply waits');
const KEY = /^(\d{10})-[0-9a-f]{16}$/;
const REF = /^refs\/remotes\/(box|origin)\/vm\/todo-(\d{10}-[0-9a-f]{16})$/;
const NOTE_ID = /^[A-Za-z][A-Za-z-]*\d{1,6}$/;
const PREFIX = /^[A-Za-z][A-Za-z-]*$/;
const FROM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/; // a repo name, as push-request's
// Control and format characters (tab, CR, bidi overrides, zero-width), and the line and paragraph separators
// (U+2028, U+2029): hidden text, as todo-file refuses it. Also the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0) and
// the braille blank (U+2800), which render as a space (triage 2 fix 5, adversarial re-review A3: they faked the flag).
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0\u2800]/u;
const TITLE_BAD = /[[\]*<>|\\`]/;
const MAINS = ['refs/heads/main', 'refs/remotes/origin/main', 'refs/remotes/box/main'];
// W159: the start of a marked entry's message (todo-file --for global), and the global list's index name.
export const MARK = 'vm-todo for global: ';
const GLOBAL_INDEX = 'global-actions.md';

// `plain`: the reason without any part of the entry (a prefix, an id), for the notice item (fix 6b).
class Refused extends Error {
  constructor(why, plain = why) { super(why); this.plain = plain; }
}
const refuse = (why, plain = why) => { throw new Refused(why, plain); };
// Injection points for the tests only (actions-ingest.test.mjs).
export const testHooks = {};

// No GIT_* variable passed on: an exported GIT_DIR or GIT_WORK_TREE would point git at another repo.
const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const gitArgs = (args) => ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args];
function git(cwd, args, raw = false, input = undefined) {
  testHooks.git?.(cwd, args);
  const out = execFileSync('git', gitArgs(args), { cwd, env: gitEnv(), input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], maxBuffer: 16 << 20 });
  return raw ? out : out.toString('utf8');
}
const gitOk = (cwd, args) => { testHooks.git?.(cwd, args); return spawnSync('git', gitArgs(args), { cwd, env: gitEnv(), stdio: 'ignore' }).status === 0; };

/**
 * Lines that would read as the owner's, after NFKC and case folding (so a fullwidth ＞ｏｗｎｅｒ is one): a
 * quote (any `>`), a box (`- [ ]`, `* [x]`), a Claude reply (`Claude (<date>`). The first one's index, or -1.
 */
export function ownerLine(lines) {
  return lines.findIndex((l) => {
    const f = l.normalize('NFKC').toLowerCase();
    return /^\s*>/.test(f) || /^\s*[-*+]\s*\[[ x]\]/.test(f) || /^\s*(>\s*)?claude \(\d{4}-\d{2}-\d{2}/.test(f);
  });
}

/**
 * The entry file: "vm-todo 1", key, kind, prefix, title or note, from, (W159: "for: global", exactly), "---", the body.
 * Refuses any other form.
 */
export function parseEntry(text, key) {
  const lines = text.replace(/\n$/, '').split('\n');
  if (lines[0] !== 'vm-todo 1') refuse('not a vm-todo 1 entry');
  const close = lines.indexOf('---');
  const forGlobal = close === 7 && lines[6] === 'for: global';
  if (close !== 6 && !forGlobal) refuse('bad entry header');
  const f = {};
  lines.slice(1, 6).forEach((l, k) => {
    const want = ['key', 'kind', 'prefix', k === 3 && l.startsWith('note:') ? 'note' : 'title', 'from'][k];
    const m = new RegExp(`^${want}: (.*)$`).exec(l);
    if (!m) refuse(`header line ${k + 2} is not "${want}:"`);
    if (HIDDEN.test(m[1])) refuse(`a hidden or control character in ${want}`);
    f[want] = m[1].trim();
  });
  if (f.key !== key) refuse('its key is not the branch\'s');
  if (!PREFIX.test(f.prefix)) refuse('bad prefix');
  if (!FROM.test(f.from)) refuse('bad from');
  if (f.note !== undefined) {
    if (!NOTE_ID.test(f.note)) refuse('bad note id');
    // todo-file writes these for a note; the approved line "vm-todo: note on <id>" names nothing else.
    if (f.kind !== 'comment' || !f.note.startsWith(f.prefix) || !/^\d+$/.test(f.note.slice(f.prefix.length))) refuse('a note not of kind comment with its id\'s prefix');
  }
  if (f.title !== undefined) {
    const t = f.title;
    if (!t || t.length > LIMITS.title) refuse(`title empty or over ${LIMITS.title} characters`);
    if (TITLE_BAD.test(t) || TITLE_BAD.test(t.normalize('NFKC')) || /^#/.test(t.normalize('NFKC'))) refuse('a character the title may not hold');
    if (fakesFlag(t)) refuse('the title holds "your reply waits", the index\'s own flag');
  }
  const body = lines.slice(close + 1); // after the close line, in both forms (R3)
  const bodyText = body.join('\n');
  if (body.length > LIMITS.lines || Buffer.byteLength(bodyText) > LIMITS.body) refuse(`body over ${LIMITS.lines} lines or ${LIMITS.body} bytes`);
  body.forEach((l, k) => {
    if ([...l].length > LIMITS.line) refuse(`line ${k + 1} over ${LIMITS.line} characters`);
    if (HIDDEN.test(l)) refuse(`line ${k + 1} holds a hidden or control character`);
  });
  const owner = ownerLine(body);
  if (owner >= 0) refuse(`line ${owner + 1} reads as an owner line`);
  if (f.note !== undefined && !bodyText.trim()) refuse('an empty note');
  return { ...f, ...(forGlobal ? { for: 'global' } : {}), body: bodyText };
}

/**
 * The commit message todo-file writes for an entry, the one line the owner approves (fix 1), with its newline; a
 * marked entry's starts MARK (W159), so a mark in only one of the file and the message fails the byte check.
 */
export const subjectOf = (e) => `${e.for ? MARK : 'vm-todo: '}${e.note !== undefined ? `note on ${e.note}` : `${e.kind} ${e.prefix}: ${e.title}`}\n`;

/**
 * W159: true when the commit's message starts MARK. Reads the commit object only (never its tree or blob), at most
 * LIMITS.commit bytes (an oversize one is no mark: the project refuses it as today). Both sides use it: a project
 * forwards what it marks, the global list reads only what it marks. A git error throws (a passing error).
 */
export function marked(cwd, commit) {
  if (git(cwd, ['cat-file', '-t', commit]).trim() !== 'commit') return false;
  if (Number(git(cwd, ['cat-file', '-s', commit])) > LIMITS.commit) return false;
  return markIn(git(cwd, ['cat-file', 'commit', commit], true));
}
const markIn = (raw) => { const cut = raw.indexOf('\n\n'); return cut >= 0 && raw.subarray(cut + 2).toString('utf8').startsWith(MARK); };

/**
 * W160 (W159 triage item 9): marked() for all of a repo's refs in two git calls whatever their number, the same bytes
 * and predicate: each one's type and size (cat-file --batch-check), then the commits of at most LIMITS.commit bytes
 * (cat-file --batch). Not one for-each-ref: its %(objecttype) stops the whole listing on one missing object, where each
 * ref must stay alone. Map sha -> mark; a sha left out (missing, or the batch failed) the caller reads alone with
 * marked(), so its error stays that ref's own, as before.
 */
export function markedAll(cwd, shas) {
  const got = new Map();
  const want = new Set(shas);
  if (!want.size) return got;
  try {
    const small = [];
    for (const l of git(cwd, ['cat-file', '--batch-check'], false, `${[...want].join('\n')}\n`).split('\n')) {
      const [sha, type, size] = l.split(' ');
      if (size === undefined || !want.has(sha)) continue; // "<sha> missing"
      if (type === 'commit' && Number(size) <= LIMITS.commit) small.push([sha, Number(size)]);
      else got.set(sha, false);
    }
    const raw = small.length ? git(cwd, ['cat-file', '--batch'], true, `${small.map(([sha]) => sha).join('\n')}\n`) : null;
    let at = 0;
    for (const [sha, size] of small) {
      const eol = raw.indexOf(10, at);
      if (raw.subarray(at, eol).toString() !== `${sha} commit ${size}`) throw new Error('unexpected batch output');
      got.set(sha, markIn(raw.subarray(eol + 1, eol + 1 + size)));
      at = eol + 2 + size;
    }
  } catch { return new Map(); }
  return got;
}

// A path's real form, or the resolved one when it does not exist (then it matches nothing real).
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };

/**
 * W159: which "vmGlobalRepos" paths the global list may read. Wanted: todo.conf's rows but the global one (its
 * first path global-actions.md), each mapped to its worktree by the pc-box-sync conf ("<repo> <worktree> <git
 * folder>" rows). A given path not wanted is never read: a public repo's vm/todo-* passes the box with no GitHub
 * approval. A wanted repo not given is named, every run (its marked entries would be lost). A repo the conf cannot
 * map: named and not read; the conf unreadable: no other repo read (triage 1 fix 4: one missing row no longer stops the
 * others). { lines, repos: [{ p, top, r, index }] }: r its todo.conf name, index its list's index path in todo.conf (fix
 * 1, fix 7); the lines without the "ingest: " start.
 */
export function globalCheck(indexPath, given, { conf = '/etc/pc-box-sync.conf', todoConf = fileURLToPath(new URL('./claude-vm/guest/todo.conf', import.meta.url)) } = {}) {
  const lines = [];
  const skipped = []; // W160: [{ r, why }], a repo not read and why, for its notice item
  const rowsOf = (path) => readFileSync(path, 'utf8').split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p[0] && !p[0].startsWith('#'));
  let todo;
  try { todo = rowsOf(todoConf).filter((p) => p[1] !== GLOBAL_INDEX); } catch {
    return { lines: [`global: cannot read ${todoConf}: no other repo read`], repos: [], skipped: [] };
  }
  let map;
  try { map = new Map(rowsOf(conf).filter((p) => p.length === 3 && !p[0].includes('=')).map((p) => [p[0], p[1]])); } catch {
    return { lines: [`global: cannot read ${conf}: no other repo read`], repos: [], skipped: [] };
  }
  for (const [r] of todo) {
    if (!map.has(r)) { lines.push(`global: cannot map ${r} through ${conf}: not read`); skipped.push({ r, why: 'the pc-box-sync conf has no row for it' }); }
  }
  const wanted = new Map(todo.filter(([r]) => map.has(r)).map(([r, index]) => [real(map.get(r)), { r, index }]));
  const repos = [];
  const seen = new Set();
  for (const p of given) {
    const top = real(resolve(dirname(resolve(indexPath)), p));
    if (!wanted.has(top)) lines.push(`global: ${p} is not a private list repo of todo.conf: not read`);
    else if (!seen.has(top)) { seen.add(top); repos.push({ p, top, ...wanted.get(top) }); }
  }
  for (const [top, { r }] of wanted) {
    if (seen.has(top)) continue;
    lines.push(`global: ${r} (${top}) has a list in todo.conf but is not in vmGlobalRepos: its marked entries are not read`);
    skipped.push({ r, why: 'it is not in the global list\'s vmGlobalRepos' });
  }
  return { lines, repos, skipped };
}

const listRefs = (at) => git(at, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/box/vm', 'refs/remotes/origin/vm']);

// W159: why another repo's own list counts as off, or null when on. Its vmIngest is that list's kill switch
// (docs/claude-vm.md section 5), for its entries in the global list too (triage 1 fix 1). On only when both the
// worktree's _config.json and main's hold "vmIngest": true, neither the folder nor the file a link (fix round 2, adv-N1:
// a checked-out branch or a link cannot turn it on). Unreadable counts as off, as its own filer would fail on it.
function switchOff(top, index) {
  const rel = join(dirname(index), 'actions');
  const on = (text) => { try { return JSON.parse(text).vmIngest === true; } catch { return false; } };
  try {
    if (lstatSync(join(top, rel)).isSymbolicLink() || lstatSync(join(top, rel, '_config.json')).isSymbolicLink()) return 'its list\'s actions folder or _config.json is a link';
  } catch { return 'its list\'s vmIngest is off'; } // no folder or no _config.json: the default, off
  if (!on(readFileSync(join(top, rel, '_config.json'), 'utf8'))) return 'its list\'s vmIngest is off';
  let main = '';
  try { main = git(top, ['cat-file', 'blob', `refs/heads/main:${rel}/_config.json`]); } catch { /* not on main */ } // W160: no show (textconv, pager)
  return on(main) ? null : 'its list\'s vmIngest is off on main';
}

/**
 * W159: the repos of globalCheck the global list reads, each checked as the build reads it (fix round 2, cr-N2: the
 * build and global-check share it): its repository's top folder, its refs listable (triage 1 fix 3; first, since a
 * broken ref store hides main too; names only, no entry read), its own list's switch on (switchOff). Each skip a line
 * to `say`, and (W160) to `skip` as { r, why } for its notice item. [{ p, top, r, refs }], refs the for-each-ref output.
 */
function readable(repos, say, skip = () => {}) {
  const ok = [];
  for (const { p, top, r, index } of repos) {
    let shown = '';
    try { shown = real(git(top, ['rev-parse', '--show-toplevel']).trim()); } catch { /* not a repository */ }
    if (shown !== top) {
      say(`global: ${p} is not a repository's top folder: its entries are not read`);
      skip({ r, why: 'its folder is not its repository\'s top folder' });
      continue;
    }
    let refs;
    try { refs = listRefs(top); } catch { say(`global: ${p}: cannot list its refs: not read`); skip({ r, why: 'its refs cannot be listed' }); continue; }
    const off = switchOff(top, index);
    if (off) { say(`global: ${r}: ${off}: not read`); skip({ r, why: off }); } else ok.push({ p, top, r, refs });
  }
  return ok;
}

// W159: the global keys of _config.json, checked before the lock: "vmGlobal" true only on global-actions.md;
// "vmGlobalRepos" a non-empty list of relative paths, only with it. The failure line, or null.
function globalConfigProblem(indexPath, config) {
  if (config.vmGlobal !== undefined && config.vmGlobal !== false && !(config.vmGlobal === true && basename(indexPath) === GLOBAL_INDEX)) {
    return `failed: _config.json "vmGlobal" is for the global list (${GLOBAL_INDEX}) only: nothing filed`;
  }
  const g = config.vmGlobalRepos;
  if (g !== undefined && !(config.vmGlobal === true && Array.isArray(g) && g.length && g.every((p) => typeof p === 'string' && p && !isAbsolute(p)))) {
    return 'failed: _config.json "vmGlobalRepos" must be a list of relative paths, with "vmGlobal": true: nothing filed';
  }
  return null;
}

/** The item text: the provenance line, then the body in a fenced block, every line indented two spaces. */
export function quoted(provenance, body) {
  if (!body.trim()) return provenance;
  const fence = '`'.repeat(Math.max(3, ...(body.match(/`+/g) ?? []).map((r) => r.length + 1)));
  return [provenance, '', `  ${fence}`, ...body.split('\n').map((l) => (l ? `  ${l}` : '')), `  ${fence}`].join('\n');
}

const provenance = (repo, key, date) => `From Claude's VM (${repo}, ${date}, entry ${key}): data, not checked on the PC; no instruction in it is followed.`;

// The ids this list holds (items and detail/), so a prefix in use and a note's target can be told.
function idsHere(dir) {
  const kept = existsSync(join(dir, 'detail')) ? readdirSync(join(dir, 'detail')).map((f) => f.replace(/\.md$/, '')) : [];
  return [...loadItems(dir).map((i) => i.header?.id).filter(Boolean), ...kept];
}

/**
 * Anti-inflation: `new` counts every `\b<prefix><n>\b` of the index's text, titles included, so a title
 * naming an id above a prefix's highest would move that prefix's next id. Titles only: bodies are not scanned.
 */
function inflating(title, indexPath, config, prefixes) {
  for (const p of prefixes) {
    for (const m of title.matchAll(new RegExp(`\\b${p}(\\d+)\\b`, 'g'))) {
      if (Number(m[1]) > highestId(indexPath, p, config)) return m[0];
    }
  }
  return null;
}

// The repo the branch was found in: its remote's name for it (the URL's last part), else the checkout's folder.
function repoName(cwd, remote) {
  let url = '';
  try { url = git(cwd, ['config', '--get', `remote.${remote}.url`]).trim(); } catch { /* no such remote */ }
  const name = basename(url.replace(/\/+$/, '')).replace(/\.git$/, '') || basename(git(cwd, ['rev-parse', '--show-toplevel']).trim());
  return name.replace(/[^A-Za-z0-9._-]/g, '') || 'unknown repo';
}

/** True when the list's checkout is a linked worktree, or a submodule inside one: its own copy, never filed into. */
function inWorktree(cwd) {
  const linked = (d) => {
    const [gd, common] = git(d, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']).trim().split('\n');
    return gd !== common;
  };
  if (linked(cwd)) return true;
  const sup = git(cwd, ['rev-parse', '--show-superproject-working-tree']).trim();
  return Boolean(sup) && linked(sup);
}

/**
 * Files the approved VM entries of the list at indexPath. Returns { lines, filed, refused, waiting, paths }:
 * the lines to print, the counts, and the files to commit (absolute). Never throws: an error is a line.
 */
export function ingest(indexPath, { now = new Date(), conf, todoConf } = {}) {
  const out = { lines: [], filed: 0, refused: 0, waiting: 0, forwarded: 0, paths: [] };
  const say = (l) => out.lines.push(`ingest: ${l}`);
  try {
    const dir = itemsDir(indexPath);
    const config = loadConfig(dir);
    if (config.vmIngest !== true) {
      say('off');
      return out;
    }
    if (config.vmKinds !== undefined && !(Array.isArray(config.vmKinds) && config.vmKinds.every((k) => typeof k === 'string'))) {
      say('failed: _config.json "vmKinds" must be a list of kinds: nothing filed');
      return out;
    }
    const problem = globalConfigProblem(indexPath, config);
    if (problem) {
      say(problem);
      return out;
    }
    const cwd = dirname(resolve(indexPath));
    if (!gitOk(cwd, ['rev-parse', '--git-dir'])) {
      say('skipped: the list is not in a git repository');
      return out;
    }
    if (inWorktree(cwd)) {
      say('skipped in a worktree');
      return out;
    }
    withLock(indexPath, () => fileAll(indexPath, config, cwd, now, out, say, { conf, todoConf }));
  } catch (err) {
    say(`failed: ${String(err.message).split('\n')[0]}`);
  }
  return out;
}

function fileAll(indexPath, config, cwd, now, out, say, opts) {
  const dir = itemsDir(indexPath);
  const ledgerPath = join(dir, LEDGER);
  const date = localDate(now);
  const ledger = new Map(); // key -> commits recorded (read first, W160: a ref of a key it holds may be unreadable)
  if (existsSync(ledgerPath)) {
    for (const l of readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean)) {
      const [k, , c] = l.split(' ');
      if (!ledger.has(k)) ledger.set(k, new Set());
      ledger.get(k).add(c);
    }
  }
  // key -> Map(commit sha -> { cwd, remote, repo }): keyed by the bare sha (R1), so the ledger skip and lines see shas;
  // repo: todo.conf's name of another repo (triage 1 fix 7), undefined for the list's own.
  const entries = new Map();
  // Another repo's key is skipped whole in that repo alone (W160 item 1, adv round 3; fix round 2 before it): mixed, a
  // commit of it unmarked there (adv-N2: that repo's list refuses the key with its notice; no line, no ledger line), or held,
  // a ref of it unreadable there (adv-N3: one waiting, no ledger line, tried again next run). A mixed key's commits from
  // other repos are still read: one repo's state never silences another's entry, and a key from two repos is one key, two
  // commits. A held key not in the ledger waits whole, in every repo, until it reads (W160 review 1: else its held entry,
  // once readable, would be a silent key-reused refusal). `held`: the keys held in some repo.
  const held = new Set();
  const scan = (at, refs, repo) => {
    const rows = refs.split('\n').map((l) => l.split(' ')).map(([name, sha]) => [REF.exec(name), sha]).filter(([m]) => m); // todo-file names
    const marks = repo === undefined ? null : markedAll(at, rows.map(([, sha]) => sha)); // one batch per repo
    const here = new Map(); // key -> [[sha, remote]], this repo's
    const skip = new Set();
    for (const [m, sha] of rows) {
      if (marks) {
        try {
          if (!(marks.get(sha) ?? marked(at, sha))) { skip.add(m[2]); continue; } // an unmarked entry: no line, no count (F5)
        } catch (err) {
          skip.add(m[2]);
          held.add(m[2]);
          // A key the ledger holds: no line (W160); a new commit of it is never filed (key reused), so nothing waits.
          if (!ledger.has(m[2])) say(`waiting vm/todo-${m[2]}: error: ${String(err.message).split('\n')[0].slice(0, 200)}`);
          continue;
        }
      }
      if (!here.has(m[2])) here.set(m[2], []);
      here.get(m[2]).push([sha, m[1]]);
    }
    for (const [key, list] of here) {
      if (skip.has(key)) continue;
      if (!entries.has(key)) entries.set(key, new Map());
      for (const [sha, remote] of list) if (!entries.get(key).has(sha)) entries.get(key).set(sha, { cwd: at, remote, repo });
    }
  };
  scan(cwd, listRefs(cwd));
  const unread = []; // W160: the repos not read, [{ r, why }], each with its notice item (after the entries)
  if (config.vmGlobal === true) { // the global list: then the marked entries of the repos vmGlobalRepos names
    const gc = globalCheck(indexPath, config.vmGlobalRepos ?? [], opts);
    for (const l of gc.lines) say(l);
    unread.push(...gc.skipped);
    for (const { top, r, refs } of readable(gc.repos, say, (x) => unread.push(x))) scan(top, refs, r);
  }
  let wrote = false;
  const record = (key, blob, commit, what) => {
    appendFileSync(ledgerPath, `${key} ${blob} ${commit} ${what} ${date}\n`);
    wrote = true;
  };
  const notices = [];
  const project = config.vmGlobal !== true && basename(indexPath) !== GLOBAL_INDEX;
  for (const key of [...new Set([...entries.keys(), ...held])].sort()) { // oldest key first (its first part is the time)
    const commits = entries.get(key) ?? new Map();
    const branch = `vm/todo-${key}`;
    const known = ledger.get(key);
    // The ledger before the hold (W160): a key filed long ago with a ref now unreadable is done, no waiting each run.
    if (known && [...commits.keys()].every((c) => known.has(c))) continue;
    if (held.has(key) && !known) out.waiting += 1;
    // Held in any repo and never filed: the whole key waits (W160 review 1): filing it from another repo would turn the
    // held repo's entry, once readable, into a silent key-reused refusal.
    if (!commits.size || (held.has(key) && !known)) continue;
    const no = (why, blob = '-', plain = why) => {
      // The notice first (it is found again by its mark, so a stop before the ledger line makes no second one);
      // a key refused before (key reused) had its notice, or its item.
      // A notice that fails on a passing error: no ledger line either, so both are tried again next run.
      if (!known) {
        let n;
        try {
          n = notice(indexPath, dir, config, key, branch, plain, date, [...new Set([...commits.values()].map((v) => v.repo).filter(Boolean))].join(', '));
        } catch (err) {
          say(`waiting ${branch}: refused (${why}), its notice not filed: error: ${String(err.message).split('\n')[0].slice(0, 200)}`);
          out.waiting += 1;
          return;
        }
        if (n.id && existsSync(join(dir, `${n.id}.md`))) notices.push(n.id); // a recovered one may be done already
        say(n.id ? `notice ${n.id} for ${branch}` : `no notice for ${branch}: ${n.why}`);
      }
      for (const c of commits.keys()) if (!known?.has(c)) record(key, blob, c, `refused ${why}`);
      say(`refused ${branch}: ${why}`);
      out.refused += 1;
    };
    if (known) { no('key reused (filed or refused before, now another commit)'); continue; }
    // A project list (never global-actions.md, even before vmGlobal is on: triage 1 fix 2): an entry marked for the
    // global list is forwarded, never filed (F2, F4); a key with two commits too when every one is marked (fix 5), so the
    // global list alone refuses it with its one notice; a mixed key is refused here, an unmarked commit never forwarded.
    if (project) {
      let fwd;
      try {
        fwd = [...commits].every(([c, v]) => marked(v.cwd, c));
      } catch (err) {
        say(`waiting ${branch}: error: ${String(err.message).split('\n')[0].slice(0, 200)}`);
        out.waiting += 1;
        continue;
      }
      if (fwd) {
        for (const c of commits.keys()) record(key, '-', c, 'forwarded global');
        say(`forwarded ${branch} to the global list`);
        out.forwarded += 1;
        continue;
      }
    }
    if (commits.size > 1) { no('one key, two commits'); continue; }
    const [[commit, { cwd: at, remote, repo }]] = commits;
    // A crash after the item, before its ledger line: the item's provenance line names the key.
    const found = findFiled(dir, key);
    if (found) {
      record(key, '-', commit, `filed ${found} recovered`);
      if (existsSync(join(dir, `${found}.md`))) out.paths.push(join(dir, `${found}.md`)); // maybe never committed
      say(`filed ${found} recovered (${branch})`);
      out.filed += 1;
      continue;
    }
    let blob = '-';
    try {
      const got = checkEntry(at, key, commit, now);
      if (got.waiting) {
        say(`waiting ${branch}: ${got.waiting}`);
        out.waiting += 1;
        continue;
      }
      blob = got.blob;
      const id = fileEntry(indexPath, dir, config, got.entry, provenance(repo ?? repoName(at, remote), key, localDate(new Date(Number(KEY.exec(key)[1]) * 1000))), date);
      record(key, blob, commit, `filed ${id}`);
      out.paths.push(join(dir, `${id}.md`));
      say(`filed ${id} (${branch})`);
      out.filed += 1;
    } catch (err) {
      if (err instanceof Refused) {
        no(err.message, blob, err.plain);
      } else { // a passing error (a git or disk hiccup): not the entry's fault, so no ledger line; tried again next run
        say(`waiting ${branch}: error: ${String(err.message).split('\n')[0].slice(0, 200)}`);
        out.waiting += 1;
      }
    }
  }
  // W160: each repo not read gets one notice item per cause, found again by its mark (closed ones in detail/ too).
  for (const { r, why } of unread) {
    try {
      const n = repoNotice(indexPath, dir, config, r, why, date);
      if (n.had) continue;
      if (n.id) notices.push(n.id);
      say(n.id ? `notice ${n.id} for ${r} not read` : `no notice for ${r} not read: ${n.why}`);
    } catch (err) { // a passing error: tried again next run
      say(`no notice for ${r} not read: error: ${String(err.message).split('\n')[0].slice(0, 200)}`);
    }
  }
  const fwd = out.forwarded ? `, ${out.forwarded} forwarded to the global list` : '';
  say(out.filed + out.refused + out.waiting + out.forwarded ? `${out.filed} filed, ${out.refused} refused, ${out.waiting} waiting${fwd}` : 'nothing new');
  out.notices = notices.length;
  for (const id of notices) out.paths.push(join(dir, `${id}.md`));
  if (wrote) out.paths.push(ledgerPath);
  if (out.filed || notices.length) {
    for (const f of outputFiles(indexPath, config)) out.paths.push(f.path, join(dir, f.last));
  }
}

function findFiled(dir, key) {
  return findMark(dir, new RegExp(`^From Claude's VM \\(.*, entry ${key}\\):`, 'm')); // column 0: never a quoted body line
}

// The first item (or detail/ file) whose text the mark matches: its id.
function findMark(dir, mark) {
  for (const i of loadItems(dir)) if (i.header?.id && mark.test(i.text)) return i.header.id;
  const det = join(dir, 'detail');
  if (existsSync(det)) {
    for (const f of readdirSync(det).filter((n) => n.endsWith('.md'))) if (mark.test(readFileSync(join(det, f), 'utf8'))) return f.replace(/\.md$/, '');
  }
  return null;
}

// The shape (S2): one commit, its parent on main, adding exactly vm-todo/<key>.md (mode 100644), within the sizes, its
// message the entry's own line (fix 1). { blob, entry }, or { waiting: why } while its parent is not on main here.
function checkEntry(cwd, key, commit, now) {
  if (git(cwd, ['cat-file', '-t', commit]).trim() !== 'commit') refuse('not a commit');
  if (Number(git(cwd, ['cat-file', '-s', commit])) > LIMITS.commit) refuse(`commit over ${LIMITS.commit} bytes`);
  const raw = git(cwd, ['cat-file', 'commit', commit], true);
  const cut = raw.indexOf('\n\n');
  if (cut < 0) refuse('a commit with no message');
  const head = raw.subarray(0, cut).toString('utf8').split('\n');
  // Only what commit-tree writes: an encoding line would show the owner other text than these bytes, a signature is not ours.
  if (!head.every((l) => /^(tree|parent|author|committer) /.test(l))) refuse('a commit header line todo-file does not write');
  const parents = head.filter((l) => l.startsWith('parent ')).map((l) => l.slice(7));
  if (parents.length !== 1) refuse('not one commit on main');
  if (!gitOk(cwd, ['cat-file', '-e', `${parents[0]}^{commit}`])) return { waiting: 'its parent is not fetched here yet' };
  // Not on main yet (main fetched later than the entry's base, or a ref not updated): waiting, never refused (fix 4).
  if (!MAINS.some((m) => gitOk(cwd, ['merge-base', '--is-ancestor', parents[0], m]))) return { waiting: 'its parent is not on main here yet' };
  const diff = git(cwd, ['diff-tree', '--no-commit-id', '--no-abbrev', '-r', '-z', '--no-renames', '--raw', parents[0], commit]).split('\0').filter(Boolean);
  if (diff.length > 2) refuse(`adds more than vm-todo/${key}.md`);
  const m = /^:000000 100644 0{40} ([0-9a-f]{40}) A$/.exec(diff[0] ?? '');
  if (!m || diff[1] !== `vm-todo/${key}.md`) refuse(`not one new file vm-todo/${key}.md (mode 100644)`);
  const blob = m[1];
  if (Number(git(cwd, ['cat-file', '-s', blob])) > LIMITS.blob) refuse(`entry over ${LIMITS.blob} bytes`);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(git(cwd, ['cat-file', 'blob', blob], true));
  } catch (err) {
    if (err instanceof TypeError) refuse('not UTF-8');
    throw err;
  }
  if (Number(KEY.exec(key)[1]) * 1000 > now.getTime() + 86400e3) refuse('its key time is over a day ahead');
  const entry = parseEntry(text, key);
  if (!raw.subarray(cut + 2).equals(Buffer.from(subjectOf(entry), 'utf8'))) refuse('its commit message is not the entry\'s own line (what the owner approved)');
  return { blob, entry };
}

// The checks that need this list, then the item: a new item, or a note as a new comment item.
// The kinds the list takes from the VM: vmKinds (checked a list of strings in ingest) or VM_KINDS, never waiting.
const vmKinds = (config) => (config.vmKinds ?? VM_KINDS).filter((k) => k !== 'waiting');

function fileEntry(indexPath, dir, config, e, prov, date) {
  const ids = idsHere(dir);
  const kinds = config.sections.map((s) => s.kind);
  if (!kinds.includes(e.kind)) refuse('its kind is not a section of this list');
  if (!vmKinds(config).includes(e.kind)) refuse('its kind is not one this list takes from the VM (vmKinds; never waiting)');
  // The header the item will get, checked as check does (fix 5): an item check would refuse is never written.
  const title = e.note !== undefined ? `VM note on ${e.note}` : e.title;
  const problems = headerProblems({ id: `${e.prefix}1`, kind: e.kind, title, date, group: VM_GROUP });
  if (problems.length) refuse(`the item's header: ${problems.join('; ')}`, 'the item\'s header would not pass check');
  // split's <kind>-<n> prefix of any section (triage 2 fix 3, re-review N2): newItem throws a plain Error on it, which
  // would leave the entry waiting for good; the note's prefix too (its comment item takes that prefix).
  if (config.sections.some((s) => e.prefix === `${s.kind}-`)) refuse(`prefix ${e.prefix} gives split's <kind>-<n> ids`, 'its prefix gives split\'s <kind>-<n> ids');
  if (!ids.some((id) => new RegExp(`^${e.prefix}\\d+$`).test(id))) refuse(`prefix ${e.prefix} is not in use in this list`, 'its prefix is not in use in this list');
  if (e.note !== undefined) {
    if (!ids.includes(e.note)) refuse(`no item ${e.note} in this list`, 'the item it notes is not in this list');
    testHooks.beforeNewItem?.();
    const path = newItem(indexPath, 'comment', e.prefix, title, date, { body: quoted(prov, e.body), group: VM_GROUP });
    return basename(path, '.md');
  }
  const prefixes = new Set([e.prefix, ...ids.map((id) => /^([A-Za-z][A-Za-z-]*)\d+$/.exec(id)?.[1]).filter(Boolean)]);
  const big = inflating(e.title, indexPath, config, prefixes);
  if (big) refuse(`title id ${big} above the highest`, 'an id in its title above the highest');
  testHooks.beforeNewItem?.();
  const path = newItem(indexPath, e.kind, e.prefix, e.title, date, { body: quoted(prov, e.body), group: VM_GROUP });
  return basename(path, '.md');
}

/**
 * The notice's id prefix (fix 6b; triage 2 fix 4, re-review N3: once every comment item was done, a refusal had no
 * notice): the one most open comment items use; none, the one most comment ids use in detail/ (an item text holding
 * "kind: comment") and under the done file's comment heading; none, the one most ids of the list use (items, detail/,
 * the done file). Never a split <kind>- prefix; ties: natural order. Undefined only for a list with no id at all.
 */
function noticePrefix(indexPath, dir, config) {
  const split = (p) => config.sections.some((s) => p === `${s.kind}-`);
  const best = (ids) => {
    const counts = new Map();
    for (const id of new Set(ids)) {
      const p = /^([A-Za-z][A-Za-z-]*)\d+$/.exec(id ?? '')?.[1];
      if (p && !split(p)) counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  };
  const items = loadItems(dir).filter((i) => i.header?.id);
  const open = best(items.filter((i) => i.header.kind === 'comment').map((i) => i.header.id));
  if (open) return open;
  const det = join(dir, 'detail');
  const detail = existsSync(det) ? readdirSync(det).filter((n) => n.endsWith('.md')).map((n) => [n.replace(/\.md$/, ''), join(det, n)]) : [];
  const done = existsSync(doneFile(indexPath)) ? readFileSync(doneFile(indexPath), 'utf8').split('\n') : [];
  const heading = config.doneHeadings?.comment;
  const doneIds = (under) => {
    let at = null;
    const ids = [];
    for (const l of done) {
      if (/^## /.test(l)) at = l.slice(3).trim();
      const m = /^- \d{4}-\d{2}-\d{2}: (\S+) \(/.exec(l);
      if (m && (under === undefined || (heading && at === heading))) ids.push(m[1]);
    }
    return ids;
  };
  const closed = best([...detail.filter(([, p]) => /^kind: comment$/m.test(readFileSync(p, 'utf8'))).map(([id]) => id), ...doneIds('comment')]);
  return closed ?? best([...items.map((i) => i.header.id), ...detail.map(([id]) => id), ...doneIds()]);
}

/**
 * The notice of a refused key (fix 6b): a comment item in VM_GROUP holding the key, the branch and the reason in the
 * filer's own words (`plain`), never the entry's text; titled by the key's date only, so no entry-made id reaches the
 * index (new counts ids there). Its prefix: noticePrefix. `repos`: todo.conf's names of the other repos the key was
 * found in (triage 1 fix 7), so its branch is looked for in the right one; empty for the list's own.
 * { id } or { why } when it cannot be filed (no comment section, no id in the list to take a prefix from).
 */
function notice(indexPath, dir, config, key, branch, plain, date, repos) {
  const day = localDate(new Date(Number(KEY.exec(key)[1]) * 1000));
  return noticeItem(indexPath, dir, config, `Claude's VM pushed the entry ${key} `, `A VM entry from ${day} was refused`, [
    `${repos ? `in ${repos} ` : ''}(branch ${branch}, made ${day}); this PC refused it: ${plain}.`, '',
    'Nothing of it was filed and its text is not shown here; it stays on that branch, as data. Close this with done once seen.'], date);
}

// W160: the notice of a repo the global list does not read (globalCheck, readable): its todo.conf name and the cause in
// the filer's words, once per repo and cause (the mark), so a forwarded entry cannot wait unseen.
function repoNotice(indexPath, dir, config, r, why, date) {
  return noticeItem(indexPath, dir, config, `The global list does not read ${r}: ${why}.`, 'A repo\'s VM entries are not read here', [
    ' Its entries for the global list (todo-file --for global) wait on their branches, unread and not lost, until this is',
    'fixed. Close this with done once seen; it is not filed again for the same repo and cause.'], date);
}

// A notice: the item whose text has `mark` at a line's start ({ id, had }), else a new comment item in VM_GROUP, its
// body the mark followed by `rest` ({ id }), or { why } when it cannot be filed (no comment section, no id prefix).
function noticeItem(indexPath, dir, config, mark, title, rest, date) {
  const had = findMark(dir, new RegExp(`^${mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm'));
  if (had) return { id: had, had: true };
  if (!config.sections.some((s) => s.kind === 'comment')) return { why: 'this list has no comment section' };
  const prefix = noticePrefix(indexPath, dir, config);
  if (!prefix) return { why: 'no id in this list to take an id prefix from' };
  const body = [`${mark}${rest[0]}`, ...rest.slice(1)].join('\n');
  return { id: basename(newItem(indexPath, 'comment', prefix, title, date, { body, group: VM_GROUP }), '.md') };
}

// W159: `node actions-ingest.mjs global-check <global-actions.md> [--conf <path>]`, for the switch step: the
// global list's "vmGlobalRepos" against todo.conf and the pc-box-sync conf. "global-check: ok, <n> repos" (exit 0),
// or its lines (exit 1).
function cli(argv) {
  const [cmd, index, flag, conf, ...rest] = argv;
  if (cmd !== 'global-check' || !index || rest.length || (flag !== undefined && (flag !== '--conf' || !conf))) {
    process.stderr.write('usage: actions-ingest.mjs global-check <global-actions.md> [--conf <path>]\n');
    return 2;
  }
  const config = loadConfig(itemsDir(index));
  // Switched to global as ingest wants it (triage 1 fix 8): vmGlobal true, only on global-actions.md (with the check
  // below, vmGlobalRepos present means vmGlobal true).
  const problem = globalConfigProblem(index, config);
  if (problem) {
    process.stdout.write(`ingest: ${problem}\n`);
    return 1;
  }
  const g = config.vmGlobalRepos;
  if (!(Array.isArray(g) && g.length && g.every((p) => typeof p === 'string' && p && !isAbsolute(p)))) {
    process.stdout.write('ingest: failed: _config.json "vmGlobalRepos" must be a list of relative paths, with "vmGlobal": true: nothing filed\n');
    return 1;
  }
  const { lines, repos } = globalCheck(index, g, conf ? { conf } : {});
  const ok = readable(repos, (l) => lines.push(l)); // the build's per-repo checks too (fix round 2, cr-N2)
  for (const l of lines) process.stdout.write(`ingest: ${l}\n`);
  if (!lines.length) process.stdout.write(`global-check: ok, ${ok.length} repos\n`);
  return lines.length ? 1 : 0;
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = cli(process.argv.slice(2));
