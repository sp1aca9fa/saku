// Storing what sources deliver. Nothing stored is silently overwritten: changed raw bar fields go
// to `bar_revisions`, a provider's rewrite of its adjusted values becomes `readjustments` events,
// and series, FX and issuer values keep every vintage.
import {
  type FxKind,
  type FxRate,
  type IssuerRecord,
  PointInTime,
  type RawBar,
  type RawBarField,
  type SeriesPoint,
  type TradingDate,
  tradingDateOf,
  type Vintage,
  zonedInstant,
} from '@saku/core';
import { and, asc, between, desc, eq, isNotNull, lt, lte, sql } from 'drizzle-orm';
import type { Db } from './client';
import { strictJson } from './settings';
import { unsettledStandIns } from './stand-ins';
import {
  barRevisions,
  bars,
  barsRaw,
  dataHealth,
  fxRates,
  fxWithdrawals,
  issuerRecords,
  readjustments,
  series,
  seriesSpans,
  seriesWithdrawals,
  standIns,
  type SymbolRevisionField,
  symbolRevisions,
  symbols,
} from './schema';

/** Rows per insert statement (SQLite caps bound variables per statement). */
const CHUNK = 500;

/**
 * Re-adjustment detection (requirements 04: provider adjusted values keep the latest snapshot
 * plus one re-adjustment event per factor; they are for verification only, and raw fields are
 * compared exactly in the revision log, never with this tolerance).
 *
 * Rule: a change of a provider's adjusted close whose relative size is within the source's
 * declared rounding (`PluginInfo.adjCloseRounding`, relative) is rounding, not a re-adjustment:
 * the new value is stored (latest snapshot), no event is recorded. The same tolerance decides
 * whether changed dates share one factor. A source that declares none gets the default, 1e-9
 * (double-precision recomputation; one dividend is orders of magnitude larger).
 */
export const DEFAULT_ADJ_CLOSE_ROUNDING = 1e-9;

/**
 * The largest rounding a source may declare: it must stay below the smallest real
 * re-adjustment, a dividend relative to the price (a 0.01 distribution on a 500 share is 2e-5).
 */
export const MAX_ADJ_CLOSE_ROUNDING = 1e-5;

/** Refuses a rounding that is not a number in (0, MAX_ADJ_CLOSE_ROUNDING]. */
export function checkAdjCloseRounding(rounding: number, owner: string): void {
  if (!Number.isFinite(rounding) || rounding <= 0 || rounding > MAX_ADJ_CLOSE_ROUNDING) {
    throw new Error(
      `${owner}: adjCloseRounding ${rounding} is not above 0 and at most ${MAX_ADJ_CLOSE_ROUNDING}.`,
    );
  }
}

const sameFactor = (a: number, b: number, rounding: number) =>
  Math.abs(a - b) <= rounding * Math.abs(b);

/**
 * A symbol as an admin declares it (a universe file, `pnpm symbols import`). The optional
 * descriptive fields: left out, a re-import keeps the stored value; `null` clears it.
 */
export interface SymbolInput {
  ticker: string;
  tier: number;
  assetClass: string;
  currency: string;
  /**
   * Daily leverage against the underlying: 1 for an unleveraged fund, 2 for 2x, -1 for inverse.
   * Always stated: a default of 1 would let a leveraged fund pass a tax regime's "no leveraged
   * products" rule.
   */
  leverageFactor: number;
  /** Ticker of the underlying: a symbol in the same file (anywhere in it) or already stored. */
  underlying?: string | null;
  issuer?: string | null;
  indexSeries?: string | null;
  /** ISO 3166-1 alpha-2 country the fund is domiciled in (withholding at source). */
  domicile?: string | null;
}

/**
 * The asset classes a symbol may carry (requirements 03-assets: a closed list, written exactly,
 * lowercase). Tax eligibility reads them (`docs/plugins.md` "eligibility"), so a typo such as
 * `Equity` or `bonds` is refused at import rather than stored. A new class is a requirements
 * change, with what eligibility makes of it. A listed class is never renamed or removed (a new class
 * is added instead).
 */
export const ASSET_CLASSES = ['equity', 'bond', 'commodity', 'real_estate'] as const;

const SYMBOL_FIELDS: readonly string[] = [
  'ticker',
  'tier',
  'assetClass',
  'currency',
  'leverageFactor',
  'underlying',
  'issuer',
  'indexSeries',
  'domicile',
];

/**
 * Symbols checked whole (`upsertSymbols` and `pnpm symbols import`): a ticker, a tier (a whole
 * number from 0), an asset class from `ASSET_CLASSES`, an ISO 4217 currency, a stated leverage factor (a finite
 * number other than 0); optional fields text or `null`, a domicile an ISO 3166-1 alpha-2 code;
 * no unknown fields; each ticker listed once. Throws naming every problem.
 */
export function parseSymbolList(value: unknown): SymbolInput[] {
  if (!Array.isArray(value)) throw new Error('A universe file is a JSON list of symbols.');
  const problems: string[] = [];
  const listed = new Set<string>();
  value.forEach((s: unknown, n) => {
    const at = `symbol ${n + 1}`;
    if (s === null || typeof s !== 'object' || Array.isArray(s)) {
      problems.push(`${at}: not an object`);
      return;
    }
    const o = s as Record<string, unknown>;
    const name = typeof o.ticker === 'string' && o.ticker !== '' ? o.ticker : at;
    for (const k of Object.keys(o)) {
      if (!SYMBOL_FIELDS.includes(k)) problems.push(`${name}: unknown field "${k}"`);
    }
    if (typeof o.ticker !== 'string' || o.ticker === '') problems.push(`${at}: ticker missing`);
    else if (listed.has(o.ticker)) problems.push(`${o.ticker}: listed twice`);
    else listed.add(o.ticker);
    if (typeof o.tier !== 'number' || !Number.isInteger(o.tier) || o.tier < 0) {
      problems.push(`${name}: tier must be a whole number from 0`);
    }
    if (typeof o.assetClass !== 'string') {
      problems.push(`${name}: assetClass missing (one of ${ASSET_CLASSES.join(', ')})`);
    } else if (!(ASSET_CLASSES as readonly string[]).includes(o.assetClass)) {
      problems.push(
        `${name}: assetClass "${o.assetClass}" is not one of ${ASSET_CLASSES.join(', ')} (an asset none of them fits is not imported, never under the nearest one; requirements 03)`,
      );
    }
    if (typeof o.currency !== 'string' || !/^[A-Z]{3}$/.test(o.currency)) {
      problems.push(`${name}: currency must be an ISO 4217 code`);
    }
    if (
      typeof o.leverageFactor !== 'number' ||
      !Number.isFinite(o.leverageFactor) ||
      o.leverageFactor === 0
    ) {
      problems.push(
        `${name}: leverageFactor must be stated (1 for an unleveraged fund, 2 for 2x, -1 for inverse)`,
      );
    }
    for (const k of ['underlying', 'issuer', 'indexSeries'] as const) {
      if (o[k] !== undefined && o[k] !== null && (typeof o[k] !== 'string' || o[k] === '')) {
        problems.push(`${name}: ${k} must be text (or null to clear it)`);
      }
    }
    if (
      o.domicile !== undefined &&
      o.domicile !== null &&
      (typeof o.domicile !== 'string' || !/^[A-Z]{2}$/.test(o.domicile))
    ) {
      problems.push(`${name}: domicile must be an ISO 3166-1 alpha-2 code (or null to clear it)`);
    }
  });
  if (problems.length > 0) throw new Error(`Symbols refused: ${problems.join('; ')}.`);
  return value as SymbolInput[];
}

/**
 * A universe file's text read strictly (`pnpm symbols import`), then checked whole
 * (`parseSymbolList`): a key given twice in one object, which `JSON.parse` would silently read as
 * the last (`"leverageFactor":2,"leverageFactor":1` would import 1x), is refused, naming the key.
 */
