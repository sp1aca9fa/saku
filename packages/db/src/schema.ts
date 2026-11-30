// Drizzle schema, Stage A1 tables (system design section 5). Prices and returns are `real`
// (float64); money is decimal text with its currency; trading dates are `YYYY-MM-DD` text
// (America/New_York); timestamps are ISO 8601 UTC text. Migrations are add-only.
import {
  CHECK_LAYERS,
  FX_KINDS,
  HEALTH_STATUSES,
  JOB_STATUSES,
  JOB_TYPES,
  PLUGIN_KINDS,
  QUOTA_WINDOWS,
  RAW_BAR_FIELDS,
  SOURCE_ROLES,
} from '@saku/core';
import { type SQL, sql } from 'drizzle-orm';
import {
  type AnySQLiteColumn,
  blob,
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const nowIso = () => new Date().toISOString();

const id = () =>
  text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());

const serial = () => integer('id').primaryKey({ autoIncrement: true });

const createdAt = () => text('created_at').notNull().$defaultFn(nowIso);

/** `column IN ('a', 'b', ...)`; values are compile-time constants, so inlining is safe. */
function oneOf(column: AnySQLiteColumn, values: readonly string[]): SQL {
  const list = values.map((v) => `'${v.replaceAll("'", "''")}'`).join(', ');
  return sql`${column} IN (${sql.raw(list)})`;
}

// ---------------------------------------------------------------------------------------------
// Accounts and auth

export const users = sqliteTable(
  'users',
  {
    id: id(),
    username: text('username').notNull(),
    /** Null until the account is set up (password chosen through the setup link or the CLI). */
    passwordHash: text('password_hash'),
    /** TOTP secret, encrypted with AUTH_SECRET. Null until the authenticator is set up. */
    totpSecretEnc: text('totp_secret_enc'),
    /** Last accepted TOTP time step; codes at or before it are refused (replay protection). */
    totpLastStep: integer('totp_last_step'),
    isAdmin: integer('is_admin', { mode: 'boolean' }).notNull().default(false),
    disabledAt: text('disabled_at'),
    /** The user's language (a language code); null follows the install's primary language. */
    language: text('language'),
    /** Hash of the one-time setup link's token, and when it stops working (24 hours). */
    setupTokenHash: text('setup_token_hash'),
    setupExpiresAt: text('setup_expires_at'),
    createdAt: createdAt(),
    updatedAt: text('updated_at').notNull().$defaultFn(nowIso).$onUpdateFn(nowIso),
  },
  (t) => [uniqueIndex('users_username_uq').on(t.username)],
);

export const userDevices = sqliteTable(
  'user_devices',
  {
    id: id(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    label: text('label'),
    createdAt: createdAt(),
    lastSeenAt: text('last_seen_at').notNull(),
    revokedAt: text('revoked_at'),
  },
  (t) => [index('user_devices_user_idx').on(t.userId, t.revokedAt)],
);

export const backupCodes = sqliteTable(
  'backup_codes',
  {
    id: id(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    codeHash: text('code_hash').notNull(),
    usedAt: text('used_at'),
    createdAt: createdAt(),
  },
  (t) => [index('backup_codes_user_idx').on(t.userId)],
);

export const loginAttempts = sqliteTable(
  'login_attempts',
  {
    id: serial(),
    ipHash: text('ip_hash').notNull(),
    usernameHash: text('username_hash'),
    attemptedAt: text('attempted_at').notNull(),
    success: integer('success', { mode: 'boolean' }).notNull(),
  },
  (t) => [
    index('login_attempts_ip_idx').on(t.ipHash, t.attemptedAt),
    index('login_attempts_user_idx').on(t.usernameHash, t.attemptedAt),
    index('login_attempts_time_idx').on(t.attemptedAt),
  ],
);

// ---------------------------------------------------------------------------------------------
// Settings

/** Install-wide admin settings (base currency, time zone, languages, regime, ...), JSON values. */
export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).notNull(),
  updatedAt: text('updated_at').notNull().$defaultFn(nowIso).$onUpdateFn(nowIso),
});

/**
 * The base currency's deposit rate as a dated series (requirements 05 `CASH_BASE`, 01 "Bank
 * deposits", 12): each entry applies from its `from_date` until the next one; read only through
 * `depositRateAsOf` (no look-ahead). Append-only (triggers in migrations 0018, 0020): an entry is
 * never edited or removed; a new one starts after every earlier one or before the earliest (a
 * backfill, where every reader saw unknown), never on or between existing dates. A wrong value is
 * corrected by a row in `deposit_rate_revisions`. `rate_pct` is decimal text (percent a year).
 */
