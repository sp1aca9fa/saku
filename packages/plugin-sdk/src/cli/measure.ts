// C32 on the server, read-only (jobs/measure.ts): how far each bar source's opens, highs and lows
// differ from the primary's, from the stored raw bars. No lock, no request, nothing stored.
//
//   pnpm measure opens
//
// Exit code: 0 when the measurement was printed, whatever it found; 1 only for an error: a wrong
// argument, no database, no primary bar source, no xnys calendar.
import { Sessions } from '@saku/data';
import { existsSync } from 'node:fs';
import { createDb } from '@saku/db';
import { dbConfigFromEnv, loadRootEnv } from '@saku/db/env';
import { exitIfUnmigrated } from '@saku/db/migrate';
import { measureOpens, measureText } from '../jobs/measure';
import { loadPlugins } from '../registry';
import { assertServerOnly } from '../server-only';
import { parseMeasureArgs } from './measure-args';

assertServerOnly();
loadRootEnv();
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};
const parsed = parseMeasureArgs(process.argv.slice(2));
if ('error' in parsed) fail(parsed.error);

// Read-only: a missing database file is reported, not created.
const config = dbConfigFromEnv();
const file = config.url.startsWith('file:') ? config.url.slice('file:'.length) : undefined;
if (file && file !== ':memory:' && !existsSync(file)) fail(`No database at ${file}.`);
const db = createDb(config);
await exitIfUnmigrated(db);

// The calendar plug-in only (closed days are left out, as verify does); no source is called.
const calendar =
  (await loadPlugins()).calendars.flatMap((c) => c.calendars).find((c) => c.id === 'xnys') ??
  fail('No xnys calendar plug-in is loaded.');
try {
  console.log(measureText(await measureOpens(db, { sessions: new Sessions(calendar) })));
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
process.exit(0);
