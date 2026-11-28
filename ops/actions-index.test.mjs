// Tests of the actions index: node --test ops/actions-index.test.mjs. Temp folders only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { URL, fileURLToPath } from 'node:url';
import {
  DEFAULT_CONFIG, END, START, build, check, doneItem, formatItem, headerProblems, loadConfig, newItem, ownerWroteLast, parseItem,
  split, titleOf,
} from './actions-index.mjs';

function setup(items, config) {
  const root = mkdtempSync(join(tmpdir(), 'actions-index-'));
  const dir = join(root, 'actions');
  mkdirSync(dir);
  if (config) writeFileSync(join(dir, '_config.json'), JSON.stringify(config));
  for (const [file, text] of Object.entries(items)) writeFileSync(join(dir, file), text);
  const index = join(root, 'actions.md');
  writeFileSync(index, `# Actions\n\nIntro.\n\n${START}\n${END}\n\n## F. Work log\n\n- a line\n`);
  return { root, dir, index };
}

const item = (id, kind, extra = '', body = 'Body.') =>
  `---\nid: ${id}\nkind: ${kind}\ntitle: Title ${id}\ndate: 2026-11-28\n${extra}---\n\n${body}\n`;

const read = (dir, f) => readFileSync(join(dir, f), 'utf8');
const region = (index) => readFileSync(index, 'utf8').split(START)[1];
function edited(index, fn) {
  writeFileSync(index, fn(readFileSync(index, 'utf8')));
}

test('an item round-trips through parse and format', () => {
  const text = item('C1', 'decision', 'blocks: step 3\n');
  const { header, body } = parseItem(text);
  assert.equal(header.blocks, 'step 3');
  assert.equal(formatItem(header, body), text);
});

test('bad headers are named', () => {
  assert.throws(() => parseItem('no header'), /no header/);
  assert.throws(() => parseItem('---\nid: A\nfoo: b\n---\n'), /unknown header field/);
  assert.deepEqual(headerProblems({ id: 'A 1', kind: 'step', title: 'x', date: '28-11-2026' }),
    ['bad id: A 1', 'bad date (YYYY-MM-DD): 28-11-2026']);
  assert.deepEqual(headerProblems({}), ['missing id', 'missing kind', 'missing title', 'missing date']);
});