export const depositRates = sqliteTable(
  'deposit_rates',
  {
    id: serial(),
    ratePct: text('rate_pct').notNull(),
    fromDate: text('from_date').notNull(),
    currency: text('currency').notNull(),
    /** Who added it (`cli`, or a user id later). */
    actor: text('actor').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('deposit_rates_from_uq').on(t.fromDate)],
);

/**
 * Corrections of a deposit rate entry's rate (the revision log: stored data is never silently
 * overwritten). Each row names the entry, the rate it replaces (the entry's, or the previous
 * correction's: a trigger checks the chain), the new rate, why, who and when. Append-only
 * (triggers in migration 0020). `depositRateAsOf` reads the latest correction known by its
 * `knownBy`.
 */
export const depositRateRevisions = sqliteTable(
  'deposit_rate_revisions',
  {
    id: serial(),
    entryId: integer('entry_id')
      .notNull()
      .references(() => depositRates.id),
    oldRatePct: text('old_rate_pct').notNull(),
    newRatePct: text('new_rate_pct').notNull(),
    reason: text('reason').notNull(),
    actor: text('actor').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('deposit_rate_revisions_entry_idx').on(t.entryId)],
);

export const userSettings = sqliteTable('user_settings', {
  ownerId: text('owner_id')
    .primaryKey()
    .references(() => users.id),
  /** Decimal text; null uses the install's default example amount. */
  exampleAmount: text('example_amount'),
  exampleCurrency: text('example_currency'),
  defaults: text('defaults', { mode: 'json' }).$type<Record<string, unknown>>(),
  updatedAt: text('updated_at').notNull().$defaultFn(nowIso).$onUpdateFn(nowIso),
});

// ---------------------------------------------------------------------------------------------
// Plug-ins and sources

/** Each plug-in's self-description (`PluginInfo`), saved by every job run. */
export const pluginInfo = sqliteTable(
  'plugin_info',
  {
    key: text('key').notNull(),
    kind: text('kind', { enum: PLUGIN_KINDS }).notNull(),
    description: text('description', { mode: 'json' }).notNull(),
    savedAt: text('saved_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.key, t.kind] }),
    check('plugin_info_kind_check', oneOf(t.kind, PLUGIN_KINDS)),
  ],
);

/** The admin's choice of sources per data kind ('bars', 'fx', 'series', ...), in order. */
export const sourceRoles = sqliteTable(
  'source_roles',
  {
    dataKind: text('data_kind').notNull(),
    pluginKey: text('plugin_key').notNull(),
    role: text('role', { enum: SOURCE_ROLES }).notNull(),
    position: integer('position').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.dataKind, t.pluginKey] }),
    check('source_roles_role_check', oneOf(t.role, SOURCE_ROLES)),
  ],
);

// ---------------------------------------------------------------------------------------------
// Market data (global; only jobs write it)

export const symbols = sqliteTable(
  'symbols',
  {
    id: serial(),
    ticker: text('ticker').notNull(),
    tier: integer('tier').notNull(),
    assetClass: text('asset_class').notNull(),
    currency: text('currency').notNull(),
    exchange: text('exchange'),
    /** Daily leverage against the underlying (2 for SSO); 1 for unleveraged funds. */
    leverageFactor: real('leverage_factor').notNull().default(1),
    underlyingSymbolId: integer('underlying_symbol_id').references(
      (): AnySQLiteColumn => symbols.id,
    ),
    issuer: text('issuer'),
    /**
     * Country the fund is domiciled in (ISO 3166-1 alpha-2): where its dividends are paid from,
     * for withholding at source (tax regimes). Null: not stated (withholding unknown).
     */
    domicile: text('domicile'),
    /** A series of the index the fund tracks (layer C check), e.g. a FRED index level. */
    indexSeries: text('index_series'),
    inceptionDate: text('inception_date'),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
  },
  (t) => [uniqueIndex('symbols_ticker_uq').on(t.ticker)],
);

/**
 * The symbol fields an import declares (`SymbolInput`, `pnpm symbols import`): a re-import that
 * changes one writes a `symbol_revisions` row (C38).
 */
export const SYMBOL_REVISION_FIELDS = [
  'tier',
  'assetClass',
  'currency',
  'leverageFactor',
  'underlying',
  'issuer',
  'indexSeries',
  'domicile',
] as const;
export type SymbolRevisionField = (typeof SYMBOL_REVISION_FIELDS)[number];

/**
 * The revision log of symbol fields (requirements 03, 04; decisions log C38): a re-import that
 * changes or clears a stored field writes one row per field, with the value it replaces, the new
 * one, the reason the import gave, who and when; never a silent overwrite. Values as text: numbers
 * in their shortest round-trip form (`String(n)`), `underlying` as the underlying's ticker; null
 * when unset. Append-only, a reason required, never a row that changes nothing (triggers in
 * migration 0022).
 */
