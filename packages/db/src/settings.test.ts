import { eq, is, sql } from 'drizzle-orm';
import { SQLiteTable, getTableConfig, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import * as schema from './schema';
import { activityLog, appSettings } from './schema';
import {
  USER_TAX_TABLES,
  checkTaxRegimeChange,
  getSetting,
  navTolerances,
  parseNavTolerances,
  parseRecheckMinutes,
  RECHECK_DEFAULT_MINUTES,
  recheckMinutes,
  setSetting,
  taxRegimeDeclaration,
  unmatchedTolerances,
  userTaxDataExists,
} from './settings';
import { appendForward, registerVersion } from './strategies';
import { testDb, testVersion } from './testing';

describe('settings', () => {
  it('validates values and keeps the base currency once set', async () => {
    const db = await testDb();
    await expect(setSetting(db, 'base_currency', 'yen')).rejects.toThrow(/valid/);
    await setSetting(db, 'base_currency', 'XXX');
    await setSetting(db, 'base_currency', 'XXX');
    await expect(setSetting(db, 'base_currency', 'YYY')).rejects.toThrow(/cannot be changed/);
    expect(await getSetting(db, 'base_currency')).toBe('XXX');
    await expect(setSetting(db, 'time_zone', 'Mars/Base')).rejects.toThrow();
    await setSetting(db, 'time_zone', 'Europe/Paris');
    expect(await getSetting(db, 'time_zone')).toBe('Europe/Paris');
  });

  it('validates the red re-check minutes: whole minutes 0..600, default 60', async () => {
    const db = await testDb();
    expect(RECHECK_DEFAULT_MINUTES).toBe(60);
    expect(await recheckMinutes(db)).toEqual({ minutes: 60 });
    for (const bad of ['', ' 60', '60 ', '-1', '1.5', '601', '1e2', 'sixty', '00601', '99999']) {
      expect(parseRecheckMinutes(bad)).toBeNull();
      await expect(setSetting(db, 'red_recheck_minutes_before_open', bad)).rejects.toThrow(/valid/);
    }
    for (const [text, n] of [
      ['0', 0],
      ['90', 90],
      ['600', 600],
    ] as const) {
      await setSetting(db, 'red_recheck_minutes_before_open', text);
      expect(await recheckMinutes(db)).toEqual({ minutes: n });
    }
    // A stored value that no longer parses (a hand edit) is reported, never read as the default.
    await db.update(appSettings).set({ value: '9000' });
    expect(await recheckMinutes(db)).toEqual({ invalid: '9000' });
  });

  it('validates the layer D NAV tolerances: a map of ticker to a fraction in (0, 0.2]', async () => {
    const db = await testDb();
    expect(await navTolerances(db)).toEqual({ tolerances: {}, invalid: false });
    for (const bad of [
      '',
      '[]',
      'null',
      '{"AAA":0}',
      '{"AAA":-0.01}',
      '{"AAA":0.21}',
      '{"AAA":"0.01"}',
      '{"A A":0.01}',
      '{"AAA":null}',
    ]) {
      expect(parseNavTolerances(bad, { strict: true })).toHaveProperty('problems');
      await expect(setSetting(db, 'issuer_nav_tolerance', bad)).rejects.toThrow(/valid/);
    }
    expect(parseNavTolerances('{}', { strict: true })).toEqual({ tolerances: {} });
    await setSetting(db, 'issuer_nav_tolerance', '{"AAA":0.005,"BBB":0.2}');
    expect(await navTolerances(db)).toEqual({
      tolerances: { AAA: 0.005, BBB: 0.2 },
      invalid: false,
    });
    expect(unmatchedTolerances({ BBB: 0.2, AAA: 0.005, ZZZ: 0.01 }, ['AAA'])).toEqual([
      'BBB',
      'ZZZ',
    ]);
    // A ticker named like an object property is still only what was set.
    await setSetting(db, 'issuer_nav_tolerance', '{"__proto__":0.01}');
    const t = (await navTolerances(db)).tolerances;
    expect(Object.hasOwn(t, '__proto__')).toBe(true);
    expect(Object.hasOwn(t, 'constructor')).toBe(false);
    // A stored value that no longer parses (a hand edit) is reported, not read as "none set".
    await db.update(appSettings).set({ value: '{"AAA":5}' });
    expect(await navTolerances(db)).toEqual({ tolerances: {}, invalid: true });
  });

  it('refuses a NAV tolerance map with a ticker given twice, with every reason, nothing changed', async () => {
    const db = await testDb();
    await setSetting(db, 'issuer_nav_tolerance', '{"AAA":0.005}');
    // `JSON.parse` would read the last value (0.01) without a word; the strict reader refuses it.
    const twice = '{"AAA":0.005,"BBB":0.002,"AAA":0.01}';
    expect(parseNavTolerances(twice, { strict: true })).toEqual({
      problems: ['"AAA" is given twice in one object'],
    });
    await expect(setSetting(db, 'issuer_nav_tolerance', twice)).rejects.toThrow(
      'Not a valid issuer_nav_tolerance:\n- "AAA" is given twice in one object',
    );
    // Every problem is named, not only the first.
    expect(parseNavTolerances('{"A A":0.01,"BBB":0.5,"CCC":"0.01"}', { strict: true })).toEqual({
      problems: [
        '"A A" is not a ticker (1 to 20 characters, no spaces)',
        '"BBB" must be a number above 0 and at most 0.2 (got 0.5)',
        '"CCC" must be a number above 0 and at most 0.2 (got "0.01")',
      ],
    });
    expect(parseNavTolerances('[]', { strict: true })).toEqual({
      problems: ['must be a JSON map of ticker to a fraction such as {"<TICKER>":0.005}'],
    });
    expect(await getSetting(db, 'issuer_nav_tolerance')).toBe('{"AAA":0.005}');
  });

  it('reads a stored NAV tolerance map with a ticker given twice as before (last value); refuses it when set', async () => {
    const db = await testDb();
    const twice = '{"AAA":0.01,"AAA":0.02}';
    // The daily reader is unchanged while the live path is held during the A1 run: a stored map
    // (only a hand edit or an older install can hold one) is read with `JSON.parse`.
    await db.insert(appSettings).values({ key: 'issuer_nav_tolerance', value: twice });
    expect(parseNavTolerances(twice, { strict: false })).toEqual({ tolerances: { AAA: 0.02 } });
    expect(await navTolerances(db)).toEqual({ tolerances: { AAA: 0.02 }, invalid: false });
    // Setting it is strict: refused, the stored value unchanged.
    await expect(setSetting(db, 'issuer_nav_tolerance', twice)).rejects.toThrow(
      '"AAA" is given twice in one object',
    );
    expect(await getSetting(db, 'issuer_nav_tolerance')).toBe(twice);
    // The daily reader still reports a stored value that is not a valid map.
    expect(parseNavTolerances('{"AAA":5}', { strict: false })).toHaveProperty('problems');
  });

  it('takes forward_records_from only as a real calendar date', async () => {
    const db = await testDb();
    for (const bad of [
      '2026-02-30',
      '2026-13-01',
      '2026-00-10',
      '2025-02-29',
      '26-01-05',
      '2026-1-5',
      '2026-01-05T00:00',
      '',
    ]) {
      await expect(setSetting(db, 'forward_records_from', bad)).rejects.toThrow(
        `Not a valid forward_records_from: ${bad}`,
      );
    }
    expect(await getSetting(db, 'forward_records_from')).toBeUndefined();
    await setSetting(db, 'forward_records_from', '2028-02-29');
    expect(await getSetting(db, 'forward_records_from')).toBe('2028-02-29');
  });

  it('keeps forward_records_from once any version is registered', async () => {
    const db = await testDb();
    // Before any registration it may be corrected.
    await setSetting(db, 'forward_records_from', '2026-01-06');
    await setSetting(db, 'forward_records_from', '2026-01-05');
    await registerVersion(db, {
      ownerId: null,
      name: 'Library one',
      ...testVersion(),
    });
    const logged = async () =>
      (await db.select().from(activityLog)).filter((r) => r.action === 'setting.set').length;
    const before = await logged();
    await expect(setSetting(db, 'forward_records_from', '2026-01-06')).rejects.toThrow(
      'forward_records_from is 2026-01-05 and cannot be changed: strategy versions are registered',
    );
    expect(await getSetting(db, 'forward_records_from')).toBe('2026-01-05');
    expect(await logged()).toBe(before);
    // The same value again is not a change.
    await setSetting(db, 'forward_records_from', '2026-01-05');
    // A hand edit cannot move it either (migration 0023): delete-then-set is refused at the delete.
    await expect(
      db.delete(appSettings).where(eq(appSettings.key, 'forward_records_from')),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({
        message: expect.stringContaining('forward_records_from is kept once a strategy version'),
      }),
    });
    expect(await getSetting(db, 'forward_records_from')).toBe('2026-01-05');
  });

  it('refuses a raw update, delete or replace of forward_records_from once a version is registered (0023)', async () => {
    const db = await testDb();
    const refused = {
      cause: expect.objectContaining({
        message: expect.stringContaining('forward_records_from is kept once a strategy version'),
      }),
    };
    const key = sql`'forward_records_from'`;
    // No version yet: the row may be corrected or removed by hand.
    await db.run(
      sql`INSERT INTO app_settings (key, value, updated_at) VALUES (${key}, '"2026-01-05"', 't')`,
    );
    await db.run(sql`UPDATE app_settings SET value = '"2026-01-06"' WHERE key = ${key}`);
    await db.run(sql`DELETE FROM app_settings WHERE key = ${key}`);
    expect(await getSetting(db, 'forward_records_from')).toBeUndefined();
    // A version registered while it is unset: the first setting is an insert, allowed.
    await registerVersion(db, { ownerId: null, name: 'Library one', ...testVersion() });
    await db.run(
      sql`INSERT INTO app_settings (key, value, updated_at) VALUES (${key}, '"2026-01-05"', 't')`,
    );
    for (const statement of [
      sql`UPDATE app_settings SET value = '"2026-01-06"' WHERE key = ${key}`,
      sql`UPDATE app_settings SET key = 'other' WHERE key = ${key}`,
      sql`DELETE FROM app_settings WHERE key = ${key}`,
      sql`DELETE FROM app_settings`,
      sql`INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (${key}, '"2026-01-06"', 't2')`,
      sql`REPLACE INTO app_settings (key, value, updated_at) VALUES (${key}, '"2026-01-06"', 't2')`,
    ]) {
      await expect(db.run(statement)).rejects.toMatchObject(refused);
      expect(await getSetting(db, 'forward_records_from')).toBe('2026-01-05');
    }
    // An update that changes nothing (the same value again; setSetting's upsert) is allowed, and
    // other settings are untouched by the guard.
    await db.run(
      sql`UPDATE app_settings SET value = '"2026-01-05"', updated_at = 't3' WHERE key = ${key}`,
    );
    await setSetting(db, 'forward_records_from', '2026-01-05');
    await setSetting(db, 'time_zone', 'Asia/Tokyo');
    await db.run(sql`DELETE FROM app_settings WHERE key = 'time_zone'`);
    expect(await getSetting(db, 'forward_records_from')).toBe('2026-01-05');
  });

  it('refuses a first forward_records_from while forward entries exist', async () => {
    // Only reachable with forward entries and no row: entries written before the gate (no
    // install does that) in a database with no version guard yet. Simulated by appending before
    // the first setting.
    const db = await testDb();
    const version = await registerVersion(db, {
      ownerId: null,
      name: 'Library one',
      ...testVersion(),
    });
    await appendForward(
      db,
      version,
      {
        date: '2026-01-08',
        allocation: 'A',
        holdings: [{ ticker: 'AAA', weight: 100 }],
        safeStateApplied: false,
        dataStatus: 'green',
        equity: 1,
        detail: {},
      },
      null,
    );
    await expect(setSetting(db, 'forward_records_from', '2026-01-07')).rejects.toThrow(
      'forward_records_from is not set but forward records exist',
    );
    expect(await getSetting(db, 'forward_records_from')).toBeUndefined();
  });

  it('sets tax_regime only to a loaded regime, and keeps it while users have tax data', async () => {
    const db = await testDb();
    const ex = { key: 'examplia', version: '1', fingerprint: 'f1' };
    const other = { key: 'other', version: '1', fingerprint: 'o1' };
    await expect(
      setSetting(db, 'tax_regime', 'Bad Key', 'cli', { taxRegimes: [] }),
    ).rejects.toThrow(/valid/);
    // Without the loaded regimes at hand (`pnpm settings set`), refused: the key is unchecked.
    await expect(setSetting(db, 'tax_regime', 'examplia')).rejects.toThrow(/pnpm plugins/);
    await expect(
      setSetting(db, 'tax_regime', 'other', 'cli', { taxRegimes: [ex] }),
    ).rejects.toThrow(/No loaded tax regime has the key other \(loaded: examplia\)/);
    expect(await taxRegimeDeclaration(db)).toBeUndefined();
    await setSetting(db, 'tax_regime', 'examplia', 'cli', { taxRegimes: [ex, other] });
    expect(await taxRegimeDeclaration(db)).toEqual(ex);
    // No user tax data yet: a change of regime, or of its declaration, is allowed.
    await setSetting(db, 'tax_regime', 'other', 'cli', { taxRegimes: [ex, other] });
    expect(await getSetting(db, 'tax_regime')).toBe('other');
    const other2 = { ...other, version: '2', fingerprint: 'o2' };
    await setSetting(db, 'tax_regime', 'other', 'cli', { taxRegimes: [ex, other2] });
    expect(await taxRegimeDeclaration(db)).toEqual(other2);

    // With a row in a user tax table: neither the regime nor its declaration can change (the
    // same declaration can be set again).
    const lots = sqliteTable('test_tax_lots', { ownerId: text('owner_id').notNull() });
    await db.run(sql`CREATE TABLE test_tax_lots (owner_id text NOT NULL)`);
    expect(await userTaxDataExists(db, [lots])).toBe(false);
    await checkTaxRegimeChange(db, 'examplia', [ex, other2], [lots]);
    await db.insert(lots).values({ ownerId: 'u1' });
    expect(await userTaxDataExists(db, [lots])).toBe(true);
    await expect(checkTaxRegimeChange(db, 'examplia', [ex, other2], [lots])).rejects.toThrow(
      /tax_regime is other and cannot be changed/,
    );
    expect(await checkTaxRegimeChange(db, 'other', [ex, other2], [lots])).toEqual(other2);
    await expect(checkTaxRegimeChange(db, 'other', [ex, other], [lots])).rejects.toThrow(
      /The other regime's rules changed since it was set \(version 2, now version 1\)/,
    );
    // A stored declaration that cannot be read matches nothing.
    await db
      .update(appSettings)
      .set({ value: 'garbage' })
      .where(sql`${appSettings.key} = 'tax_regime_declaration'`);
    expect(await taxRegimeDeclaration(db)).toEqual({ invalid: true });
    await expect(checkTaxRegimeChange(db, 'other', [other2], [lots])).rejects.toThrow(
      /an unknown declaration/,
    );
  });

  it('lists every per-user table as tax data or not, so the tax_regime lock never misses one', () => {
    // Per-user tables that hold no tax data. A new table with an owner_id must be added here or
    // to USER_TAX_TABLES (the tax engine's accounts, lots, quota ledger, carryforward).
    const notTax = [
      'user_settings',
      'strategies',
      'strategy_versions',
      'journal_entries',
      'notification_channels',
      'alerts_sent',
    ];
    const taxNames = USER_TAX_TABLES.map((t) => getTableConfig(t).name);
    const owned = (Object.values(schema) as unknown[])
      .filter((v): v is SQLiteTable => is(v, SQLiteTable))
      .map((t) => getTableConfig(t))
      .filter((c) => c.columns.some((col) => col.name === 'owner_id'))
      .map((c) => c.name)
      .sort();
    expect(owned).toEqual([...notTax, ...taxNames].sort());
  });
});