test('the index lists items by section, group order, then order and id', () => {
  const { index } = setup({
    'S10.md': item('S10', 'step', 'group: Later\n'),
    'S2.md': item('S2', 'step', 'group: Now\norder: 5\n'),
    'S1.md': item('S1', 'step', 'group: Now\norder: 7\n'),
    'C9.md': item('C9', 'decision', 'blocks: S1\n'),
  }, { sections: [
    { kind: 'step', heading: 'A. Steps', checkbox: true, groups: ['Now', 'Later'] },
    { kind: 'decision', heading: 'C. Decisions' },
    { kind: 'idea', heading: 'E. Ideas' },
  ] });
  const out = build(index);
  const lines = out.split('\n').filter((l) => l.startsWith('- ') || l.startsWith('#'));
  assert.deepEqual(lines, [
    '# Actions',
    '## A. Steps',
    '### Now',
    '- [ ] [S2](actions/S2.md) Title S2 (2026-11-28)',
    '- [ ] [S1](actions/S1.md) Title S1 (2026-11-28)',
    '### Later',
    '- [ ] [S10](actions/S10.md) Title S10 (2026-11-28)',
    '## C. Decisions',
    '- [C9](actions/C9.md) Title C9 (blocks S1; 2026-11-28)',
    '## E. Ideas',
    '## F. Work log',
    '- a line',
  ]);
  assert.match(out, /## E\. Ideas\n\nNone open\./);
  assert.deepEqual(check(index), []);
});

test('a reply and a tick written in the index move into the item', () => {
  const { dir, index } = setup({ 'S1.md': item('S1', 'step'), 'C1.md': item('C1', 'decision') });
  build(index);
  edited(index, (t) => t.replace('- [ ] [S1]', '- [x] [S1]'));
  assert.deepEqual(check(index), ['owner edits wait in actions/S1.md: run build']);
  edited(index, (t) => t.replace(/(- \[C1\].*\n)/, '$1> owner: yes, go.\n'));
  assert.deepEqual(check(index), ['owner edits wait in actions/S1.md, actions/C1.md: run build']);
  const out = build(index);
  assert.match(readFileSync(join(dir, 'S1.md'), 'utf8'), /status: done/);
  const c1 = readFileSync(join(dir, 'C1.md'), 'utf8');
  assert.match(c1, /Body\.\n\n> owner: yes, go\.\n$/);
  assert.match(out, /- \[C1\].*\*\*\(your reply waits\)\*\*/);
  assert.ok(!out.split(START)[1].includes('> owner'));
  assert.deepEqual(check(index), []);
});

test('a renamed item leaves no false reply under its old line', () => {
  const { dir, index } = setup({ 'C1.md': item('C1', 'comment'), 'C2.md': item('C2', 'comment'), 'E1.md': item('E1', 'idea') });
  build(index);
  rmSync(join(dir, 'C2.md'));
  writeFileSync(join(dir, 'D2.md'), item('D2', 'comment'));
  // Deleted by hand, C2 would be free for `new` again: the build stops until it leaves through done.
  const before = readFileSync(index, 'utf8');
  assert.throws(() => build(index), /actions\/C2\.md deleted by hand: put it back, then move it with done/);
  assert.match(check(index).join('\n'), /C2\.md deleted by hand/);
  assert.equal(readFileSync(index, 'utf8'), before);
  // A detail file holds overflow of open items too: it does not show the item left through done.
  mkdirSync(join(dir, 'detail'));
  writeFileSync(join(dir, 'detail', 'C2.md'), 'overflow\n');
  assert.throws(() => build(index), /C2\.md deleted by hand/);
  writeFileSync(join(dir, 'C2.md'), item('C2', 'comment'));
  writeFileSync(join(dir, '..', 'actions-done.md'), '# Done\n\n## Comments read\n');
  doneItem(index, 'C2', 'read', { today: '2026-11-28' });
  assert.match(readFileSync(index, 'utf8'), /\[D2\]/);
  assert.deepEqual(check(index), []);
});

test('the hand-delete guard reads only built item lines, and lets an id made by split be renamed', () => {
  // Intro links: one shaped like a built line but not to an item file, one to an item file but not built.
  const intro = 'Before any step:\n- [runbook](../docs/runbook.md) has the server commands (2026-11-20)\n- [S9](actions/S9.md) holds old steps';
  const { dir, index } = setup({ 'step-1.md': item('step-1', 'step') },
    { sections: [{ kind: 'step', heading: 'A. Steps to run', checkbox: true, intro }] });
  build(index);
  build(index);
  assert.deepEqual(check(index), []);
  rmSync(join(dir, 'step-1.md'));
  writeFileSync(join(dir, 'S1.md'), item('S1', 'step'));
  build(index);
  assert.match(readFileSync(index, 'utf8'), /\[S1\]/);
  assert.deepEqual(check(index), []);
});

test('text under no item line is refused, not lost', () => {
  const { index } = setup({ 'C1.md': item('C1', 'decision') });
  build(index);
  writeFileSync(index, readFileSync(index, 'utf8').replace('## C. Decisions needed\n', '## C. Decisions needed\nstray words\n'));
  assert.throws(() => build(index), /under no item line/);
  assert.match(readFileSync(index, 'utf8'), /stray words/);
});

test('the check fails on size, duplicates, unknown kinds and missing markers', () => {
  const long = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
  const { index, dir } = setup({
    'A.md': item('A', 'step', '', long),
    'B.md': item('A', 'decision'),
    'C.md': item('C', 'nonsense'),
  });
  const problems = check(index).join('\n');
  assert.match(problems, /A\.md: \d+ lines, over 40/);
  assert.match(problems, /B\.md: id A also in A\.md/);
  assert.match(problems, /C\.md: kind "nonsense"/);
  writeFileSync(join(dir, 'A.md'), item('A', 'step'));
  writeFileSync(join(dir, 'B.md'), item('B', 'decision'));
  writeFileSync(join(dir, 'C.md'), item('C', 'step'));
  build(index);
  writeFileSync(index, `${readFileSync(index, 'utf8')}\n${'x\n'.repeat(200)}`);
  assert.match(check(index).join('\n'), /over 200/);
  writeFileSync(index, 'no markers\n');
  assert.match(check(index).join('\n'), /exactly one start marker/);
});

test('detail files are neither indexed nor capped', () => {
  const { dir, index } = setup({ 'C1.md': item('C1', 'decision') });
  mkdirSync(join(dir, 'detail'));
  writeFileSync(join(dir, 'detail', 'C1.md'), 'x\n'.repeat(100));
  build(index);
  assert.deepEqual(check(index), []);
});

test('a reply is flagged while an owner line follows Claude\'s last reply', () => {
  assert.equal(ownerWroteLast('Text.\n\n> owner: ok'), true);
  assert.equal(ownerWroteLast('Text.\n> owner: got the below\n```\nout\n```'), true);
  assert.equal(ownerWroteLast('> Claude (2026-11-28): a or b?\n> owner: b'), true);
  assert.equal(ownerWroteLast('> owner: b\n> Claude (2026-11-28): done'), false);
  assert.equal(ownerWroteLast('> owner: keep, but\n> Claude should build it only after I3'), true);
  assert.equal(ownerWroteLast('Text only.'), false);
  assert.equal(ownerWroteLast('- Text.\n> owner: ok\n> more'), true);
  assert.equal(ownerWroteLast('Text.\n\n> owner: ok\n\nClaude (2026-11-28): done.'), false);
});

test('every owner edit in the index reaches its item, quoted and flagged', () => {
  const { dir, index } = setup({
    'S1.md': item('S1', 'step', 'status: done\n'), 'S2.md': item('S2', 'step'),
    'C1.md': item('C1', 'decision'), 'C2.md': item('C2', 'decision'), 'C3.md': item('C3', 'decision'),
  });
  build(index);
  edited(index, (t) => t
    .replace('- [x] [S1]', '- [ ] [S1]')
    .replace(/(- \[ \] \[S2\].*)\n/, '$1\nyes, B\n\nsecond paragraph\n')
    .replace(/(- \[C1\]\(actions\/C1\.md\).*)\n/, '$1 -- owner: go with A\n')
    .replace(/(- \[C2\].*)\n/, '$1\n- [this page](https://x.org) says pick B\n')
    .replace('- [C3]', '- [x] [C3]'));
  build(index);
  assert.doesNotMatch(read(dir, 'S1.md'), /status: done/);
  assert.match(read(dir, 'S2.md'), /> owner: yes, B\n>\n> second paragraph\n$/);
  assert.match(read(dir, 'C1.md'), /> owner: edited the index line to:\n> .*go with A/);
  assert.match(read(dir, 'C2.md'), /> owner: - \[this page\]\(https:\/\/x\.org\) says pick B/);
  assert.match(read(dir, 'C3.md'), /> owner: ticked \[x\]/);
  const r = region(index);
  for (const id of ['S2', 'C1', 'C2', 'C3']) assert.match(r, new RegExp(`\\[${id}\\].*your reply waits`));
  assert.ok(!/go with A|this page|yes, B/.test(r));
  assert.deepEqual(check(index), []);
});

test('a build that cannot place everything writes nothing', () => {
  const { dir, index } = setup({ 'C1.md': item('C1', 'decision'), 'C2.md': item('C2', 'decision') });
  build(index);
  const before = read(dir, 'C1.md');
  edited(index, (t) => t.replace(/(- \[C1\].*)\n/, '$1\n> owner: yes\n').replace(/- \[C2\].*\n/, ''));
  assert.throws(() => build(index), /index line of actions\/C2\.md was removed/);
  assert.equal(read(dir, 'C1.md'), before);
  edited(index, (t) => t.replace('## C. Decisions needed\n', '## C. Decisions needed\nstray\n'));
  assert.throws(() => build(index), /under no item line/);
  assert.equal(read(dir, 'C1.md'), before);
});

test('a reply under the line of an item already gone is refused, not moved up', () => {
  const { dir, index } = setup({ 'C1.md': item('C1', 'decision'), 'C2.md': item('C2', 'decision') });
  build(index);
  edited(index, (t) => t.replace(/(- \[C2\].*)\n/, '$1\n> owner: please undo\n'));
  rmSync(join(dir, 'C2.md'));
  const before = read(dir, 'C1.md');
  assert.throws(() => build(index), /a reply under actions\/C2\.md, which has no item file/);
  assert.equal(read(dir, 'C1.md'), before);
});

test('an older copy of the index is refused, not read as owner text', () => {
  const { dir, index } = setup({ 'C1.md': item('C1', 'decision'), 'C2.md': item('C2', 'decision') });
  build(index);
  const old = readFileSync(index, 'utf8');
  writeFileSync(join(dir, 'C1.md'), item('C1', 'decision').replace('Title C1', 'New title'));
  rmSync(join(dir, 'C2.md'));
  writeFileSync(join(dir, '..', 'actions-done.md'), '- 2026-11-28: C2 (Title C2): settled; detail: actions/detail/C2.md\n');
  build(index);
  writeFileSync(index, old);
  assert.throws(() => build(index), /older than the last build/);
  assert.doesNotMatch(read(dir, 'C1.md'), /owner/);
});

test('owner lines already applied are not applied twice', () => {
  const { dir, index } = setup({ 'C1.md': item('C1', 'decision') });
  build(index);
  const base = read(dir, '.last-index');
  edited(index, (t) => t.replace(/(- \[C1\].*)\n/, '$1\n> owner: yes\n'));
  const withReply = readFileSync(index, 'utf8');
  build(index);
  // A run that stopped after writing the items: the index and the record are still the old ones.
  writeFileSync(index, withReply);
  writeFileSync(join(dir, '.last-index'), base);
  build(index);
  assert.equal(read(dir, 'C1.md').match(/> owner: yes/g).length, 1);
});

test('the build refuses duplicate ids, unknown kinds and misnamed files before writing', () => {
  const { dir, index } = setup({ 'C1.md': item('C1', 'decision') });
  build(index);
  writeFileSync(join(dir, 'C1b.md'), item('C1', 'decision'));
  assert.throws(() => build(index), /must be C1\.md[\s\S]*also in/);
  rmSync(join(dir, 'C1b.md'));
  writeFileSync(join(dir, 'C2.md'), item('C2', 'decison'));
  assert.throws(() => build(index), /kind "decison"/);
});

test('a first item in an empty section and a changed intro build cleanly', () => {
  const { dir, index } = setup({ 'C1.md': item('C1', 'decision') });
  build(index);
  writeFileSync(join(dir, 'I1.md'), item('I1', 'idea'));
  build(index);
  assert.match(region(index), /## E\. New ideas\n\n- \[I1\]/);
  assert.deepEqual(read(dir, 'I1.md'), item('I1', 'idea'));
  assert.deepEqual(check(index), []);
});

test('new items get the next free id and never overwrite', () => {
  const { dir, index } = setup({ 'C7.md': item('C7', 'decision') });
  const path = newItem(index, 'decision', 'C', 'A new one', '2026-11-28');
  assert.equal(path, join(dir, 'C8.md'));
  assert.match(read(dir, 'C8.md'), /title: A new one/);
  assert.equal(newItem(index, 'decision', 'C', 'Another', '2026-11-28'), join(dir, 'C9.md'));
  writeFileSync(index.replace(/\.md$/, '-done.md'), '- 2026-11-28: C12 settled.\n');
  assert.equal(newItem(index, 'decision', 'C', 'After a done one', '2026-11-28'), join(dir, 'C13.md'));
  assert.throws(() => newItem(index, 'nope', 'C', 'x'), /kind "nope"/);
  // split's <kind>-<n> shape is refused for any configured kind (the hand-delete guard lets those go).
  assert.throws(() => newItem(index, 'step', 'decision-', 'x'), /prefix "decision-" gives split's <kind>-<n> ids/);
  assert.equal(newItem(index, 'step', 'steps-', 'not a kind', '2026-11-28'), join(dir, 'steps-1.md'));
  assert.ok(existsSync(join(dir, 'C7.md')));
});

test('titles: first sentence outside brackets, questions keep the mark', () => {
  assert.equal(titleOf('Push both repos (2026-11-27; 1 minute). This one has'), 'Push both repos (2026-11-27; 1 minute)');
  assert.equal(titleOf('**May project sessions write this? (from Tora.)**'), 'May project sessions write this?');
  assert.ok(titleOf('word '.repeat(60)).length <= 120);
});

test('split keeps every line of a whole-text file and builds a clean index', () => {
  const root = mkdtempSync(join(tmpdir(), 'actions-split-'));
  const index = join(root, 'actions.md');
  const whole = [
    '# Actions', '', 'Rules.', '',
    '## A. Steps to run', '', '### Now', '',
    '- [ ] 4. Push the fixes (1 minute). Run:', '  ```bash', '  git push', '  ```',
    '- [x] 5. Read the notes.', '  > owner: got the below', '', '___', 'me@box:~$ pnpm backup', '', 'done', '___', '', '### Later', '',
    'Only after step 4 works.', '',
    '- [ ] Any time: skim the assumptions (2026-11-20).', '',
    '## C. Decisions needed', '', 'Each ends with what to answer.', '',
    '**C7. Keep the weak families? (2026-11-17)**', '- Context line.', '- Recommendation: yes.',
    '> owner: agreed', '',
    '**C8. A wrapped', 'title.**', 'Body.', '',
    '- C9. A bullet with an id (2026-11-02).', '',
    '## D. Comments', '', '- 2026-11-26: a comment', '  that wraps.', '- Another.', '',
    'Hints, no build (for later):', '- A hint.', '',
    '## F. Work log since your last review', '', '- 2026-11-27: did things.', '',
  ].join('\n');
  writeFileSync(index, whole);
  const { count, auto, noDone } = split(index, '2026-11-28');
  assert.equal(count, 9);
  assert.deepEqual(noDone, ['step', 'decision', 'comment']);
  assert.deepEqual(auto, ['step-3.md', 'comment-1.md', 'comment-2.md', 'comment-3.md']);
  assert.match(parseItem(readFileSync(join(root, 'actions', '5.md'), 'utf8')).body, /me@box:~\$ pnpm backup\n\ndone\n___\n?$/);
  const dir = join(root, 'actions');
  const all = readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n')
    + readFileSync(index, 'utf8');
  for (const line of whole.split('\n').filter((l) => l.trim())) assert.ok(all.includes(line), `lost: ${JSON.stringify(line)}`);
  const body = (f) => parseItem(readFileSync(join(dir, f), 'utf8')).body.trim();
  assert.equal(body('4.md'), ['- [ ] 4. Push the fixes (1 minute). Run:', '  ```bash', '  git push', '  ```'].join('\n'));
  assert.equal(body('C7.md'), ['**C7. Keep the weak families? (2026-11-17)**', '- Context line.', '- Recommendation: yes.', '> owner: agreed'].join('\n'));
  assert.equal(body('C9.md'), '- C9. A bullet with an id (2026-11-02).');
  assert.equal(body('comment-3.md'), '- A hint.');
  const config = JSON.parse(readFileSync(join(dir, '_config.json'), 'utf8'));
  assert.equal(config.sections[0].groupIntros.Later, 'Only after step 4 works.');
  assert.equal(config.sections[2].groupIntros, undefined);
  assert.ok(config.sections[2].groups.includes('Hints, no build (for later)'));
  assert.match(readFileSync(index, 'utf8'), /### Later\n\nOnly after step 4 works\.\n\n- \[ \] \[step-3\]/);
  const c8 = parseItem(readFileSync(join(dir, 'C8.md'), 'utf8')).header;
  assert.equal(c8.title, 'A wrapped title');
  assert.equal(parseItem(readFileSync(join(dir, '5.md'), 'utf8')).header.status, 'done');
  assert.match(readFileSync(index, 'utf8'), /- \[C7\]\(actions\/C7\.md\) Keep the weak families\? \(2026-11-17\) \*\*\(your reply waits\)\*\*/);
  assert.match(readFileSync(index, 'utf8'), /<!-- actions-index:end -->\n\n## F\. Work log/);
  assert.deepEqual(check(index), []);
  assert.throws(() => split(index), /already an index/);
});

test('split from the command line names the kinds done refuses until their done headings are added', () => {
  const root = mkdtempSync(join(tmpdir(), 'actions-split-'));
  const index = join(root, 'actions.md');
  writeFileSync(index, '# Actions\n\n## A. Steps to run\n\n- [ ] 1. Run it.\n\n## E. New ideas\n\n- An idea.\n');
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('./actions-index.mjs', import.meta.url)), 'split', index], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\nno done heading, so done refuses them until "doneHeadings" in _config\.json and the headings in actions-done\.md are added: step idea\n/);
});

// ---- done (W21, W22) ----

const DONE_CONFIG = {
  sections: [
    { kind: 'step', heading: 'A. Steps to run', checkbox: true },
    { kind: 'waiting', heading: 'B. Built at the next edit' },
    { kind: 'idea', heading: 'E. Ideas' },
  ],
  doneHeadings: { step: 'A. Steps done', waiting: 'B. Built' },
};
const DONE_FILE = '# Done\n\n## A. Steps done\n\nIntro words.\n\n- 2026-11-20: A1 (old): done.\n\n## B. Built\n\n## F. Work log\n\n- a line\n';

function doneSetup(doneText = DONE_FILE) {
  const s = setup({
    'W22.md': item('W22', 'waiting'),
    'W23.md': item('W23', 'waiting', '', 'Body line one.\n\n- a fact: 40 lines, risk B'),
    'A2.md': item('A2', 'step'),
    'I1.md': item('I1', 'idea'),
  }, DONE_CONFIG);
  if (doneText !== null) writeFileSync(join(s.root, 'actions-done.md'), doneText);
  build(s.index);
  return { ...s, done: join(s.root, 'actions-done.md') };
}

// Every file under root with its text (a refusal must leave all of them as they were).
const snapshot = (root) => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), 'utf8')]));