export const symbolRevisions = sqliteTable(
  'symbol_revisions',
  {
    id: serial(),
    symbolId: integer('symbol_id')
      .notNull()
      .references(() => symbols.id),
    field: text('field', { enum: SYMBOL_REVISION_FIELDS }).notNull(),
    oldValue: text('old_value'),
    newValue: text('new_value'),
    reason: text('reason').notNull(),
    /** Who imported (`cli`, or a user id later). */
    actor: text('actor').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('symbol_revisions_symbol_idx').on(t.symbolId),
    check('symbol_revisions_field_check', oneOf(t.field, SYMBOL_REVISION_FIELDS)),
  ],
);

/** Every bar as each source sent it. Never deleted; changes to raw fields go to `bar_revisions`. */
export const barsRaw = sqliteTable(
  'bars_raw',
  {
    symbolId: integer('symbol_id')
      .notNull()
      .references(() => symbols.id),
    date: text('date').notNull(),
    source: text('source').notNull(),
    open: real('open'),
    high: real('high'),
    low: real('low'),
    close: real('close').notNull(),
    /** True when the source's close is already split-adjusted (Yahoo); un-split before comparing. */
    closeIsSplitAdjusted: integer('close_is_split_adjusted', { mode: 'boolean' })
      .notNull()
      .default(false),
    volume: real('volume'),
    divCash: real('div_cash').notNull().default(0),
    splitFactor: real('split_factor').notNull().default(1),
    /** The provider's adjusted close: latest snapshot, for return comparisons only. */
    providerAdjClose: real('provider_adj_close'),
    fetchedAt: text('fetched_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.symbolId, t.date, t.source] })],
);

/** Canonical bars: the primary's values (or a stand-in's), with our adjusted series. */
export const bars = sqliteTable(
  'bars',
  {
    symbolId: integer('symbol_id')
      .notNull()
      .references(() => symbols.id),
    date: text('date').notNull(),
    open: real('open'),
    high: real('high'),
    low: real('low'),
    close: real('close').notNull(),
    volume: real('volume'),
    divCash: real('div_cash').notNull().default(0),
    splitFactor: real('split_factor').notNull().default(1),
    /** Ours: forward-accumulated total-return index, 1.0 on the first date. */
    adjClose: real('adj_close'),
    source: text('source').notNull(),
    standIn: integer('stand_in', { mode: 'boolean' }).notNull().default(false),
    status: text('status', { enum: HEALTH_STATUSES }),
    /**
     * A stand-in bar's band and basis as this build computed them (0012): the decision-margin
     * test reads them for a closed stand-in whose price changed (its `stand_ins` row is frozen).
     */
    standInBand: real('stand_in_band'),
    standInBasis: text('stand_in_basis'),
  },
  (t) => [
    primaryKey({ columns: [t.symbolId, t.date] }),
    check('bars_status_check', sql`${t.status} IS NULL OR ${oneOf(t.status, HEALTH_STATUSES)}`),
  ],
);

export const barRevisions = sqliteTable(
  'bar_revisions',
  {
    id: serial(),
    symbolId: integer('symbol_id')
      .notNull()
      .references(() => symbols.id),
    date: text('date').notNull(),
    source: text('source').notNull(),
    field: text('field', { enum: RAW_BAR_FIELDS }).notNull(),
    oldValue: real('old_value'),
    newValue: real('new_value'),
    detectedAt: text('detected_at').notNull(),
    runId: text('run_id').references(() => jobRuns.id),
  },
  (t) => [
    index('bar_revisions_symbol_idx').on(t.symbolId, t.date),
    index('bar_revisions_run_idx').on(t.runId),
    check('bar_revisions_field_check', oneOf(t.field, RAW_BAR_FIELDS)),
  ],
);

/** One row per provider re-adjustment of its adjusted values (one per refetch, not per day). */
export const readjustments = sqliteTable(
  'readjustments',
  {
    id: serial(),
    symbolId: integer('symbol_id')
      .notNull()
      .references(() => symbols.id),
    source: text('source').notNull(),
    fromDate: text('from_date').notNull(),
    toDate: text('to_date').notNull(),
    factor: real('factor').notNull(),
    detectedAt: text('detected_at').notNull(),
    runId: text('run_id').references(() => jobRuns.id),
  },
  (t) => [index('readjustments_symbol_idx').on(t.symbolId, t.source)],
);

/**
 * Exchange rates. A changed value for a date is a new row (the old one stays), so `asOf` can
 * return what was known at any moment: `known_at` is when the source published the value, or
 * when we fetched it if the source does not say.
 */
export const fxRates = sqliteTable(
  'fx_rates',
  {
    pair: text('pair').notNull(),
    date: text('date').notNull(),
    source: text('source').notNull(),
    kind: text('kind', { enum: FX_KINDS }).notNull(),
    rate: real('rate').notNull(),
    publishedAt: text('published_at'),
    fetchedAt: text('fetched_at').notNull(),
    knownAt: text('known_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.pair, t.kind, t.date, t.source, t.knownAt, t.fetchedAt] }),
    check('fx_rates_kind_check', oneOf(t.kind, FX_KINDS)),
  ],
);

/** Dated series (rates, index levels, later macro). Kept by vintage like `fx_rates`. */
export const series = sqliteTable(
  'series',
  {
    series: text('series').notNull(),
    date: text('date').notNull(),
    source: text('source').notNull(),
    value: real('value').notNull(),
    publishedAt: text('published_at'),
    fetchedAt: text('fetched_at').notNull(),
    knownAt: text('known_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.series, t.date, t.source, t.knownAt, t.fetchedAt] })],
);

/**
 * A source's withdrawal of a series value (spec 2026-10-30 withdrawn-values): from `known_at` on
 * the source has no value for that date, until a later `series` row for it. Kept apart from
 * `series` so its NOT NULL `value` never holds a stand-in number; nothing in `series` is changed
 * or deleted. `known_at` as in `series`.
 */
export const seriesWithdrawals = sqliteTable(
  'series_withdrawals',
  {
    series: text('series').notNull(),
    date: text('date').notNull(),
    source: text('source').notNull(),
    publishedAt: text('published_at'),
    fetchedAt: text('fetched_at').notNull(),
    knownAt: text('known_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.series, t.date, t.source, t.knownAt, t.fetchedAt] })],
);

/**
 * The span a series response complete for its span covered, per compared full fetch (spec
 * 2026-10-31 vanished-values): its first point's date and the requested end (`last_date`).
 * Append-only. Read only to tell which stored dates are newly before the served span (logged
 * once, not every run); never used for a value.
 */
export const seriesSpans = sqliteTable(
  'series_spans',
  {
    series: text('series').notNull(),
    source: text('source').notNull(),
    fetchedAt: text('fetched_at').notNull(),
    firstDate: text('first_date').notNull(),
    lastDate: text('last_date').notNull(),
  },
  (t) => [primaryKey({ columns: [t.series, t.source, t.fetchedAt] })],
);

/** A source's withdrawal of an exchange rate, as `series_withdrawals` for `fx_rates`. */
export const fxWithdrawals = sqliteTable(
  'fx_withdrawals',
  {
    pair: text('pair').notNull(),
    date: text('date').notNull(),
    source: text('source').notNull(),
    kind: text('kind', { enum: FX_KINDS }).notNull(),
    publishedAt: text('published_at'),
    fetchedAt: text('fetched_at').notNull(),
    knownAt: text('known_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.pair, t.kind, t.date, t.source, t.knownAt, t.fetchedAt] }),
    check('fx_withdrawals_kind_check', oneOf(t.kind, FX_KINDS)),
  ],
);

/**
 * What fund issuers publish (layer D, best effort): NAV, distributions and splits per date. A
 * changed value is a new row (the latest fetch counts), never an overwrite.
 */
export const issuerRecords = sqliteTable(
  'issuer_records',
  {
    symbolId: integer('symbol_id')
      .notNull()
      .references(() => symbols.id),
    source: text('source').notNull(),
    date: text('date').notNull(),
    nav: real('nav'),
    /**
     * The currency (ISO 4217) of the record's NAV and distribution, as the issuer states it
     * (`IssuerRecord.currency`); added in 0007.
     */
    currency: text('currency'),
    distribution: real('distribution'),
    split: real('split'),
    fetchedAt: text('fetched_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.symbolId, t.source, t.date, t.fetchedAt] })],
);

// ---------------------------------------------------------------------------------------------
// Checks and health

export const checkResults = sqliteTable(
  'check_results',
  {
    id: serial(),
    runId: text('run_id')
      .notNull()
      .references(() => jobRuns.id),
    layer: text('layer', { enum: CHECK_LAYERS }).notNull(),
    checkName: text('check_name').notNull(),
    symbolId: integer('symbol_id').references(() => symbols.id),
    /** The source checked (layer A), or the secondary compared with the primary (layer B). */
    source: text('source'),
    date: text('date').notNull(),
    status: text('status', { enum: HEALTH_STATUSES }).notNull(),
    observed: real('observed'),
    expected: real('expected'),
    tolerance: real('tolerance'),
    message: text('message'),
  },
  (t) => [
    index('check_results_run_idx').on(t.runId),
    index('check_results_date_idx').on(t.date, t.symbolId),
    check('check_results_layer_check', oneOf(t.layer, CHECK_LAYERS)),
    check('check_results_status_check', oneOf(t.status, HEALTH_STATUSES)),
  ],
);

/** Weekly full-history passes: one row per (run, layer, check). */
export const checkSummaries = sqliteTable(
  'check_summaries',
  {
    runId: text('run_id')
      .notNull()
      .references(() => jobRuns.id),
    layer: text('layer', { enum: CHECK_LAYERS }).notNull(),
    checkName: text('check_name').notNull(),
    checked: integer('checked').notNull(),
    passed: integer('passed').notNull(),
    maxDeviation: real('max_deviation'),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.layer, t.checkName] }),
    check('check_summaries_layer_check', oneOf(t.layer, CHECK_LAYERS)),
  ],
);

/** Health per trading date and symbol (null symbol = overall), as each run found it. */
/**
 * Secondary bars used for a day the primary lacked (requirements 04, stand-in rule). The primary's
 * value, once it arrives, is filled in with the difference; forward records that used the
 * stand-in are annotated from here, never edited.
 */
export const standIns = sqliteTable(
  'stand_ins',
  {
    symbolId: integer('symbol_id')
      .notNull()
      .references(() => symbols.id),
    date: text('date').notNull(),
    source: text('source').notNull(),
    close: real('close').notNull(),
    /** Relative price uncertainty for the decision-margin test. */
    band: real('band').notNull(),
    basis: text('basis').notNull(),
    runId: text('run_id').references(() => jobRuns.id),
    createdAt: createdAt(),
    primaryClose: real('primary_close'),
    /** |primary / stand-in - 1| once the primary arrived. */
    deviation: real('deviation'),
    resolvedAt: text('resolved_at'),
    resolvedRunId: text('resolved_run_id').references(() => jobRuns.id),
    /**
     * Closed by an admin (requirements 04 stand-in rule 5, `pnpm sources stand-in close`): the
     * primary will not replace it, so nothing waits on it any more. When (ISO 8601 instant), by
     * whom (the admin's user id) and why. Set once with all three, never changed, and the row's
     * stand-in values are frozen from then on (triggers, migration 0011); a primary that arrives
     * later still resolves it (the `resolved_*` columns).
     */
    closedAt: text('closed_at'),
    closedBy: text('closed_by').references(() => users.id),
    closeReason: text('close_reason'),
  },
  (t) => [primaryKey({ columns: [t.symbolId, t.date] })],
);

/**
 * Every admin close of a stand-in (requirements 04 stand-in rule 5; 0012), append-only
 * (triggers): the price closed (source, close, band and basis of the canonical stand-in bar then),
 * by whom and why. A stand-in is settled while its latest close (the latest row here, else the
 * `stand_ins` close columns of a close made before 0012) matches its canonical bar; a later
 * price on that day reopens it, and an admin may close it again (a new row).
 */
export const standInCloses = sqliteTable(
  'stand_in_closes',
  {
    id: serial(),
    symbolId: integer('symbol_id')
      .notNull()
      .references(() => symbols.id),
    date: text('date').notNull(),
    source: text('source').notNull(),
    close: real('close').notNull(),
    band: real('band').notNull(),
    basis: text('basis').notNull(),
    closedBy: text('closed_by')
      .notNull()
      .references(() => users.id),
    reason: text('reason').notNull(),
    closedAt: text('closed_at').notNull(),
  },
  (t) => [index('stand_in_closes_key_idx').on(t.symbolId, t.date)],
);

/**
 * An admin's resolution of a dividend or split the primary dated on a closed market day
 * (requirements 04 "Closed-day bars", decisions log 2026-11-01, C19; 0013), append-only
 * (triggers). Such an event keeps the fund red from the next session on until the source's stored
 * raw bar on that day no longer carries it, or an admin resolves it here because the event is not
 * real: the row names the source and the event's values as stored then (`div_cash`,
 * `split_factor`, the raw bar's), so a later change of the event is not covered by it. Only the
 * red is lifted: the event stays out of the canonical series (never moved to a session).
 */
export const closedEventResolutions = sqliteTable(
  'closed_event_resolutions',
  {
    id: serial(),
    symbolId: integer('symbol_id')
      .notNull()
      .references(() => symbols.id),
    /** The closed day the event is dated on. */
    date: text('date').notNull(),
    /** The primary source whose raw bar carries it. */
    source: text('source').notNull(),
    divCash: real('div_cash').notNull(),
    splitFactor: real('split_factor').notNull(),
    resolvedBy: text('resolved_by')
      .notNull()
      .references(() => users.id),
    reason: text('reason').notNull(),
    resolvedAt: text('resolved_at').notNull(),
  },
  (t) => [index('closed_event_resolutions_key_idx').on(t.symbolId, t.date)],
);

export const dataHealth = sqliteTable(
  'data_health',
  {
    id: serial(),
    runId: text('run_id')
      .notNull()
      .references(() => jobRuns.id),
    date: text('date').notNull(),
    symbolId: integer('symbol_id').references(() => symbols.id),
    status: text('status', { enum: HEALTH_STATUSES }).notNull(),
    reasons: text('reasons', { mode: 'json' }).$type<string[]>().notNull(),
  },
  (t) => [
    index('data_health_date_idx').on(t.date, t.symbolId),
    index('data_health_run_idx').on(t.runId),
    check('data_health_status_check', oneOf(t.status, HEALTH_STATUSES)),
  ],
);

/**
 * The dates a full-history pass graded for each symbol (both inclusive). Such a pass stores only
 * non-green symbol rows, so a missing row is green only inside this range; outside it the symbol
 * was not graded by that run.
 */
export const healthCoverage = sqliteTable(
  'health_coverage',
  {
    runId: text('run_id')
      .notNull()
      .references(() => jobRuns.id),
    symbolId: integer('symbol_id')
      .notNull()
      .references(() => symbols.id),
    fromDate: text('from_date').notNull(),
    toDate: text('to_date').notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.symbolId] })],
);

// ---------------------------------------------------------------------------------------------
// Jobs and operations

export const jobRuns = sqliteTable(
  'job_runs',
  {
    id: id(),
    jobType: text('job_type', { enum: JOB_TYPES }).notNull(),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
    status: text('status', { enum: JOB_STATUSES }).notNull(),
    datesProcessed: text('dates_processed', { mode: 'json' }).$type<string[]>(),
    error: text('error'),
    heartbeatSent: integer('heartbeat_sent', { mode: 'boolean' }).notNull().default(false),
    /**
     * A red re-check run (requirements 04 "Red re-check before execution"; 0014): a daily run for
     * a day already processed, run again by the hourly check while a re-check is open. The A1
     * gate counting leaves it out (the day's own run stays the day's run).
     */
    recheck: integer('recheck', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    index('job_runs_started_idx').on(t.jobType, t.startedAt),
    check('job_runs_type_check', oneOf(t.jobType, JOB_TYPES)),
    check('job_runs_status_check', oneOf(t.status, JOB_STATUSES)),
  ],
);

/** Requests per provider and window, for the quota guard (never above 80% of a limit). */
export const providerUsage = sqliteTable(
  'provider_usage',
  {
    provider: text('provider').notNull(),
    windowType: text('window_type', { enum: QUOTA_WINDOWS }).notNull(),
    windowStart: text('window_start').notNull(),
    requestCount: integer('request_count').notNull().default(0),
    /** Distinct symbols requested in the window (for per-month symbol limits). */
    symbols: text('symbols', { mode: 'json' }).$type<string[]>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.windowType, t.windowStart] }),
    check('provider_usage_window_check', oneOf(t.windowType, QUOTA_WINDOWS)),
  ],
);

/** Admin tasks, updates, resets. `actor` is a user id, or 'cli' / 'system'. */
export const activityLog = sqliteTable(
  'activity_log',
  {
    id: serial(),
    at: text('at').notNull().$defaultFn(nowIso),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    detail: text('detail', { mode: 'json' }),
  },
  (t) => [index('activity_log_at_idx').on(t.at)],
);

// ---------------------------------------------------------------------------------------------
// Strategies and the forward record (A2). Registered versions, forward entries and annotations are
// append-only: database triggers refuse updates and deletes (migration 0002).

export const strategies = sqliteTable(
  'strategies',
  {
    id: id(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    /** The draft definition (requirements 05); drafts create no forward record. */
    definition: text('definition', { mode: 'json' }).notNull(),
    createdAt: createdAt(),
    updatedAt: text('updated_at').notNull().$defaultFn(nowIso),
  },
  (t) => [index('strategies_owner_idx').on(t.ownerId)],
);

export const strategyVersions = sqliteTable(
  'strategy_versions',
  {
    id: id(),
    /** Null for a library strategy (shared, read-only). */
    ownerId: text('owner_id').references(() => users.id),
    strategyId: text('strategy_id').references(() => strategies.id),
    name: text('name').notNull(),
    /** The registration as hashed: RFC 8785 canonical JSON text. */
    canonicalJson: text('canonical_json').notNull(),
    registeredAt: text('registered_at').notNull(),
    hash: text('hash').notNull(),
    /**
     * True when registration froze the effective costs into the strategy (C2 onward): an omitted
     * cost is then a fault, never 0. False for versions registered before (the default for the
     * rows already stored), whose omitted costs were charged as 0 when recorded (docs/indicators.md
     * "Costs"). Not part of the hashed registration text.
     */
    costsResolved: integer('costs_resolved', { mode: 'boolean' }).notNull().default(false),
    /**
     * The key-set number of the engine model the version was registered under (docs/indicators.md
     * "Version freeze", *Storage*): 0 for versions stored before the freeze (the default for the
     * rows already stored; no `model` then reads as the legacy model), CURRENT's number for a new
     * registration (1 from the freeze build, 2 from the totalreturn-default build). Read with the
     * stored `model` by core `parseStoredStrategy`. Not part of the hashed registration text.
     */
    modelKeys: integer('model_keys').notNull().default(0),
  },
  (t) => [index('strategy_versions_owner_idx').on(t.ownerId)],
);

export const forwardEntries = sqliteTable(
  'forward_entries',
  {
    versionId: text('version_id')
      .notNull()
      .references(() => strategyVersions.id),
    date: text('date').notNull(),
    /** The entry as hashed: RFC 8785 canonical JSON text (includes the previous hash). */
    payload: text('payload').notNull(),
    allocation: text('allocation').notNull(),
    holdings: text('holdings', { mode: 'json' }).notNull(),
    safeStateApplied: integer('safe_state_applied', { mode: 'boolean' }).notNull(),
    dataStatus: text('data_status', { enum: HEALTH_STATUSES }).notNull(),
    equity: real('equity'),
    prevHash: text('prev_hash').notNull(),
    hash: text('hash').notNull(),
    runId: text('run_id').references(() => jobRuns.id),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.versionId, t.date] }),
    check('forward_entries_status_check', oneOf(t.dataStatus, HEALTH_STATUSES)),
  ],
);