export function parseSymbolFile(text: string): SymbolInput[] {
  const read = strictJson(text);
  if ('problems' in read) {
    throw new Error(`Universe file refused: ${read.problems.join('; ')}.`);
  }
  return parseSymbolList(read.value);
}

/** A stored symbol field a re-import changes: one `symbol_revisions` row (C38). */
export interface SymbolChange {
  ticker: string;
  field: SymbolRevisionField;
  /** As stored in the revision log: text, numbers as `String(n)`, null when unset. */
  oldValue: string | null;
  newValue: string | null;
}

/** A revision log value: numbers in their shortest round-trip form; null stays null. */
const revisionText = (v: string | number | null | undefined): string | null =>
  v === null || v === undefined ? null : String(v);

/**
 * Adds symbols that are missing and updates the declared fields of those that exist, in one
 * transaction: any refusal leaves the universe as it was. The list is checked whole first
 * (`parseSymbolList`). An optional field left out keeps the stored value (a new symbol: none);
 * `null` clears it.
 *
 * Underlyings are resolved from the file and the stored symbols together: a symbol whose
 * underlying is listed later in the same file is accepted. An underlying neither listed nor
 * stored, a symbol its own underlying, or a loop of underlyings is refused.
 *
 * A re-import that changes, fills or clears a stored field (requirements 03, 04; decisions log C38)
 * writes one `symbol_revisions` row per field with `reason`, never a silent overwrite; without a
 * reason (missing or blank) such an import is refused whole, naming every change. A new symbol
 * writes no revision (nothing stored is replaced). Returns the tickers added and the changes
 * recorded.
 */
export async function upsertSymbols(
  db: Db,
  list: SymbolInput[],
  options: { reason?: string; actor?: string } = {},
): Promise<{ added: string[]; changes: SymbolChange[] }> {
  parseSymbolList(list);
  const reason = options.reason?.trim() ?? '';
  const actor = options.actor ?? 'cli';
  return db.transaction(async (tx) => {
    const stored = await tx.select().from(symbols);
    const byTicker = new Map(stored.map((r) => [r.ticker, r]));
    const tickerOfId = new Map(stored.map((r) => [r.id, r.ticker]));
    const inFile = new Map(list.map((s) => [s.ticker, s]));

    // Each symbol's underlying once the import is done: the file's when it states one (null
    // clears it), else the stored one.
    const underlyingAfter = (ticker: string): string | null => {
      const s = inFile.get(ticker);
      if (s !== undefined && s.underlying !== undefined) return s.underlying;
      const id = byTicker.get(ticker)?.underlyingSymbolId;
      return id === null || id === undefined ? null : (tickerOfId.get(id) ?? null);
    };
    const problems: string[] = [];
    for (const s of list) {
      if (s.underlying === undefined || s.underlying === null) continue;
      if (s.underlying === s.ticker) problems.push(`${s.ticker}: its own underlying`);
      else if (!inFile.has(s.underlying) && !byTicker.has(s.underlying)) {
        problems.push(`${s.ticker}: underlying ${s.underlying} is neither in the file nor stored`);
      }
    }
    if (problems.length === 0) {
      for (const s of list) {
        const seen = new Set([s.ticker]);
        for (let u = underlyingAfter(s.ticker); u !== null; u = underlyingAfter(u)) {
          if (seen.has(u)) {
            problems.push(`${s.ticker}: its underlyings loop back to ${u}`);
            break;
          }
          seen.add(u);
        }
      }
    }
    if (problems.length > 0) throw new Error(`Symbols refused: ${problems.join('; ')}.`);

    // What the import changes in stored symbols, field by field (`value`: the new column value,
    // the underlying as its ticker until ids are known).
    const pending: { change: SymbolChange; value: string | number | null }[] = [];
    for (const s of list) {
      const row = byTicker.get(s.ticker);
      if (!row) continue;
      const declared: [SymbolRevisionField, string | number | null | undefined, unknown][] = [
        ['tier', s.tier, row.tier],
        ['assetClass', s.assetClass, row.assetClass],
        ['currency', s.currency, row.currency],
        ['leverageFactor', s.leverageFactor, row.leverageFactor],
        [
          'underlying',
          s.underlying,
          row.underlyingSymbolId === null ? null : (tickerOfId.get(row.underlyingSymbolId) ?? null),
        ],
        ['issuer', s.issuer, row.issuer],
        ['indexSeries', s.indexSeries, row.indexSeries],
        ['domicile', s.domicile, row.domicile],
      ];
      for (const [field, next, current] of declared) {
        // Left out: the stored value is kept.
        if (next === undefined) continue;
        const oldValue = revisionText(current as string | number | null);
        const newValue = revisionText(next);
        if (oldValue !== newValue) {
          pending.push({ change: { ticker: s.ticker, field, oldValue, newValue }, value: next });
        }
      }
    }
    const changes = pending.map((p) => p.change);
    if (changes.length > 0 && reason === '') {
      throw new Error(
        `The import changes stored symbol fields; give the reason with --reason "..." (C38): ${changes
          .map(
            (c) => `${c.ticker} ${c.field} ${c.oldValue ?? '(none)'} -> ${c.newValue ?? '(none)'}`,
          )
          .join('; ')}. Nothing was imported.`,
      );
    }

    // New symbols first, without underlyings, so an underlying listed later has its id.
    const added = list.filter((s) => !byTicker.has(s.ticker));
    for (const s of added) {
      const [row] = await tx
        .insert(symbols)
        .values({
          ticker: s.ticker,
          tier: s.tier,
          assetClass: s.assetClass,
          currency: s.currency,
          leverageFactor: s.leverageFactor,
          issuer: s.issuer ?? null,
          indexSeries: s.indexSeries ?? null,
          domicile: s.domicile ?? null,
        })
        .returning();
      byTicker.set(row!.ticker, row!);
    }
    const idOf = (ticker: string) => byTicker.get(ticker)!.id;
    for (const s of added) {
      if (typeof s.underlying === 'string') {
        await tx
          .update(symbols)
          .set({ underlyingSymbolId: idOf(s.underlying) })
          .where(eq(symbols.id, idOf(s.ticker)));
      }
    }
    // Changed fields of stored symbols, each with its revision row.
    const columnOf = (field: SymbolRevisionField, v: string | number | null) =>
      field === 'underlying'
        ? { underlyingSymbolId: v === null ? null : idOf(v as string) }
        : { [field]: v };
    for (const { change: c, value } of pending) {
      const id = idOf(c.ticker);
      await tx.insert(symbolRevisions).values({
        symbolId: id,
        field: c.field,
        oldValue: c.oldValue,
        newValue: c.newValue,
        reason,
        actor,
      });
      await tx.update(symbols).set(columnOf(c.field, value)).where(eq(symbols.id, id));
    }
    return { added: added.map((s) => s.ticker), changes };
  });
}

/** The revision log of symbol fields (C38), oldest first, with each symbol's ticker. */
export async function symbolRevisionsOf(db: Db) {
  return db
    .select({
      ticker: symbols.ticker,
      field: symbolRevisions.field,
      oldValue: symbolRevisions.oldValue,
      newValue: symbolRevisions.newValue,
      reason: symbolRevisions.reason,
      actor: symbolRevisions.actor,
      createdAt: symbolRevisions.createdAt,
    })
    .from(symbolRevisions)
    .innerJoin(symbols, eq(symbols.id, symbolRevisions.symbolId))
    .orderBy(asc(symbolRevisions.id));
}

export async function symbolId(db: Db, ticker: string): Promise<number | undefined> {
  const [row] = await db.select({ id: symbols.id }).from(symbols).where(eq(symbols.ticker, ticker));
  return row?.id;
}

export async function activeSymbols(db: Db) {
  return db.select().from(symbols).where(eq(symbols.active, true)).orderBy(asc(symbols.id));
}

