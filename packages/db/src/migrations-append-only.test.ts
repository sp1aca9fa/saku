import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Migrations are add-only (CLAUDE.md, docs/system-design.md "Migrations"): a migration listed in
// meta/_journal.json never changes. migrations.sha256 holds each file's SHA-256; a new migration
// adds its line, and an edit of an old one fails here.
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DRIZZLE = join(ROOT, 'drizzle');

function problems(drizzleDir: string, listText: string): string[] {
  const listed = new Map(
    listText
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => {
        const [hash, file] = l.trim().split(/\s+/);
        return [file, hash] as [string, string];
      }),
  );
  const journal = JSON.parse(readFileSync(join(drizzleDir, 'meta/_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  const out: string[] = [];
  for (const { tag } of journal.entries) {
    const file = `${tag}.sql`;
    const want = listed.get(file);
    if (want === undefined) {
      out.push(`${file} is new: add its line to packages/db/migrations.sha256`);
      continue;
    }
    // Line endings normalized, so a checkout that converts them does not read as an edit.
    const got = createHash('sha256')
      .update(readFileSync(join(drizzleDir, file), 'utf8').replace(/\r\n/g, '\n'))
      .digest('hex');
    if (got !== want) {
      out.push(
        `${file} changed. Migrations are add-only: never edit a migration already in the journal; add a new one.`,
      );
    }
  }
  const tags = new Set(journal.entries.map((e) => `${e.tag}.sql`));
  for (const file of listed.keys()) {
    if (!tags.has(file))
      out.push(`${file} is in migrations.sha256 but not in the journal: migrations are add-only`);
  }
  for (const file of readdirSync(drizzleDir).filter((f) => f.endsWith('.sql'))) {
    if (!tags.has(file)) out.push(`${file} is not in the journal`);
  }
  return out;
}

const list = readFileSync(join(ROOT, 'migrations.sha256'), 'utf8');

describe('migrations are add-only', () => {
  it('no migration in the journal changed, and each one has its hash line', () => {
    expect(problems(DRIZZLE, list)).toEqual([]);
  });

  it('fails on an edited copy of an old migration, with the add-only message', () => {
    const copy = mkdtempSync(join(tmpdir(), 'migrations-'));
    cpSync(DRIZZLE, copy, { recursive: true });
    writeFileSync(
      join(copy, '0000_init.sql'),
      `${readFileSync(join(DRIZZLE, '0000_init.sql'), 'utf8')}\n-- edit\n`,
    );
    const found = problems(copy, list);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('0000_init.sql changed');
    expect(found[0]).toContain('add-only');
  });

  it('fails on a hash line or a migration file that the journal does not list', () => {
    const copy = mkdtempSync(join(tmpdir(), 'migrations-'));
    cpSync(DRIZZLE, copy, { recursive: true });
    writeFileSync(join(copy, '9999_stray.sql'), 'SELECT 1;\n');
    expect(problems(copy, `${list}\n${'0'.repeat(64)}  9998_gone.sql\n`)).toEqual([
      expect.stringContaining('9998_gone.sql is in migrations.sha256 but not in the journal'),
      expect.stringContaining('9999_stray.sql is not in the journal'),
    ]);
  });

  it('fails on a journal migration with no hash line', () => {
    const lines = list.split('\n').filter((l) => !l.includes('0023_'));
    expect(problems(DRIZZLE, lines.join('\n'))).toEqual([
      expect.stringContaining('0023_forward_records_from_guard.sql is new'),
    ]);
  });
});