/** Later findings about a recorded day (a corrected stand-in, a recomputation); never edits. */
export const forwardAnnotations = sqliteTable(
  'forward_annotations',
  {
    id: serial(),
    versionId: text('version_id')
      .notNull()
      .references(() => strategyVersions.id),
    date: text('date').notNull(),
    kind: text('kind').notNull(),
    detail: text('detail', { mode: 'json' }).notNull(),
    runId: text('run_id').references(() => jobRuns.id),
    createdAt: createdAt(),
  },
  (t) => [index('forward_annotations_version_idx').on(t.versionId, t.date)],
);

/**
 * A day red at its first grading (requirements 04 "Red re-check before execution", decisions log
 * 2026-11-01, C16; 0014), one row per version and date. Opened by the forward step with the first
 * red grading (its time, reasons and decision, the provisional instruction's fallback) and the
 * deadline; closed once with the final time and outcome, when the forward step appends the day's
 * entry. A column once set is never changed and no row is deleted (triggers): the provisional and
 * final sending times are filled once. `not_rechecked`: red at its first grading when no hourly
 * check was left before the deadline (a late run), so the safe state was appended at once.
 */
export const RECHECK_OUTCOMES = ['cleared', 'safe_state', 'late', 'not_rechecked'] as const;
export type RecheckOutcome = (typeof RECHECK_OUTCOMES)[number];