/** Records metadata a source reported (inception date, exchange) where none is stored yet. */
export async function fillSymbolMeta(
  db: Db,
  id: number,
  meta: { inceptionDate?: string; exchange?: string },
): Promise<void> {
  const [row] = await db.select().from(symbols).where(eq(symbols.id, id));
  if (!row) return;
  const set = {
    ...(!row.inceptionDate && meta.inceptionDate && { inceptionDate: meta.inceptionDate }),
    ...(!row.exchange && meta.exchange && { exchange: meta.exchange }),
  };
  if (Object.keys(set).length > 0) await db.update(symbols).set(set).where(eq(symbols.id, id));
}

export interface RawBarsResult {
  inserted: number;
  revised: number;
  readjustments: number;
  /** Stored dates the source no longer returned in this window (kept, reported). */
  missing: TradingDate[];
}

const FIELDS: { field: RawBarField; get: (b: RawBar) => number | null }[] = [
  { field: 'open', get: (b) => b.open ?? null },
  { field: 'high', get: (b) => b.high ?? null },
  { field: 'low', get: (b) => b.low ?? null },
  { field: 'close', get: (b) => b.close },
  { field: 'close_is_split_adjusted', get: (b) => (b.closeIsSplitAdjusted ? 1 : 0) },
  { field: 'volume', get: (b) => b.volume ?? null },
  { field: 'div_cash', get: (b) => b.divCash },
  { field: 'split_factor', get: (b) => b.splitFactor },
];

type StoredBar = typeof barsRaw.$inferSelect;

function asRawBar(row: StoredBar): RawBar {
  return {
    date: row.date,
    ...(row.open !== null && { open: row.open }),
    ...(row.high !== null && { high: row.high }),
    ...(row.low !== null && { low: row.low }),
    close: row.close,
    closeIsSplitAdjusted: row.closeIsSplitAdjusted,
    ...(row.volume !== null && { volume: row.volume }),
    divCash: row.divCash,
    splitFactor: row.splitFactor,
    ...(row.providerAdjClose !== null && { providerAdjClose: row.providerAdjClose }),
  };
}

/**
 * Stores one source's bars for one symbol: new dates are inserted; for stored dates, every
 * changed raw field is logged in `bar_revisions` before the row is updated. Changed provider
 * adjusted closes are stored (latest snapshot) and grouped into one `readjustments` event per
 * factor; a change within the source's rounding (`adjCloseRounding`, default
 * DEFAULT_ADJ_CLOSE_ROUNDING) of the stored value is rounding and makes no event.
 */
export async function storeRawBars(
  db: Db,
  input: {
    symbolId: number;
    source: string;
    bars: RawBar[];
    runId: string | null;
    fetchedAt: string;
    /** The source's declared relative rounding of its adjusted closes. */
    adjCloseRounding?: number;
  },
): Promise<RawBarsResult> {
  const rounding = input.adjCloseRounding ?? DEFAULT_ADJ_CLOSE_ROUNDING;
  checkAdjCloseRounding(rounding, input.source);
  const result: RawBarsResult = { inserted: 0, revised: 0, readjustments: 0, missing: [] };
  if (input.bars.length === 0) return result;
  const sorted = [...input.bars].sort((a, b) => a.date.localeCompare(b.date));
  if (new Set(sorted.map((b) => b.date)).size !== sorted.length) {
    throw new Error(`${input.source} sent the same date twice for symbol ${input.symbolId}`);
  }
  const from = sorted[0]!.date;
  const to = sorted.at(-1)!.date;
  const key = and(eq(barsRaw.symbolId, input.symbolId), eq(barsRaw.source, input.source));

  await db.transaction(async (tx) => {
    const stored = new Map(
      (
        await tx
          .select()
          .from(barsRaw)
          .where(and(key, between(barsRaw.date, from, to)))
      ).map((r) => [r.date, r]),
    );
    const sent = new Set(sorted.map((b) => b.date));
    result.missing = [...stored.keys()].filter((d) => !sent.has(d)).sort();

    const inserts: (typeof barsRaw.$inferInsert)[] = [];
    const revisions: (typeof barRevisions.$inferInsert)[] = [];
    const ratios: { date: string; factor: number }[] = [];
    for (const bar of sorted) {
      const row = {
        symbolId: input.symbolId,
        date: bar.date,
        source: input.source,
        open: bar.open ?? null,
        high: bar.high ?? null,
        low: bar.low ?? null,
        close: bar.close,
        closeIsSplitAdjusted: bar.closeIsSplitAdjusted,
        volume: bar.volume ?? null,
        divCash: bar.divCash,
        splitFactor: bar.splitFactor,
        providerAdjClose: bar.providerAdjClose ?? null,
        fetchedAt: input.fetchedAt,
      };
      const old = stored.get(bar.date);
      if (!old) {
        inserts.push(row);
        continue;
      }
      const before = asRawBar(old);
      const changed = FIELDS.filter((f) => f.get(before) !== f.get(bar));
      for (const f of changed) {
        revisions.push({
          symbolId: input.symbolId,
          date: bar.date,
          source: input.source,
          field: f.field,
          oldValue: f.get(before),
          newValue: f.get(bar),
          detectedAt: input.fetchedAt,
          runId: input.runId,
        });
      }
      const oldAdj = old.providerAdjClose;
      const newAdj = row.providerAdjClose;
      const adjChanged = oldAdj !== newAdj;
      if (adjChanged && oldAdj !== null && newAdj !== null && oldAdj !== 0) {
        const factor = newAdj / oldAdj;
        // Rounding noise: the new value is stored below, but it is no re-adjustment.
        if (!sameFactor(factor, 1, rounding)) ratios.push({ date: bar.date, factor });
      }
      if (changed.length > 0 || adjChanged) {
        await tx
          .update(barsRaw)
          .set(row)
          .where(and(key, eq(barsRaw.date, bar.date)));
      }
    }
    for (let i = 0; i < inserts.length; i += CHUNK) {
      await tx.insert(barsRaw).values(inserts.slice(i, i + CHUNK));
    }
    for (let i = 0; i < revisions.length; i += CHUNK) {
      await tx.insert(barRevisions).values(revisions.slice(i, i + CHUNK));
    }
    const groups = groupFactors(ratios, rounding);
    for (const g of groups) {
      await tx.insert(readjustments).values({
        symbolId: input.symbolId,
        source: input.source,
        fromDate: g.from,
        toDate: g.to,
        factor: g.factor,
        detectedAt: input.fetchedAt,
        runId: input.runId,
      });
    }
    result.inserted = inserts.length;
    result.revised = new Set(revisions.map((r) => r.date)).size;
    result.readjustments = groups.length;
  });
  return result;
}

/**
 * Consecutive changed dates sharing one factor form one re-adjustment event: each date is compared
 * with the event's factor (its first date's ratio), within `rounding` relative. No chaining from
 * date to date, so small steps that add up to more than the rounding start a new event.
 */
export function groupFactors(
  ratios: { date: string; factor: number }[],
  rounding = DEFAULT_ADJ_CLOSE_ROUNDING,
): { from: string; to: string; factor: number }[] {
  const groups: { from: string; to: string; factor: number }[] = [];
  for (const r of ratios) {
    const last = groups.at(-1);
    if (last && sameFactor(r.factor, last.factor, rounding)) {
      last.to = r.date;
    } else {
      groups.push({ from: r.date, to: r.date, factor: r.factor });
    }
  }
  return groups;
}

/**
 * What storing series values or FX rates did. Every row is appended; a stored row is never
 * changed (its old value stays readable as known until the new row's `known_at`).
 */
