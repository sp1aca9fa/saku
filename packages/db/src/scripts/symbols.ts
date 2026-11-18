// `pnpm symbols list | import <file.json> [--reason "..."] | revisions`: the asset universe (an
// admin choice). A file lists symbols as in templates/universe/; an underlying may be anywhere in
// it or already stored. The import is one transaction; a re-import that changes a stored field
// needs a reason and writes the revision log (C38).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createDb } from '../client';
import { dbConfigFromEnv, findRepoRoot, loadRootEnv } from '../env';
import { activeSymbols, parseSymbolFile, symbolRevisionsOf, upsertSymbols } from '../market';
import { exitIfUnmigrated } from '../migrate';

loadRootEnv();
const db = createDb(dbConfigFromEnv());
await exitIfUnmigrated(db);
const [command, file, ...more] = process.argv.slice(2);
const usage =
  'Usage: pnpm symbols list | pnpm symbols import <file.json> [--reason "..."] | pnpm symbols revisions';

if (command === 'list') {
  for (const s of await activeSymbols(db)) {
    console.log(
      [
        s.ticker,
        `tier ${s.tier}`,
        s.assetClass,
        s.currency,
        s.leverageFactor !== 1 ? `${s.leverageFactor}x` : '',
      ]
        .join('  ')
        .trim(),
    );
  }
} else if (
  command === 'import' &&
  file &&
  (more.length === 0 || (more.length === 2 && more[0] === '--reason'))
) {
  try {
    const list = parseSymbolFile(readFileSync(resolve(findRepoRoot(), file), 'utf8'));
    const { added, changes } = await upsertSymbols(db, list, { reason: more[1] });
    console.log(
      `${list.length} symbol(s) imported: ${added.length} added, ${changes.length} field change(s) recorded.`,
    );
    for (const c of changes) {
      console.log(
        `  ${c.ticker} ${c.field}: ${c.oldValue ?? '(none)'} -> ${c.newValue ?? '(none)'}`,
      );
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
} else if (command === 'revisions' && !file) {
  const log = await symbolRevisionsOf(db);
  if (log.length === 0) console.log('No symbol field has been changed by a re-import.');
  for (const r of log) {
    console.log(
      `${r.createdAt} ${r.ticker} ${r.field}: ${r.oldValue ?? '(none)'} -> ${r.newValue ?? '(none)'} by ${r.actor}: ${r.reason}`,
    );
  }
} else {
  console.error(usage);
  process.exit(1);
}