export const redRechecks = sqliteTable(
  'red_rechecks',
  {
    id: serial(),
    versionId: text('version_id')
      .notNull()
      .references(() => strategyVersions.id),
    date: text('date').notNull(),
    /** The run's clock at the first red grading (ISO 8601 instant). */
    firstRedAt: text('first_red_at').notNull(),
    firstRunId: text('first_run_id').references(() => jobRuns.id),
    /** The first red grading's reason codes. */
    reasons: text('reasons', { mode: 'json' }).$type<string[]>().notNull(),
    /** The re-check deadline (ISO 8601 instant): the next regular open less the setting. */
    deadline: text('deadline').notNull(),
    /**
     * The first red grading's decision (allocation, holdings, data status, reasons, signals, ties):
     * the safe-state instruction the provisional message gives as the fallback.
     */
    provisional: text('provisional', { mode: 'json' }).notNull(),
    /**
     * When the provisional message had reached every channel it was sent to: the last channel's
     * delivery time (null: not yet, or told to no channel, `provisionalChannels` 0).
     */
    provisionalSentAt: text('provisional_sent_at'),
    /**
     * How many channels the provisional reached when the re-check was marked as told (migration
     * 0015; null: not marked yet). 0: no channel (a library version, an owner with none): nothing
     * was sent and no sending time is recorded, but it is not looked at again.
     */
    provisionalChannels: integer('provisional_channels'),
    /** The run's clock when the final instruction was decided and the entry appended. */
    finalAt: text('final_at'),
    finalRunId: text('final_run_id').references(() => jobRuns.id),
    outcome: text('outcome', { enum: RECHECK_OUTCOMES }),
    /**
     * When the final message had reached every channel it was sent to: the last channel's delivery
     * time (null: not yet, or told to no channel, `finalChannels` 0).
     */
    finalSentAt: text('final_sent_at'),
    /** As `provisionalChannels`, for the final message (0: no `red_recheck_sent` annotation). */
    finalChannels: integer('final_channels'),
  },
  (t) => [
    uniqueIndex('red_rechecks_key_idx').on(t.versionId, t.date),
    check(
      'red_rechecks_outcome_check',
      sql`${t.outcome} IS NULL OR ${oneOf(t.outcome, RECHECK_OUTCOMES)}`,
    ),
    // Closed with both its time and its outcome, or open with neither.
    check('red_rechecks_final_check', sql`(${t.outcome} IS NULL) = (${t.finalAt} IS NULL)`),
  ],
);