export interface StoredValues {
  /** Rows for a date and publication time (or, with none given, a date) not stored before. */
  inserted: number;
  /**
   * Dates (per series or pair) whose latest stored value for the same publication time (or, with
   * none given, the same date) the source now reports differently: stored as a new row known
   * from its fetch (a restatement could not have been known earlier; spec 2026-10-30
   * restated-vintage), reported like a bar revision. A new publication time is a new vintage,
   * not a revision, known from its publication time.
   *
   * A newly stored withdrawal (the source no longer has a value for the date from its
   * publication time, or with none given, from the fetch) is always listed here too, so it is
   * reported like a revised value and never silent (spec 2026-10-30 withdrawn-values).
   */
  revised: { item: string; date: TradingDate }[];
  /** The newly stored withdrawals (each also in `revised`). */
  withdrawn: { item: string; date: TradingDate }[];
  /**
   * Only when a response complete for its span was compared (`storeSeries`'s `completeSpan`;
   * spec 2026-10-31 vanished-values), stored dates with a value as known at the fetch that lie
   * outside the compared span, ascending. Kept as they are, never inferred withdrawn: the fetch
   * says nothing about their values.
   */
  outside?: {
    /** Before the first point's date (the source's served span moved forward, e.g. a licence window). */
    before: TradingDate[];
    /**
     * Those of `before` that were not before the previous compared span of this series and
     * source (all of them on the first comparison): what to list in the run log, once.
     */
    newlyBefore: TradingDate[];
    /** After the requested end (`completeSpan.to`): not asked for. */
    after: TradingDate[];
  };
}

/** A stored or incoming vintage: a value, or a withdrawal (`value` null). */
interface VintageRow {
  date: string;
  publishedAt: string | null;
  fetchedAt: string;
  knownAt: string;
  value: number | null;
}

/**
 * Keeps a vintage only when it is new: no stored row for that date and publication time (or,
 * with none given, for that date) yet, or the latest stored one (value or withdrawal, by fetch
 * time) says something else (a revision). A withdrawal is the same as a stored withdrawal for
 * the same key, so a refetch stores nothing (idempotent). The same vintage twice in one response
 * is kept once; two different ones for the same date and publication time (two values, or a
 * value and a withdrawal) are refused whole (which one holds would be a guess).
 *
 * `known_at` (spec 2026-10-30 restated-vintage; requirements 04, no look-ahead): a vintage first
 * seen is known from its publication time (the source's history), as given in `incoming`; a
 * restatement of a stored vintage (same key, another value or a withdrawal) only from the later
 * of that time and its fetch, so a read before our fetch keeps the original. A legacy date-only
 * row counts as a stored row of every instant vintage of its New York day (`legacyKey`).
 */
function newVintages<T extends VintageRow>(
  stored: T[],
  incoming: T[],
  item: string,
): { values: T[]; withdrawals: T[]; result: Omit<StoredValues, 'inserted'> & { new: number } } {
  const key = (r: T) => vintageKey(r.date, r.publishedAt);
  const seen = new Map<string, T>();
  const unique: T[] = [];
  for (const row of incoming) {
    const other = seen.get(key(row));
    if (other === undefined) {
      seen.set(key(row), row);
      unique.push(row);
      continue;
    }
    // The same vintage twice is kept once; two different ones (two values, or a value and a
    // withdrawal) are refused whole: which one holds would be a guess (the DB's row order).
    if (other.value !== row.value) {
      throw new Error(
        other.value === null || row.value === null
          ? `${item}: a value and a withdrawal for ${row.date} with the same publication time`
          : `${item}: two different values for ${row.date} with the same publication time`,
      );
    }
  }
  const latest = new Map<string, T>();
  for (const row of [...stored].sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt))) {
    latest.set(key(row), row);
  }
  // The stored row an incoming one is compared with: the latest of its own vintage, or of the
  // legacy date-only vintage of the same New York day (`legacyKey`), whichever was fetched later.
  const prevOf = (row: T): T | undefined => {
    const own = latest.get(key(row));
    const day = legacyKey(row.date, row.publishedAt);
    const old = day === null ? undefined : latest.get(day);
    if (own === undefined || old === undefined) return own ?? old;
    return old.fetchedAt > own.fetchedAt ? old : own;
  };
  const values: T[] = [];
  const withdrawals: T[] = [];
  const revised = new Set<TradingDate>();
  const withdrawn = new Set<TradingDate>();
  let fresh = 0;
  for (let row of unique) {
    const prev = prevOf(row);
    if (prev && prev.value === row.value) continue;
    // Both UTC ISO text (`instant`, and the jobs' fetch time), so string order is time order.
    if (prev && row.fetchedAt > row.knownAt) row = { ...row, knownAt: row.fetchedAt };
    if (row.value === null) {
      withdrawals.push(row);
      withdrawn.add(row.date);
      revised.add(row.date);
      continue;
    }
    values.push(row);
    if (prev) revised.add(row.date);
    else fresh++;
  }
  const list = (dates: Set<TradingDate>) => [...dates].sort().map((date) => ({ item, date }));
  return {
    values,
    withdrawals,
    result: { new: fresh, revised: list(revised), withdrawn: list(withdrawn) },
  };
}

/**
 * A publication time as UTC ISO text, so `known_at` values compare correctly as strings. A date
 * without a time is refused: read as midnight it would make a value known hours early. Shared
 * with the plug-in checks (`taxFxProblems`), so a stamp they pass is one storing accepts.
 */
export function publicationInstant(text: string, what = 'publishedAt'): string {
  const ms = Date.parse(text);
  // A time without Z or an offset would be read in the server's own time zone.
  if (!/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(text) || Number.isNaN(ms)) {
    throw new Error(`${what} must be an instant with a time of day and a zone, not "${text}"`);
  }
  return new Date(ms).toISOString();
}

const instant = publicationInstant;

/**
 * The vintage a row belongs to: its date and publication moment, so the same moment spelled
 * differently (`Z` or `-05:00`) is one vintage (review of 0e9f235). The moment is the normalized
 * instant; a legacy row whose `published_at` is a date only (stored before a time was required,
 * which `instant` refuses) keeps its raw text, and is matched to the instants of its day by
 * `legacyKey`. No publication time: the date alone.
 */
