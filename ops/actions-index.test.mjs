// Tests of the actions index: node --test ops/actions-index.test.mjs. Temp folders only.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  END, START, build, check, formatItem, headerProblems, newItem, ownerWroteLast, parseItem, split, titleOf,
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
  const text = readFileSync(index, 'utf8')
    .replace('- [ ] [S1]', '- [x] [S1]')
    .replace(/(- \[C1\].*\n)/, '$1> owner: yes, go.\n');
  writeFileSync(index, text);
  assert.match(check(index).join('\n'), /stale/);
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
  build(index);
  assert.match(readFileSync(index, 'utf8'), /\[D2\]/);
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

const read = (dir, f) => readFileSync(join(dir, f), 'utf8');
const region = (index) => readFileSync(index, 'utf8').split(START)[1];
function edited(index, fn) {
  writeFileSync(index, fn(readFileSync(index, 'utf8')));
}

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
  const { count, auto } = split(index, '2026-11-28');
  assert.equal(count, 9);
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