export const chainAnchors = sqliteTable('chain_anchors', {
  id: serial(),
  /** Hash over every version's chain head that day (RFC 8785 text of {date, heads}). */
  chainHeadHash: text('chain_head_hash').notNull(),
  heads: text('heads').notNull(),
  anchoredAt: text('anchored_at').notNull(),
  method: text('method').notNull(),
  authority: text('authority'),
  proof: blob('proof'),
});

export const journalEntries = sqliteTable(
  'journal_entries',
  {
    id: serial(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id),
    versionId: text('version_id')
      .notNull()
      .references(() => strategyVersions.id),
    signalDate: text('signal_date').notNull(),
    action: text('action', { enum: ['done', 'skipped', 'delayed'] }).notNull(),
    actionDate: text('action_date'),
    note: text('note'),
    createdAt: createdAt(),
  },
  (t) => [
    index('journal_entries_owner_idx').on(t.ownerId, t.versionId),
    check('journal_entries_action_check', oneOf(t.action, ['done', 'skipped', 'delayed'])),
  ],
);

// ---------------------------------------------------------------------------------------------
// Alerts (requirements 11)

export const notificationChannels = sqliteTable(
  'notification_channels',
  {
    id: id(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id),
    /** The notifier plug-in's key (e.g. discord, telegram). */
    type: text('type').notNull(),
    /** Webhook address or chat id, encrypted with AUTH_SECRET. */
    targetEnc: text('target_enc').notNull(),
    /** Also receives the install's operational alerts (admins only). */
    admin: integer('admin', { mode: 'boolean' }).notNull().default(false),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index('notification_channels_owner_idx').on(t.ownerId)],
);