test('done moves the item word for word, names the id first, and new never reuses it', () => {
  const { dir, index, done } = doneSetup();
  const itemText = read(dir, 'W23.md');
  const entry = doneItem(index, 'W23', 'built:\n  the tool', { today: '2026-11-28' });
  assert.equal(entry, '- 2026-11-28: W23 (Title W23): built: the tool; detail: actions/detail/W23.md');
  const lines = readFileSync(done, 'utf8').split('\n');
  const h = lines.indexOf('## B. Built');
  assert.ok(lines[h + 2].startsWith('- 2026-11-28: W23 ('), lines[h + 2]);
  for (const l of DONE_FILE.split('\n')) assert.ok(lines.includes(l), `done file lost: ${l}`);
  assert.equal(lines.length, DONE_FILE.split('\n').length + 2);
  assert.equal(read(dir, 'detail/W23.md'), `# W23: Title W23\n\n## Item text when done (2026-11-28)\n\n${itemText}\nmoved out (2026-11-28)\n`);
  assert.ok(!existsSync(join(dir, 'W23.md')) && !existsSync(join(dir, '.lock')));
  assert.doesNotMatch(region(index), /W23/);
  assert.deepEqual(check(index), []);
  assert.equal(newItem(index, 'waiting', 'W', 'next', '2026-11-28'), join(dir, 'W24.md'));
  // Each source of used ids alone still holds W23 back.
  rmSync(join(dir, 'W24.md'));
  const detail = read(dir, 'detail/W23.md');
  rmSync(join(dir, 'detail', 'W23.md'));
  assert.equal(newItem(index, 'waiting', 'W', 'next', '2026-11-28'), join(dir, 'W24.md'));
  rmSync(join(dir, 'W24.md'));
  writeFileSync(join(dir, 'detail', 'W23.md'), detail);
  writeFileSync(done, DONE_FILE);
  assert.equal(newItem(index, 'waiting', 'W', 'next', '2026-11-28'), join(dir, 'W24.md'));
});