function vintageKey(date: string, publishedAt: string | null): string {
  if (publishedAt === null) return `${date}|`;
  try {
    return `${date}|${instant(publishedAt)}`;
  } catch {
    return `${date}|${publishedAt}`;
  }
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** A legacy row: its `published_at` is a date only (stored before a time was required). */
const isLegacy = (publishedAt: string | null): boolean =>
  publishedAt !== null && DATE_ONLY.test(publishedAt);

/**
 * The key a vintage published at an instant had when it was stored date-only before a time was
 * required: its date and the instant's New York calendar date (legacy rows are read as known at
 * the end of that day, `readKnownAt`). Null without a publication time, or for a legacy row.
 *
 * Why (review of e288a4a; requirements 04, no look-ahead): FRED stored `2026-01-06` before and
 * sends `2026-01-06T18:00` New York now for the same vintage. Keyed apart, a restatement of it
 * would be stored as first seen (known from 18:00, while the legacy row is read as known from
 * 23:59: look-ahead that evening) and the legacy value would outrank it forever. So a legacy row
 * counts as a stored row of every instant vintage of its day: an incoming instant is compared
 * with it (`newVintages`), and on read it is part of their vintage (`vintages`). Two different
 * instants of one day stay two vintages; only the legacy row is shared.
 */
function legacyKey(date: string, publishedAt: string | null): string | null {
  if (publishedAt === null || isLegacy(publishedAt)) return null;
  try {
    return `${date}|${tradingDateOf(Date.parse(instant(publishedAt)))}`;
  } catch {
    return null;
  }
}

/**
 * `known_at` as read: rows stored before publication times needed a time of day carry only a
 * date, known at the end of that day in New York at the earliest (never its midnight).
 */
const readKnownAt = <T extends { knownAt: string }>(rows: T[]): T[] =>
  rows.map((r) =>
    /^\d{4}-\d{2}-\d{2}$/.test(r.knownAt)
      ? { ...r, knownAt: zonedInstant(r.knownAt, '23:59', 'America/New_York') }
      : r,
  );

/**
 * A point's stored value: a finite number, or null for a withdrawal. Anything else (a missing,
 * null or NaN value without `withdrawn: true`, or a withdrawal that also carries a value) is
 * refused, and with it the whole response (nothing stored), like issuer records: read as a
 * withdrawal or stored as NaN it would change what a point-in-time read returns (requirements 04,
 * "Point-in-time series"; spec 2026-10-30 withdrawn-values; plug-in contract in docs/plugins.md).
 */
function vintageValue(
  point: { date: string; withdrawn?: unknown },
  value: unknown,
  what: string,
): number | null {
  if (point.withdrawn === true) {
    if (value === undefined || value === null) return null;
    throw new Error(`${what}: a withdrawal on ${point.date} that also carries a value`);
  }
  if (point.withdrawn !== undefined && point.withdrawn !== false) {
    throw new Error(`${what}: "withdrawn" on ${point.date} is neither true nor absent`);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${what}: a value on ${point.date} that is not a finite number`);
  }
  return value;
}

/**
 * Stores a series' vintages: values in `series`, withdrawals in `series_withdrawals` (both
 * append-only; see `newVintages` for what counts as new). A point that is neither a finite
 * value nor a withdrawal refuses the whole response (`vintageValue`).
 *
 * `completeSpan` (spec 2026-10-31 vanished-values; requirements 04: never silently overwrite,
 * point-in-time reads with no look-ahead): the caller says the points are everything the source
 * still publishes from the first point's date through the requested end `to`, and that this fetch
 * may be compared (a full fetch; the plug-in declared it, core never guesses). The compared span
 * is [first point's date, the later of `to` and the last point's date]: a date after the last
 * point but within the request is as absent as one between points (the source answered for it).
 * A stored date in the span that has a value as read at the fetch (`PointInTime.knownAt`,
 * withdrawals applied) and is absent from the points is stored as a withdrawal known from the
 * fetch (no publication time): reads from the fetch on skip it, reads before keep the old value,
 * nothing stored is changed. A later value for the date is stored as a new value
 * (`newVintages`), the withdrawal kept. Stored dates outside the span are returned in `outside`,
 * never withdrawn; the span is recorded (`series_spans`, append-only) so the next comparison
 * tells which dates are newly before it. No points: nothing is compared (an empty answer has no
 * span; a source with nothing left is left to the checks).
 */
export async function storeSeries(
  db: Db,
  input: {
    series: string;
    source: string;
    points: SeriesPoint[];
    fetchedAt: string;
    completeSpan?: { to: TradingDate };
  },
): Promise<StoredValues> {
  if (input.points.length === 0) return { inserted: 0, revised: [], withdrawn: [] };
  // UTC ISO text, so `newVintages` and reads compare it with `known_at` as strings.
  const fetchedAt = instant(input.fetchedAt, 'fetchedAt');
  const dates = input.points.map((p) => p.date).sort();
  const range = [dates[0]!, dates.at(-1)!] as const;
  const common = { series: input.series, source: input.source };
  // Comparing needs every stored date (those outside the span are listed); otherwise the span.
  const inRange = (col: typeof series.date | typeof seriesWithdrawals.date) =>
    input.completeSpan ? undefined : between(col, ...range);
  const storedValues = await db
    .select()
    .from(series)
    .where(
      and(eq(series.series, input.series), eq(series.source, input.source), inRange(series.date)),
    );
  const storedWithdrawals = await db
    .select()
    .from(seriesWithdrawals)
    .where(
      and(
        eq(seriesWithdrawals.series, input.series),
        eq(seriesWithdrawals.source, input.source),
        inRange(seriesWithdrawals.date),
      ),
    );
  const stored = [...storedValues, ...storedWithdrawals.map((r) => ({ ...r, value: null }))];
  const incoming = input.points.map((p) => ({
    ...common,
    date: p.date,
    value: vintageValue(p, p.value, `${input.source} ${input.series}`),
    publishedAt: p.publishedAt ?? null,
    fetchedAt,
    knownAt: p.publishedAt ? instant(p.publishedAt) : fetchedAt,
  }));
  let outside: StoredValues['outside'];
  let span: typeof seriesSpans.$inferInsert | undefined;
  if (input.completeSpan) {
    const fetched = new Set(dates);
    const end = input.completeSpan.to > range[1] ? input.completeSpan.to : range[1];
    span = { ...common, fetchedAt, firstDate: range[0], lastDate: end };
    // The previous compared span (by fetch time) tells which dates are newly before this one.
    const [previous] = await db
      .select()
      .from(seriesSpans)
      .where(
        and(
          eq(seriesSpans.series, input.series),
          eq(seriesSpans.source, input.source),
          lt(seriesSpans.fetchedAt, fetchedAt),
        ),
      )
      .orderBy(desc(seriesSpans.fetchedAt))
      .limit(1);
    // The dates a read at the fetch sees with a value (the same rule `asOf` uses).
    const current = new PointInTime(vintages(storedValues, storedWithdrawals)).knownAt(fetchedAt);
    outside = { before: [], newlyBefore: [], after: [] };
    for (const { date } of current) {
      if (date < range[0]) {
        outside.before.push(date);
        if (!previous || date >= previous.firstDate) outside.newlyBefore.push(date);
      } else if (date > end) outside.after.push(date);
      else if (!fetched.has(date)) {
        incoming.push({
          ...common,
          date,
          value: null,
          publishedAt: null,
          fetchedAt,
          knownAt: fetchedAt,
        });
      }
    }
  }
  const { values, withdrawals, result } = newVintages(stored, incoming, input.series);
  const rows = values.map((r) => ({ ...r, value: r.value! }));
  const gone = withdrawals.map(({ value: _, ...r }) => r);
  await db.transaction(async (tx) => {
    for (let i = 0; i < rows.length; i += CHUNK) {
      await tx.insert(series).values(rows.slice(i, i + CHUNK));
    }
    for (let i = 0; i < gone.length; i += CHUNK) {
      await tx.insert(seriesWithdrawals).values(gone.slice(i, i + CHUNK));
    }
    // The same fetch stored twice (same fetch time) records its span once.
    if (span) await tx.insert(seriesSpans).values(span).onConflictDoNothing();
  });
  return {
    inserted: result.new,
    revised: result.revised,
    withdrawn: result.withdrawn,
    ...(outside && { outside }),
  };
}

/**
 * Stores FX vintages per pair: rates in `fx_rates`, withdrawals in `fx_withdrawals` (both
 * append-only; see `newVintages`). A rate that is neither a finite number nor a withdrawal, or
 * two different vintages for one pair, date and publication time, refuses the whole response.
 */
export async function storeFx(
  db: Db,
  input: { source: string; kind: FxKind; rates: FxRate[]; fetchedAt: string },
): Promise<StoredValues> {
  const out: StoredValues = { inserted: 0, revised: [], withdrawn: [] };
  if (input.rates.length === 0) return out;
  // UTC ISO text, so `newVintages` and reads compare it with `known_at` as strings.
  const fetchedAt = instant(input.fetchedAt, 'fetchedAt');
  const rows: (typeof fxRates.$inferInsert)[] = [];
  const gone: (typeof fxWithdrawals.$inferInsert)[] = [];
  for (const pair of [...new Set(input.rates.map((r) => r.pair))]) {
    const rates = input.rates.filter((r) => r.pair === pair);
    const stored = await storedFxVintages(db, pair, input.source, input.kind, dateRange(rates));
    const { values, withdrawals, result } = newVintages(
      stored,
      incomingFx(rates, { pair, source: input.source, kind: input.kind }, fetchedAt),
      pair,
    );
    rows.push(...values.map(({ value, ...r }) => ({ ...r, rate: value! })));
    gone.push(...withdrawals.map(({ value: _, ...r }) => r));
    out.inserted += result.new;
    out.revised.push(...result.revised);
    out.withdrawn.push(...result.withdrawn);
  }
  // Written only after every pair passed, in one transaction: a refused pair refuses the whole
  // response (nothing stored).
  await db.transaction(async (tx) => {
    await insertFx(tx, rows, gone);
  });
  return out;
}

/** The first and last date of a list of rates (not empty). */
function dateRange(rates: readonly { date: string }[]): readonly [string, string] {
  const dates = rates.map((r) => r.date).sort();
  return [dates[0]!, dates.at(-1)!];
}

/** A stored or incoming FX vintage row of one pair, source and kind (`value` null: withdrawn). */
type FxVintageRow = VintageRow & { pair: string; source: string; kind: FxKind };

/** The stored vintages (values and withdrawals) of a pair, source and kind within `range`. */
async function storedFxVintages(
  q: Pick<Db, 'select'>,
  pair: string,
  source: string,
  kind: FxKind,
  range: readonly [string, string],
): Promise<FxVintageRow[]> {
  return [
    ...(
      await q
        .select()
        .from(fxRates)
        .where(
          and(
            eq(fxRates.pair, pair),
            eq(fxRates.source, source),
            eq(fxRates.kind, kind),
            between(fxRates.date, ...range),
          ),
        )
    ).map(({ rate, ...r }) => ({ ...r, value: rate as number | null })),
    ...(
      await q
        .select()
        .from(fxWithdrawals)
        .where(
          and(
            eq(fxWithdrawals.pair, pair),
            eq(fxWithdrawals.source, source),
            eq(fxWithdrawals.kind, kind),
            between(fxWithdrawals.date, ...range),
          ),
        )
    ).map((r) => ({ ...r, value: null })),
  ];
}

/** Incoming rates as vintage rows (`vintageValue` refuses a value that is neither). */
function incomingFx(
  rates: readonly FxRate[],
  common: { pair: string; source: string; kind: FxKind },
  fetchedAt: string,
): FxVintageRow[] {
  return rates.map((r) => ({
    ...common,
    date: r.date,
    value: vintageValue(r, r.rate, `${common.source} ${common.pair}`),
    publishedAt: r.publishedAt ?? null,
    fetchedAt,
    knownAt: r.publishedAt ? instant(r.publishedAt) : fetchedAt,
  }));
}

async function insertFx(
  tx: Pick<Db, 'insert'>,
  rows: (typeof fxRates.$inferInsert)[],
  gone: (typeof fxWithdrawals.$inferInsert)[],
): Promise<void> {
  for (let i = 0; i < rows.length; i += CHUNK) {
    await tx.insert(fxRates).values(rows.slice(i, i + CHUNK));
  }
  for (let i = 0; i < gone.length; i += CHUNK) {
    await tx.insert(fxWithdrawals).values(gone.slice(i, i + CHUNK));
  }
}

/**
 * The tax rate kinds from the lowest to the highest rate on one date (requirements 07 "FX for
 * tax"; `TaxFxRate` in the plug-in SDK): the customer sells the pair's base currency at
 * `tax_sell` (the bank's buying rate, e.g. TTB), and buys it at `tax_buy` (the bank's selling
 * rate, e.g. TTS); `tax_mid` (e.g. TTM) lies between. Equal rates are in order.
 */
export const TAX_FX_ORDER = ['tax_sell', 'tax_mid', 'tax_buy'] as const;
export type TaxFxStoredKind = (typeof TAX_FX_ORDER)[number];

/** A vintage of a tax rate as `taxFxOrderProblems` reads it (`value` null: withdrawn). */
export interface TaxFxVintage {
  date: string;
  publishedAt: string | null;
  knownAt: string;
  fetchedAt: string;
  value: number | null;
}

/**
 * The order rule on what a point-in-time read returns at `at` (requirements 04 `asOf`; 07 "FX
 * for tax"): per date in `dates`, the latest vintage of each kind known at `at` (`PointInTime`,
 * the reader the tax engine uses, on exactly that date, never an earlier one), and then
 * `tax_buy >= tax_mid >= tax_sell` among the kinds that have a value. One problem line per pair
 * of kinds out of order. A kind with no value on the date (never published, or withdrawn) is
 * not compared: it stays unknown. Pure: the plug-in checks use it on a response alone,
 * `storeTaxFx` on the response merged with the stored rows.
 */
export function taxFxOrderProblems(
  rows: Partial<Record<TaxFxStoredKind, readonly TaxFxVintage[]>>,
  dates: Iterable<string>,
  at: string,
): string[] {
  const read = new Map<TaxFxStoredKind, PointInTime>();
  for (const kind of TAX_FX_ORDER) {
    const list = rows[kind] ?? [];
    read.set(
      kind,
      new PointInTime(
        vintages(
          list.filter((r): r is TaxFxVintage & { value: number } => r.value !== null),
          list.filter((r) => r.value === null),
        ),
      ),
    );
  }
  const problems: string[] = [];
  for (const date of [...new Set(dates)].sort()) {
    const value = new Map<TaxFxStoredKind, number>();
    for (const kind of TAX_FX_ORDER) {
      const v = read.get(kind)!.asOf(date, at);
      if (v !== undefined && v.date === date) value.set(kind, v.value);
    }
    for (const [i, lower] of TAX_FX_ORDER.entries()) {
      for (const higher of TAX_FX_ORDER.slice(i + 1)) {
        const low = value.get(lower);
        const high = value.get(higher);
        if (low !== undefined && high !== undefined && high < low) {
          problems.push(`${date}: ${higher} ${high} is below ${lower} ${low}`);
        }
      }
    }
  }
  return problems;
}

/**
 * Stores one tax FX response (requirements 07 "FX for tax", 15 `TaxFxSource`): every kind of
 * every pair as FX vintages under its own kind (`newVintages`, as `storeFx`), in one
 * transaction, so a failure in any kind stores nothing. Before writing, the order rule
 * (`taxFxOrderProblems`) runs per pair on the response merged with the stored rows of all three
 * kinds, read at the fetch (the latest of the fetch time and the new rows' known times, so every
 * new row counts) and at each earlier instant a new row becomes known (so a past moment re-read
 * later never shows the kinds out of order): a partial revision (only the TTS republished, now
 * below the stored TTM) is refused like an out-of-order response. Any problem refuses the whole response. Returns what
 * was stored per kind; items are `<pair> <kind>`.
 */
export async function storeTaxFx(
  db: Db,
  input: {
    source: string;
    rates: readonly (FxRate & { kind: TaxFxStoredKind })[];
    fetchedAt: string;
  },
): Promise<Record<TaxFxStoredKind, StoredValues>> {
  const out = Object.fromEntries(
    TAX_FX_ORDER.map((k) => [k, { inserted: 0, revised: [], withdrawn: [] } as StoredValues]),
  ) as Record<TaxFxStoredKind, StoredValues>;
  if (input.rates.length === 0) return out;
  const fetchedAt = instant(input.fetchedAt, 'fetchedAt');
  return db.transaction(async (tx) => {
    const rows: (typeof fxRates.$inferInsert)[] = [];
    const gone: (typeof fxWithdrawals.$inferInsert)[] = [];
    const problems: string[] = [];
    for (const pair of [...new Set(input.rates.map((r) => r.pair))]) {
      const rates = input.rates.filter((r) => r.pair === pair);
      const range = dateRange(rates);
      const merged: Partial<Record<TaxFxStoredKind, FxVintageRow[]>> = {};
      let at = fetchedAt;
      /** Every moment a new row becomes known (each a point-in-time view that changes). */
      const instants = new Set<string>([fetchedAt]);
      for (const kind of TAX_FX_ORDER) {
        const stored = await storedFxVintages(tx, pair, input.source, kind, range);
        const { values, withdrawals, result } = newVintages(
          stored,
          incomingFx(
            rates.filter((r) => r.kind === kind),
            { pair, source: input.source, kind },
            fetchedAt,
          ),
          `${pair} ${kind}`,
        );
        rows.push(...values.map(({ value, ...r }) => ({ ...r, rate: value! })));
        gone.push(...withdrawals.map(({ value: _, ...r }) => r));
        out[kind].inserted += result.new;
        out[kind].revised.push(...result.revised);
        out[kind].withdrawn.push(...result.withdrawn);
        merged[kind] = [...stored, ...values, ...withdrawals];
        for (const r of [...values, ...withdrawals]) {
          instants.add(r.knownAt);
          if (r.knownAt > at) at = r.knownAt;
        }
      }
      // The order must hold in every view a later read can see, not only the latest: at each
      // instant a new row becomes known, the merged rows read as of then (a TTB published before
      // its TTM would otherwise read above the stored TTM until the TTM arrives). The latest
      // view first, unmarked; an earlier one adds only problems the latest does not have.
      const dates = rates.map((r) => r.date);
      const found = new Set<string>();
      for (const t of [at, ...[...instants].filter((x) => x !== at).sort()]) {
        for (const p of taxFxOrderProblems(merged, dates, t)) {
          if (found.has(p)) continue;
          found.add(p);
          problems.push(t === at ? `${pair} ${p}` : `${pair} ${p} (as known at ${t})`);
        }
      }
    }
    if (problems.length > 0) {
      const more = problems.length > 5 ? `; and ${problems.length - 5} more` : '';
      throw new Error(
        `tax rates out of order as they would be read: ${problems.slice(0, 5).join('; ')}${more}`,
      );
    }
    await insertFx(tx, rows, gone);
    return out;
  });
}

const ISSUER_FIELDS = ['nav', 'distribution', 'split'] as const;
/** Every stored issuer value (a change in any one is a new row). */
const ISSUER_VALUES = [...ISSUER_FIELDS, 'currency'] as const;

/**
 * Stores one issuer source's records for one symbol (layer D): a row is added only when the
 * values for (symbol, source, date) differ from the latest stored, so a changed value is a new
 * row and nothing stored is overwritten. A response with the same date twice, a value that is
 * not a finite number, or a NAV or a nonzero distribution without its currency (ISO 4217) is
 * refused whole (nothing stored; the caller reports it).
 */
export async function storeIssuerRecords(
  db: Db,
  input: { symbolId: number; source: string; records: IssuerRecord[]; fetchedAt: string },
): Promise<number> {
  if (input.records.length === 0) return 0;
  const dates = input.records.map((r) => r.date).sort();
  if (new Set(dates).size !== dates.length) {
    throw new Error(`${input.source} sent the same date twice for symbol ${input.symbolId}`);
  }
  for (const r of input.records) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date)) {
      throw new Error(`${input.source} sent a date that is not YYYY-MM-DD: "${r.date}"`);
    }
    for (const f of ISSUER_FIELDS) {
      const v = r[f];
      if (v !== undefined && !(typeof v === 'number' && Number.isFinite(v))) {
        throw new Error(`${input.source} sent a ${f} that is not a number on ${r.date}`);
      }
    }
    // A NAV in an unknown currency could not be compared: refused, never assumed.
    if (r.currency !== undefined && !/^[A-Z]{3}$/.test(r.currency)) {
      throw new Error(`${input.source} sent a currency that is not ISO 4217 on ${r.date}`);
    }
    if (r.nav !== undefined && r.currency === undefined) {
      throw new Error(`${input.source} sent a NAV without its currency on ${r.date}`);
    }
    // A distribution is an amount of money: one without its currency could not be compared
    // either (decisions log 2026-11-01, C17). A zero distribution (no event) needs none.
    if (r.distribution !== undefined && r.distribution !== 0 && r.currency === undefined) {
      throw new Error(`${input.source} sent a distribution without its currency on ${r.date}`);
    }
  }
  const key = and(
    eq(issuerRecords.symbolId, input.symbolId),
    eq(issuerRecords.source, input.source),
  );
  const stored = await db
    .select()
    .from(issuerRecords)
    .where(and(key, between(issuerRecords.date, dates[0]!, dates.at(-1)!)))
    .orderBy(asc(issuerRecords.fetchedAt));
  const latest = new Map<string, (typeof stored)[number]>();
  for (const row of stored) latest.set(row.date, row);
  const rows = input.records
    .map((r) => ({
      symbolId: input.symbolId,
      source: input.source,
      date: r.date,
      nav: r.nav ?? null,
      currency: r.currency ?? null,
      distribution: r.distribution ?? null,
      split: r.split ?? null,
      fetchedAt: input.fetchedAt,
    }))
    .filter((row) => {
      const prev = latest.get(row.date);
      return !prev || ISSUER_VALUES.some((f) => prev[f] !== row[f]);
    });
  for (let i = 0; i < rows.length; i += CHUNK) {
    await db.insert(issuerRecords).values(rows.slice(i, i + CHUNK));
  }
  return rows.length;
}

/**
 * A symbol's issuer records per source, the latest stored values per date, oldest date first
 * (`sources`: only these, e.g. the issuer sources that have a role).
 */
export async function issuerRecordsOf(
  db: Db,
  symbolId: number,
  sources?: string[],
): Promise<Map<string, IssuerRecord[]>> {
  const rows = await db
    .select()
    .from(issuerRecords)
    .where(eq(issuerRecords.symbolId, symbolId))
    .orderBy(asc(issuerRecords.date), asc(issuerRecords.fetchedAt));
  const latest = new Map<string, Map<string, IssuerRecord>>();
  for (const r of rows) {
    if (sources && !sources.includes(r.source)) continue;
    const bySource = latest.get(r.source) ?? new Map<string, IssuerRecord>();
    bySource.set(r.date, {
      date: r.date,
      ...(r.nav !== null && { nav: r.nav }),
      ...(r.currency !== null && { currency: r.currency }),
      ...(r.distribution !== null && { distribution: r.distribution }),
      ...(r.split !== null && { split: r.split }),
    });
    latest.set(r.source, bySource);
  }
  return new Map([...latest].map(([source, byDate]) => [source, [...byDate.values()]]));
}

interface StoredVintage {
  date: string;
  publishedAt: string | null;
  knownAt: string;
  fetchedAt: string;
}

/**
 * Values and withdrawals as point-in-time versions, in fetch order (PointInTime keeps that order
 * for equal vintage and known times, so a later fetch's restatement of the same vintage wins).
 *
 * Vintage time (spec 2026-10-30 restated-vintage): rows without `published_at` use their own
 * `known_at` (their fetch). Rows with one share the vintage of every row with the same date and
 * publication moment (`vintageKey`, the key `newVintages` stores by), and its time is the earliest `known_at`
 * among them: the first-seen row's, which is its publication time (later restatements are known
 * at or after it). Taken from the stored, already normalized `known_at` rather than by parsing
 * `published_at` again, so older rows (date-only, read as known at the day end) rank as they
 * are read. A legacy date-only row is also part of every instant vintage of its New York day
 * (`legacyKey`): read first, it makes their rows restatements; its known time counts in theirs.
 */
function vintages(
  values: (StoredVintage & { value: number })[],
  withdrawals: StoredVintage[],
): Vintage[] {
  const key = (r: StoredVintage) => vintageKey(r.date, r.publishedAt);
  const day = (r: StoredVintage) => legacyKey(r.date, r.publishedAt);
  // Keys of the vintages with a row read so far, and the legacy keys (`legacyKey`) of the days
  // with an instant vintage read so far.
  const seen = new Set<string>();
  const seenDay = new Set<string>();
  const all = readKnownAt([
    ...values.map((r) => ({ ...r, withdrawn: false as const })),
    ...withdrawals.map((r) => ({ ...r, withdrawn: true as const, value: undefined })),
  ])
    .sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt))
    .map((r) => {
      // Restatement rule on read too (requirements 04, no look-ahead; review of 0e9f235): the
      // first-fetched row of a vintage keeps its known_at; a later row of the same vintage (a
      // restatement) is known only from its fetch, whatever its stored known_at says (rows
      // stored before that rule, legacy date-only ones included). Nothing stored is changed.
      // A legacy date-only row shares the vintage of every instant of its day (`legacyKey`).
      if (r.publishedAt === null) return r;
      const k = key(r);
      const d = day(r);
      const first = isLegacy(r.publishedAt)
        ? !seen.has(k) && !seenDay.has(k)
        : !seen.has(k) && (d === null || !seen.has(d));
      seen.add(k);
      if (d !== null) seenDay.add(d);
      if (first) return r;
      return r.fetchedAt > r.knownAt ? { ...r, knownAt: r.fetchedAt } : r;
    });
  const earliest = (map: Map<string, string>, k: string, at: string) => {
    const was = map.get(k);
    if (was === undefined || at < was) map.set(k, at);
  };
  // Earliest known time per vintage, and per legacy day over its instant vintages.
  const vintageAt = new Map<string, string>();
  const dayAt = new Map<string, string>();
  for (const r of all) {
    if (r.publishedAt === null) continue;
    earliest(vintageAt, key(r), r.knownAt);
    const d = day(r);
    if (d !== null) earliest(dayAt, d, r.knownAt);
  }
  // A vintage's time also counts its legacy rows: an instant vintage takes the earlier of its own
  // and its day's legacy vintage time; a legacy one the earlier of its own and its day's instants.
  const timeOf = (r: StoredVintage): string => {
    const own = vintageAt.get(key(r))!;
    const d = day(r);
    const other = isLegacy(r.publishedAt)
      ? dayAt.get(key(r))
      : d === null
        ? undefined
        : vintageAt.get(d);
    return other !== undefined && other < own ? other : own;
  };
  return all.map((r): Vintage => {
    const v = r.publishedAt === null ? r.knownAt : timeOf(r);
    return r.withdrawn
      ? { date: r.date, withdrawn: true, knownAt: r.knownAt, vintageAt: v }
      : { date: r.date, value: r.value, knownAt: r.knownAt, vintageAt: v };
  });
}

/** Every vintage of a series from one source (withdrawals included), for `asOf`. */
export async function seriesPointInTime(db: Db, id: string, source: string): Promise<PointInTime> {
  const cols = {
    date: series.date,
    publishedAt: series.publishedAt,
    knownAt: series.knownAt,
    fetchedAt: series.fetchedAt,
  };
  const values = await db
    .select({ ...cols, value: series.value })
    .from(series)
    .where(and(eq(series.series, id), eq(series.source, source)));
  const withdrawals = await db
    .select({
      date: seriesWithdrawals.date,
      publishedAt: seriesWithdrawals.publishedAt,
      knownAt: seriesWithdrawals.knownAt,
      fetchedAt: seriesWithdrawals.fetchedAt,
    })
    .from(seriesWithdrawals)
    .where(and(eq(seriesWithdrawals.series, id), eq(seriesWithdrawals.source, source)));
  return new PointInTime(vintages(values, withdrawals));
}

/** Every vintage of an FX pair of one kind from one source (withdrawals included), for `asOf`. */
export async function fxPointInTime(
  db: Db,
  pair: string,
  source: string,
  kind: FxKind = 'valuation',
): Promise<PointInTime> {
  const values = await db
    .select({
      date: fxRates.date,
      value: fxRates.rate,
      publishedAt: fxRates.publishedAt,
      knownAt: fxRates.knownAt,
      fetchedAt: fxRates.fetchedAt,
    })
    .from(fxRates)
    .where(and(eq(fxRates.pair, pair), eq(fxRates.source, source), eq(fxRates.kind, kind)));
  const withdrawals = await db
    .select({
      date: fxWithdrawals.date,
      publishedAt: fxWithdrawals.publishedAt,
      knownAt: fxWithdrawals.knownAt,
      fetchedAt: fxWithdrawals.fetchedAt,
    })
    .from(fxWithdrawals)
    .where(
      and(
        eq(fxWithdrawals.pair, pair),
        eq(fxWithdrawals.source, source),
        eq(fxWithdrawals.kind, kind),
      ),
    );
  return new PointInTime(vintages(values, withdrawals));
}

export type CanonicalRow = typeof bars.$inferSelect;

/** The market calendar as canonical reads need it (`Sessions` from `@saku/data`). */
export interface ClosedDays {
  /** True only for a date the calendar covers and has no session on (outside it: false). */
  closedOn(date: TradingDate): boolean;
}

/**
 * A symbol's canonical bars (primary or stand-in) up to a date, oldest first: the one reader of
 * the series signals, equity, the forward record, layer E and parity read. A stored row on a day
 * the market was closed is left out (requirements 04 "Closed-day bars": signals never read it);
 * verify no longer builds such rows and removes them inside the span it rebuilds, so this guards
 * the rows it does not rebuild (before the primary's first bar, a symbol without primary bars).
 * A date the calendar does not cover is unknown, so kept (never a silent exclusion).
 */
export async function canonicalBars(
  db: Db,
  symbolId: number,
  to: TradingDate,
  calendar: ClosedDays,
): Promise<CanonicalRow[]> {
  const rows = await db
    .select()
    .from(bars)
    .where(and(eq(bars.symbolId, symbolId), lte(bars.date, to)))
    .orderBy(asc(bars.date));
  return rows.filter((r) => !calendar.closedOn(r.date));
}

/** The latest health grade of a symbol on a date (null symbol: the day overall). */
export async function latestHealth(db: Db, symbolId: number, date: TradingDate) {
  const [row] = await db
    .select()
    .from(dataHealth)
    .where(and(eq(dataHealth.symbolId, symbolId), eq(dataHealth.date, date)))
    .orderBy(desc(dataHealth.id))
    .limit(1);
  return row;
}

/** The stand-in recorded for a symbol and date, if any. */
export async function standInOn(db: Db, symbolId: number, date: TradingDate) {
  const [row] = await db
    .select()
    .from(standIns)
    .where(and(eq(standIns.symbolId, symbolId), eq(standIns.date, date)));
  return row;
}

/**
 * Every stand-in the primary has replaced (resolved), with its ticker, oldest date first: what the
 * stand-in correction step checks for corrections still to annotate (requirements 04, the
 * stand-in rule). `runId` and `createdAt` are the run and time it was first recorded (a later run
 * may replace its close while unresolved, not these), `resolvedRunId` and `resolvedAt` the run and
 * time the primary replaced it (ISO 8601 instants, written by the process clock). `closedAt` is
 * set when an admin had closed it before the primary arrived after all (rule 5).
 */
export async function resolvedStandIns(db: Db) {
  return db
    .select({
      ticker: symbols.ticker,
      date: standIns.date,
      deviation: standIns.deviation,
      runId: standIns.runId,
      createdAt: standIns.createdAt,
      resolvedRunId: standIns.resolvedRunId,
      resolvedAt: standIns.resolvedAt,
      closedAt: standIns.closedAt,
    })
    .from(standIns)
    .innerJoin(symbols, eq(symbols.id, standIns.symbolId))
    .where(isNotNull(standIns.resolvedAt))
    .orderBy(asc(standIns.date), asc(symbols.ticker));
}

/**
 * Every stand-in still open (its ticker and date), oldest date first: the primary has not
 * replaced it and no admin's close settles it (requirements 04 stand-in rule 5: nothing waits on
 * a closed one while its canonical bar is still that stand-in; `isOpenStandIn`). A correction
 * that would decide on such a price waits (the stand-in correction step).
 */
export async function unresolvedStandIns(db: Db) {
  return unsettledStandIns(db);
}

/** What a run revised in stored raw bars: counts per ticker and field, with the date range. */
export async function revisionsOfRun(db: Db, runId: string) {
  return db
    .select({
      ticker: symbols.ticker,
      source: barRevisions.source,
      field: barRevisions.field,
      count: sql<number>`count(*)`,
      from: sql<string>`min(${barRevisions.date})`,
      to: sql<string>`max(${barRevisions.date})`,
    })
    .from(barRevisions)
    .innerJoin(symbols, eq(symbols.id, barRevisions.symbolId))
    .where(eq(barRevisions.runId, runId))
    .groupBy(symbols.ticker, barRevisions.source, barRevisions.field)
    .orderBy(symbols.ticker, barRevisions.source, barRevisions.field);
}