/** One row per alert delivered to a channel; the key makes sending idempotent. */
export const alertsSent = sqliteTable(
  'alerts_sent',
  {
    id: serial(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id),
    channelId: text('channel_id')
      .notNull()
      .references(() => notificationChannels.id),
    /** The strategy version id, or the job type for operational alerts. */
    subject: text('subject').notNull(),
    date: text('date').notNull(),
    type: text('type').notNull(),
    /** What the alert said the allocation is (the last state a user was told). */
    allocation: text('allocation'),
    sentAt: text('sent_at').notNull().$defaultFn(nowIso),
  },
  (t) => [uniqueIndex('alerts_sent_key_idx').on(t.channelId, t.subject, t.date, t.type)],
);

// ---------------------------------------------------------------------------------------------
// Tax (requirements 07 "Model": accounts are per person; the install's regime defines the
// account types). Listed in `USER_TAX_TABLES` (settings.ts): while a row exists, `tax_regime`
// cannot change.

/**
 * A user's tax-advantaged accounts under the install's regime (e.g. a savings account opened by
 * choice). The regime's `taxable` type is never stored: every user holds it implicitly. A row is
 * never deleted and only its `closed_on` is ever set, once (triggers in migration 0017); a
 * reopened account is a new row. At most one open row per user and type.
 */
export const userTaxAccounts = sqliteTable(
  'user_tax_accounts',
  {
    id: id(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id),
    /** A key of the install regime's account types, never `taxable`. */
    accountType: text('account_type').notNull(),
    /** The date the account opened (`YYYY-MM-DD`), when the user gave one. */
    openedOn: text('opened_on'),
    createdAt: createdAt(),
    /** The date the account closed (`YYYY-MM-DD`); null while open. */
    closedOn: text('closed_on'),
  },
  (t) => [
    uniqueIndex('user_tax_accounts_open_uq')
      .on(t.ownerId, t.accountType)
      .where(sql`${t.closedOn} IS NULL`),
    index('user_tax_accounts_owner_idx').on(t.ownerId),
    check('user_tax_accounts_type_check', sql`${t.accountType} <> 'taxable'`),
    check(
      'user_tax_accounts_dates_check',
      sql`${t.openedOn} IS NULL OR ${t.closedOn} IS NULL OR ${t.closedOn} >= ${t.openedOn}`,
    ),
  ],
);