test('done puts the entry first under its heading, after the section text, and keeps a detail file', () => {
  const { dir, index, done } = doneSetup();
  mkdirSync(join(dir, 'detail'));
  writeFileSync(join(dir, 'detail', 'A2.md'), '# A2 detail\n\nOld words.\n\n\n');
  // A line the owner wrote about A2 the same day is not an entry the tool wrote: A2 still gets one.
  edited(done, (t) => t.replace('done.\n', 'done.\n- 2026-11-28: A2 part one done.\n'));
  const a2 = read(dir, 'A2.md');
  assert.match(doneItem(index, 'A2', 'ran it', { today: '2026-11-28' }), /^- 2026-11-28: A2 \(/);
  assert.match(readFileSync(done, 'utf8'), /## A\. Steps done\n\nIntro words\.\n\n- 2026-11-28: A2 \(Title A2\): ran it; detail: actions\/detail\/A2\.md\n- 2026-11-20: A1 \(old\): done\.\n- 2026-11-28: A2 part one done\.\n/);
  assert.equal(read(dir, 'detail/A2.md'), `# A2 detail\n\nOld words.\n\n## Item text when done (2026-11-28)\n\n${a2}\nmoved out (2026-11-28)\n`);
  doneItem(index, 'W22', 'built', { today: '2026-11-29' });
  doneItem(index, 'W23', 'built', { today: '2026-11-29' });
  assert.match(readFileSync(done, 'utf8'), /## B\. Built\n\n- 2026-11-29: W23 \(.*\n- 2026-11-29: W22 \(.*\n\n## F\. Work log/);
  assert.deepEqual(check(index), []);
});

test('done stopped after any step leaves the item in both places; a rerun, even a day later, leaves one copy', () => {
  for (const stop of [0, 1, 2, 3]) {
    const { dir, index, done } = doneSetup();
    const itemText = read(dir, 'W23.md');
    const after = (n) => { if (n === stop) throw new Error(`stop ${n}`); };
    assert.throws(() => doneItem(index, 'W23', 'built', { today: '2026-11-28', after }), new RegExp(`stop ${stop}`));
    assert.ok(!existsSync(join(dir, '.lock')), `stop ${stop}: lock left`);
    if (stop < 3) assert.equal(read(dir, 'W23.md'), itemText, `stop ${stop}: item file`);
    if (stop >= 1) assert.ok(read(dir, 'detail/W23.md').endsWith(stop === 3 ? `${itemText}\nmoved out (2026-11-28)\n` : itemText), `stop ${stop}: detail`);
    if (stop < 3) {
      const out = doneItem(index, 'W23', 'built', { today: '2026-11-29' });
      assert.ok(out.startsWith(stop === 2 ? 'kept the existing entry: - 2026-11-28: W23 (' : '- 2026-11-29: W23 ('), out);
    } else {
      assert.throws(() => doneItem(index, 'W23', 'built', { today: '2026-11-29' }), /no item file.*run build/);
      build(index);
    }
    assert.equal(read(dir, 'detail/W23.md').match(/## Item text when done/g).length, 1, `stop ${stop}`);
    assert.equal(readFileSync(done, 'utf8').match(/^- \d{4}-\d{2}-\d{2}: W23 \(/gm).length, 1, `stop ${stop}`);
    assert.ok(!existsSync(join(dir, 'W23.md')));
    assert.deepEqual(check(index), []);
  }
  // A rerun with another text (an owner condition answered after the stop, or the owner's own wording
  // in the entry) adds the new entry first and keeps the earlier one, word for word, below it.
  const { index, done } = doneSetup();
  const after = (n) => { if (n === 2) throw new Error('stop'); };
  assert.throws(() => doneItem(index, 'W23', 'built as planned', { today: '2026-11-28', after }), /stop/);
  edited(done, (t) => t.replace('built as planned', 'built as planned, weekends only (owner)'));
  const earlier = '- 2026-11-28: W23 (Title W23): built as planned, weekends only (owner); detail: actions/detail/W23.md';
  const entry = '- 2026-11-29: W23 (Title W23): built after the drills passed; detail: actions/detail/W23.md';
  assert.equal(doneItem(index, 'W23', 'built after the drills passed', { today: '2026-11-29' }), `${entry}\nkept the earlier entry: ${earlier}`);
  assert.match(readFileSync(done, 'utf8'), new RegExp(`## B\\. Built\n\n${esc(entry)}\n${esc(earlier)}\n\n## F`));
});

test('a reopened item done again keeps its first entry below the new one', () => {
  const { dir, index, done } = doneSetup();
  doneItem(index, 'W23', 'host Tora; the owner said never Saku', { today: '2026-11-01' });
  doneItem(index, 'W22', 'built', { today: '2026-11-10' });
  writeFileSync(join(dir, 'W23.md'), item('W23', 'waiting', '', 'Reopened.\n\n> owner: Saku after all\n\nClaude (2026-11-28): Saku.'));
  build(index);
  doneItem(index, 'W23', 'host Saku', { today: '2026-11-28' });
  const built = readFileSync(done, 'utf8').split('## B. Built\n\n')[1].split('\n\n')[0].split('\n');
  assert.deepEqual(built.map((l) => l.slice(0, 35)), ['- 2026-11-28: W23 (Title W23): host', '- 2026-11-10: W22 (Title W22): buil', '- 2026-11-01: W23 (Title W23): host']);
  assert.match(built[2], /never Saku/);
  assert.equal(read(dir, 'detail/W23.md').match(/## Item text when done/g).length, 2);
  // Reopened again and done with the same text as before: still a new entry, the old one kept.
  writeFileSync(join(dir, 'W23.md'), item('W23', 'waiting', '', 'Reopened twice.'));
  build(index);
  assert.match(doneItem(index, 'W23', 'host Saku', { today: '2026-11-30' }), /^- 2026-11-30: W23 \(Title W23\): host Saku; .*\nkept the earlier entry: - 2026-11-28: W23 /);
  assert.equal(readFileSync(done, 'utf8').match(/^- \d{4}-\d{2}-\d{2}: W23 \(/gm).length, 3);
});

const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('a rerun after a stop keeps its one entry, though a stop or a reply added a copy in detail', () => {
  const stop2 = (n) => { if (n === 2) throw new Error('stop 2'); };
  const w22 = (done) => readFileSync(done, 'utf8').match(/^- .*: W22 \(.*$/gm);
  // A: stopped after its entry; an owner reply comes in; Claude answers; the rerun has the same text.
  const a = doneSetup();
  assert.throws(() => doneItem(a.index, 'W22', 'built', { today: '2026-11-28', after: stop2 }), /stop 2/);
  edited(a.index, (t) => t.replace(/(- \[W22\].*)\n/, '$1\n> owner: why?\n'));
  build(a.index);
  edited(join(a.dir, 'W22.md'), (t) => `${t}\nClaude (2026-11-28): because.\n`);
  assert.match(doneItem(a.index, 'W22', 'built', { today: '2026-11-28' }), /^kept the existing entry: /);
  assert.equal(w22(a.done).length, 1);
  // B: a "nothing deleted" stop keeps its copy; then a stop after the entry; the next day's rerun.
  const b = doneSetup();
  const reply = (n) => { if (n === 1) { edited(b.index, (t) => t.replace(/(- \[W22\].*)\n/, '$1\n> owner: wait\n')); build(b.index); } };
  assert.throws(() => doneItem(b.index, 'W22', 'built', { today: '2026-11-28', after: reply }), /nothing deleted/);
  edited(join(b.dir, 'W22.md'), (t) => `${t}\nClaude (2026-11-28): ok.\n`);
  assert.throws(() => doneItem(b.index, 'W22', 'built after the wait', { today: '2026-11-28', after: stop2 }), /stop 2/);
  assert.match(doneItem(b.index, 'W22', 'built after the wait', { today: '2026-11-29' }), /^kept the existing entry: - 2026-11-28: W22 /);
  assert.equal(w22(b.done).length, 1);
  assert.equal(read(b.dir, 'detail/W22.md').match(/^moved out \(/gm).length, 1);
  assert.deepEqual([check(a.index), check(b.index)], [[], []]);
});

test('an untick stops done on every rerun until Claude answers; a tick in the index is no stop', () => {
  const { dir, index, done } = doneSetup();
  writeFileSync(join(dir, 'A2.md'), item('A2', 'step', 'status: done\n'));
  build(index);
  edited(index, (t) => t.replace('- [x] [A2]', '- [ ] [A2]'));
  for (const run of [1, 2]) {
    assert.throws(() => doneItem(index, 'A2', 'ran it', { today: '2026-11-28' }), /nothing moved: owner edits wait in actions\/A2\.md/, `run ${run}`);
  }
  assert.match(read(dir, 'A2.md'), /^---\nid: A2\nkind: step\ntitle: Title A2\ndate: 2026-11-28\n---\n\nBody\.\n\n> owner: unticked the box on the index line\n$/);
  assert.match(region(index), /- \[ \] \[A2\].*\*\*\(your reply waits\)\*\*/);
  assert.equal(readFileSync(done, 'utf8'), DONE_FILE);
  edited(join(dir, 'A2.md'), (t) => `${t}\nClaude (2026-11-28): reopened; ran it again.\n`);
  assert.match(doneItem(index, 'A2', 'ran it again', { today: '2026-11-28' }), /^- 2026-11-28: A2 \(/);
  assert.ok(!existsSync(join(dir, 'A2.md')));
  assert.deepEqual(check(index), []);
  // The owner ticks step A3 in the index, and done follows in the same session.
  writeFileSync(join(dir, 'A3.md'), item('A3', 'step'));
  build(index);
  edited(index, (t) => t.replace('- [ ] [A3]', '- [x] [A3]'));
  assert.match(doneItem(index, 'A3', 'ran it', { today: '2026-11-28' }), /^- 2026-11-28: A3 \(/);
  assert.match(read(dir, 'detail/A3.md'), /status: done/);
});

test('done deletes nothing when the item changes after it was copied, and a rerun loses no reply', () => {
  const { dir, index, done } = doneSetup();
  const reply = (n) => { if (n === 1) { edited(index, (t) => t.replace(/(- \[W22\].*)\n/, '$1\n> owner: only after the backup\n')); build(index); } };
  assert.throws(() => doneItem(index, 'W22', 'built', { today: '2026-11-28', after: reply }), /nothing deleted: actions\/W22\.md changed during done: rerun done/);
  assert.match(read(dir, 'W22.md'), /> owner: only after the backup\n$/);
  assert.ok(!existsSync(join(dir, '.lock')));
  assert.equal(readFileSync(done, 'utf8'), DONE_FILE); // its entry, written before the reply was read, taken back
  assert.throws(() => doneItem(index, 'W22', 'built', { today: '2026-11-28' }), /nothing moved: owner edits wait/);
  edited(join(dir, 'W22.md'), (t) => `${t}\nClaude (2026-11-28): after the backup.\n`);
  doneItem(index, 'W22', 'built after the backup', { today: '2026-11-28' });
  assert.match(read(dir, 'detail/W22.md'), /> owner: only after the backup\n\nClaude \(2026-11-28\): after the backup\.\n\nmoved out \(2026-11-28\)\n$/);
  assert.deepEqual(readFileSync(done, 'utf8').match(/^- .*: W22 \(.*$/gm), ['- 2026-11-28: W22 (Title W22): built after the backup; detail: actions/detail/W22.md']);
  assert.deepEqual(check(index), []);
});

test('done stops while owner edits wait in the item, and moves it once Claude has answered', () => {
  // Each owner edit stops it: in the index (a reply, one quoting Claude, an untick) or in the item.
  for (const [id, prep] of [
    ['W23', (d, i) => edited(i, (t) => t.replace(/(- \[W23\].*)\n/, '$1\n> owner: you wrote\n> Claude (2026-11-27): T6 goes last\n> but I want T6 first\n'))],
    ['A2', (d, i) => { writeFileSync(join(d, 'A2.md'), item('A2', 'step', 'status: done\n')); build(i); edited(i, (t) => t.replace('- [x] [A2]', '- [ ] [A2]')); }],
    ['W23', (d, i) => { edited(join(d, 'W23.md'), (t) => `${t}\n> owner: not this one\n`); build(i); }],
  ]) {
    const { dir, index, done } = doneSetup();
    prep(dir, index);
    assert.throws(() => doneItem(index, id, 'moved', { today: '2026-11-28' }), new RegExp(`nothing moved: owner edits wait in actions/${id}\\.md`));
    assert.ok(existsSync(join(dir, `${id}.md`)) && !existsSync(join(dir, 'detail')) && !existsSync(join(dir, '.lock')), id);
    assert.equal(readFileSync(done, 'utf8'), DONE_FILE);
  }
  const { dir, index, done } = doneSetup();
  edited(index, (t) => t.replace(/(- \[W23\].*)\n/, '$1\n> owner: yes, B, but only after the backup runs\n'));
  assert.throws(() => doneItem(index, 'W23', 'B chosen', { today: '2026-11-28' }), /nothing moved: owner edits wait in actions\/W23\.md/);
  assert.match(read(dir, 'W23.md'), /> owner: yes, B, but only after the backup runs\n$/);
  assert.equal(readFileSync(done, 'utf8'), DONE_FILE);
  assert.ok(!existsSync(join(dir, 'detail')) && !existsSync(join(dir, '.lock')));
  edited(join(dir, 'W23.md'), (t) => `${t}\nClaude (2026-11-28): B, once the backup runs.\n`);
  doneItem(index, 'W23', 'B chosen, only after the backup runs', { today: '2026-11-28' });
  assert.match(read(dir, 'detail/W23.md'), /> owner: yes, B, but only after the backup runs\n\nClaude \(2026-11-28\): B, once the backup runs\.\n\nmoved out \(2026-11-28\)\n$/);
  assert.deepEqual(check(index), []);
});

test('done refuses before any write: no heading, no done file, no item, a bad or wrong id, a lock', () => {
  for (const [doneText, id, msg, prep] of [
    [DONE_FILE, 'I1', /no done heading for kind "idea": add one to actions-done\.md and "doneHeadings"/],
    [null, 'W23', /no done file actions-done\.md/],
    [DONE_FILE.replace('## B. Built\n\n', ''), 'W23', /exactly one heading "## B\. Built"/],
    [`${DONE_FILE}\n## B. Built\n`, 'W23', /exactly one heading/],
    [DONE_FILE, 'W99', /no item file actions\/W99\.md/],
    [DONE_FILE, '../W23', /bad id/],
    // As on a disk that ignores case, where w23.md opens W23.md.
    [DONE_FILE, 'w23', /actions\/w23\.md holds id W23/, (d) => writeFileSync(join(d, 'w23.md'), item('W23', 'waiting'))],
    [DONE_FILE, 'W23', /another done runs \(actions\/\.lock\)/, (d) => writeFileSync(join(d, '.lock'), '1\n')],
  ]) {
    const { root, dir, index } = doneSetup(doneText);
    prep?.(dir);
    edited(index, (t) => t.replace(/(- \[W23\].*)\n/, '$1\n> owner: not yet moved\n'));
    const before = snapshot(root);
    assert.throws(() => doneItem(index, id, 'x', { today: '2026-11-28' }), msg);
    assert.deepEqual(snapshot(root), before, String(msg));
  }
  const { index } = doneSetup();
  assert.throws(() => doneItem(index, 'W23', '  ', { today: '2026-11-28' }), /needs a text/);
});

test('the lock: a stopped run\'s is taken over after a minute; only our own is released; a vanished one hides nothing', () => {
  const { dir, index } = doneSetup();
  const lock = join(dir, '.lock');
  // A run killed after step 1 leaves its lock: refused while under a minute old, then taken over.
  const tool = new URL('./actions-index.mjs', import.meta.url).href;
  const kill = `import { doneItem } from ${JSON.stringify(tool)}; doneItem(${JSON.stringify(index)}, 'W23', 'built', { after: (n) => { if (n === 1) process.kill(process.pid, 'SIGTERM'); } });`;
  assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', kill]).signal, 'SIGTERM');
  assert.throws(() => doneItem(index, 'W23', 'built'), /another done runs \(actions\/\.lock\): wait a minute, then rerun/);
  const old = new Date(Date.now() - 61e3);
  utimesSync(lock, old, old);
  assert.match(doneItem(index, 'W23', 'built'), /^- \d{4}-\d{2}-\d{2}: W23 \(/);
  assert.ok(!existsSync(lock) && !existsSync(join(dir, 'W23.md')));
  // A lock another run holds stays; one deleted mid-run hides neither the entry nor a refusal.
  doneItem(index, 'W22', 'built', { after: (n) => { if (n === 1) writeFileSync(lock, '999999\n'); } });
  assert.equal(read(dir, '.lock'), '999999\n');
  rmSync(lock);
  assert.match(doneItem(index, 'A2', 'ran it', { after: (n) => { if (n === 1) rmSync(lock); } }), /: A2 \(/);
  const s = doneSetup();
  edited(join(s.dir, 'W23.md'), (t) => `${t}\n> owner: wait\n`);
  assert.throws(() => doneItem(s.index, 'W23', 'x', { after: (n) => { if (n === 0) rmSync(join(s.dir, '.lock')); } }), /nothing moved/);
});

test('doneHeadings: a kind with no section is refused; the default maps every default kind', () => {
  const { dir } = setup({}, { ...DONE_CONFIG, doneHeadings: { stpe: 'A. Steps done' } });
  assert.throws(() => loadConfig(dir), /bad entry "stpe"/);
  for (const { kind } of DEFAULT_CONFIG.sections) assert.ok(DEFAULT_CONFIG.doneHeadings[kind], kind);
});

// The shipped private files (templates/private/ops in the blueprint; in a project's copy of this
// file, the project's own private/ops): every kind moves out with done under its own heading. Only
// the config and the done file are read, into a temp folder; skipped where they are not checked out.
const OPS = fileURLToPath(new URL('../private/ops/', import.meta.url));
const shipped = ['actions/_config.json', 'actions-done.md'].every((f) => existsSync(join(OPS, f)));
test('every kind of the shipped config moves out with done, each under its heading', { skip: !shipped }, () => {
  const { root, dir, index } = setup({}, JSON.parse(readFileSync(join(OPS, 'actions', '_config.json'), 'utf8')));
  writeFileSync(join(root, 'actions-done.md'), readFileSync(join(OPS, 'actions-done.md'), 'utf8'));
  const { sections, doneHeadings } = loadConfig(dir);
  for (const { kind } of sections) {
    const id = basename(newItem(index, kind, 'T', `a ${kind}`, '2026-11-28'), '.md');
    const entry = doneItem(index, id, `moved the ${kind}`, { today: '2026-11-28' });
    // The first entry of its own section, after any section text.
    const lines = readFileSync(join(root, 'actions-done.md'), 'utf8').split('\n');
    const rest = lines.slice(lines.indexOf(`## ${doneHeadings[kind]}`) + 1);
    const end = rest.findIndex((l) => l.startsWith('## '));
    assert.equal((end < 0 ? rest : rest.slice(0, end)).find((l) => l.startsWith('- ')), entry, kind);
  }
  assert.deepEqual(check(index), []);
});

test('split keeps each kind of pasted output in its step, and a true intro after them still starts a group', () => {
  // One paragraph per code-like sign, each holding that sign only.
  const pastes = [
    'Summary of the run\n___',
    '[ELIFECYCLE] Command failed with exit code 1\nlast line of the paste',
    'Prose before a fence\n```\nout\n```',
    'Prose before a tilde fence\n~~~\nout\n~~~',
    'Run it like this:\n$ pnpm backup',
    'From the box:\nme@box:~$ ls',
    'As root:\nroot@box:/# ls',
    'In PowerShell:\nPS C:\\> dir',
    'In Python:\n>>> 1 + 1',
    'The error ends:\nNode.js v20.11.0',
  ];
  const n = pastes.length;
  const root = mkdtempSync(join(tmpdir(), 'actions-split-'));
  const index = join(root, 'actions.md');
  writeFileSync(index, ['# Actions', '', '## A. Steps to run', '',
    ...pastes.flatMap((p, k) => [`- [ ] ${k + 1}. Step ${k + 1}.`, '', p, '']),
    `- [ ] ${n + 1}. Last of the pastes.`, '', 'Only after step 2 works.', '', `- [ ] ${n + 2}. Restore a copy.`, ''].join('\n'));
  const { made } = split(index, '2026-11-28');
  const dir = join(root, 'actions');
  const parsed = (k) => parseItem(readFileSync(join(dir, `${k}.md`), 'utf8'));
  pastes.forEach((p, k) => assert.ok(parsed(k + 1).body.endsWith(`\n\n${p}\n`), p));
  assert.deepEqual(made, ['Only after step 2 works']);
  const config = JSON.parse(readFileSync(join(dir, '_config.json'), 'utf8'));
  assert.deepEqual(config.sections[0].groups, ['Only after step 2 works']);
  assert.equal(config.sections[0].groupIntros, undefined);
  assert.equal(parsed(n + 2).header.group, 'Only after step 2 works');
  assert.equal(parsed(n + 1).header.group, undefined);
  assert.deepEqual(check(index), []);
});
