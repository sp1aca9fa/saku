// C32 (owner, 2026-11-18; requirements 04 "Open, high and low are not cross-checked in layer B
// yet"): `pnpm measure opens` measures, from stored raw bars only, how far each source's opens,
// highs and lows differ from the primary's, so that a layer B check of them and its tolerance can
// be proposed from the install's own numbers. It grades nothing, stores nothing and sends no
// request.
//
// Rules, as layer B compares closes (packages/data checks.ts `layerB`, jobs/verify.ts):
// - Each source with a `bars` role of secondary or check is compared with the primary, per
//   active symbol, both put on the raw basis first (`unsplit`), on all the primary's stored
//   dates from the source's first bar on, leaving out the primary's bars on days the calendar says were
//   closed (requirements 04 "Closed-day bars"). A date the source has no bar for is not compared
//   (counted apart, never as a difference).
// - The difference is relative, |source / primary - 1|, as the close's. "Beyond" is beyond the
//   layer B close tolerance (`TOLERANCE.close`, 0.05%), the only price tolerance there is; it is
//   a yardstick here, not a proposed one.
// - Unknown stays unknown: a day where either side has no value for the field, or a value that
//   is not finite or not positive (layer A's data error), is not compared and is counted apart.
import type { RawBar, TradingDate } from '@saku/core';
import { type Sessions, TOLERANCE, unsplit } from '@saku/data';
import { type Db, activeSymbols } from '@saku/db';
import { rawBars, roles } from './verify';

export const MEASURED_FIELDS = ['open', 'high', 'low'] as const;
export type MeasuredField = (typeof MEASURED_FIELDS)[number];

export interface FieldMeasure {
  field: MeasuredField;
  /** Days both sides have a usable value for the field. */
  compared: number;
  /** Compared days with a relative difference beyond the tolerance. */
  beyond: number;
  /** Shared days not compared: a value missing, not finite or not positive on either side. */
  notCompared: number;
  /** The largest relative difference, with its date and both values (none when compared is 0). */
  largest?: { date: TradingDate; deviation: number; primary: number; source: number };
}

export interface PairMeasure {
  source: string;
  /** Primary dates (after its closed days are left out) the source has no bar for. */
  noBar: number;
  fields: FieldMeasure[];
}

const usable = (v: number | undefined): v is number =>
  v !== undefined && Number.isFinite(v) && v > 0;

/**
 * One source against the primary (both already on the raw basis), on the primary's dates. Only
 * dates from the source's first bar on count as "no bar", as layer B compares only where a
 * secondary has history (a plan's history limit is not a missing bar).
 */
export function measurePair(primary: RawBar[], other: RawBar[], source: string): PairMeasure {
  const tolerance = TOLERANCE.close;
  const byDate = new Map(other.map((b) => [b.date, b]));
  const start = other.reduce<string | undefined>(
    (m, b) => (m === undefined || b.date < m ? b.date : m),
    undefined,
  );
  const fields: FieldMeasure[] = MEASURED_FIELDS.map((field) => ({
    field,
    compared: 0,
    beyond: 0,
    notCompared: 0,
  }));
  let noBar = 0;
  for (const p of primary) {
    if (start === undefined || p.date < start) continue;
    const s = byDate.get(p.date);
    if (!s) {
      noBar++;
      continue;
    }
    for (const m of fields) {
      const a = p[m.field];
      const b = s[m.field];
      if (!usable(a) || !usable(b)) {
        m.notCompared++;
        continue;
      }
      const deviation = Math.abs(b / a - 1);
      m.compared++;
      if (deviation > tolerance) m.beyond++;
      if (!m.largest || deviation > m.largest.deviation) {
        m.largest = { date: p.date, deviation, primary: a, source: b };
      }
    }
  }
  return { source, noBar, fields };
}

export interface SymbolMeasure {
  ticker: string;
  /** The primary's bars compared (closed days left out); 0: nothing to compare against. */
  primaryBars: number;
  /** Per compared source; a source with no stored bar for the symbol is in `noBars`. */
  pairs: PairMeasure[];
  noBars: string[];
}

export interface MeasureResult {
  primary: string;
  sources: string[];
  tolerance: number;
  symbols: SymbolMeasure[];
}

/** Reads the stored raw bars and measures every active symbol. Reads only. */
export async function measureOpens(db: Db, o: { sessions: Sessions }): Promise<MeasureResult> {
  const r = await roles(db, 'bars');
  if (!r.primary) throw new Error('No primary bar source is set (source_roles).');
  const sources = [...r.secondaries, ...r.checks];
  const symbols: SymbolMeasure[] = [];
  for (const s of await activeSymbols(db)) {
    const bySource = await rawBars(db, s.id);
    // Un-split over every bar first (as verify), then leave out the closed days.
    const primary = unsplit(bySource.get(r.primary) ?? []).filter(
      (b) => !o.sessions.closedOn(b.date),
    );
    const pairs: PairMeasure[] = [];
    const noBars: string[] = [];
    for (const source of sources) {
      const other = bySource.get(source);
      if (!other || other.length === 0) noBars.push(source);
      else pairs.push(measurePair(primary, unsplit(other), source));
    }
    symbols.push({ ticker: s.ticker, primaryBars: primary.length, pairs, noBars });
  }
  return { primary: r.primary, sources, tolerance: TOLERANCE.close, symbols };
}

const pct = (x: number) => `${(x * 100).toFixed(4)}%`;

/** The measurement as compact plain text (admin CLI text, as `pnpm probe --report`). */
export function measureText(m: MeasureResult): string {
  const out: string[] = [
    `Open, high and low of each source against the primary (${m.primary}), from stored bars on the`,
    `raw basis; difference = |source / primary - 1|; "beyond" = beyond ${pct(m.tolerance)}, the layer B`,
    'close tolerance (a yardstick, not a proposed tolerance). Days without a usable value on either',
    'side are not compared. Reads only.',
  ];
  if (m.sources.length === 0) {
    out.push('No secondary or check bar source is set (source_roles): nothing to compare.');
    return out.join('\n');
  }
  if (m.symbols.length === 0) {
    out.push('No active symbols.');
    return out.join('\n');
  }
  for (const s of m.symbols) {
    out.push('', `Symbol ${s.ticker}`);
    if (s.primaryBars === 0) {
      out.push(`  no primary bars: nothing to compare against.`);
      continue;
    }
    for (const p of s.pairs) {
      out.push(`  ${p.source} (primary dates without a ${p.source} bar: ${p.noBar})`);
      for (const f of p.fields) {
        const largest = f.largest
          ? `largest ${pct(f.largest.deviation)} on ${f.largest.date} ` +
            `(${m.primary} ${f.largest.primary}, ${p.source} ${f.largest.source})`
          : 'largest: none';
        out.push(
          `    ${f.field.padEnd(4)} compared ${f.compared}, beyond ${f.beyond}, ${largest}` +
            (f.notCompared > 0 ? `; not compared ${f.notCompared}` : ''),
        );
      }
    }
    for (const source of s.noBars) out.push(`  ${source}: no stored bars.`);
  }
  return out.join('\n');
}
