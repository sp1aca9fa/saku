// A1 measurement: when is each bar source's daily data final? Every hourly check fetches the last
// few sessions of one ticker from every bar source and appends what came back to a JSON-lines
// file. The first time a date appears, and the last time its values change, give the times.
// The CLI gives each source a client with the quota guard's store, so probe requests count
// toward the provider's limits across runs like any other; within the probe, the clients of one
// provider share one count and one block (`providerQuotas`), with the history stored under their
// keys before they declared the provider and under provider ids they were saved with before
// (`saved`, see `formerKeys`).
import { stateDir } from '@saku/db/env';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  type LoadedPlugins,
  type SavedPluginInfo,
  allInfos,
  formerKeys,
  providerQuotas,
} from '../registry';
import type { PluginContext, PluginInfo } from '../types';

export interface ProbeLine {
  at: string;
  source: string;
  ticker: string;
  /**
   * 2: the line records every field of the bar (from 2026-11-18, C81); a field the source did not
   * send is left out. Absent (lines written before): only close, volume, divCash and
   * providerAdjClose were recorded, so the other fields of such a line are unknown, never "none".
   */
  v?: 2;
  date?: string;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  closeIsSplitAdjusted?: boolean;
  volume?: number;
  divCash?: number;
  splitFactor?: number;
  providerAdjClose?: number;
  error?: string;
}

/** Every field of a bar a probe line records (`RawBar` without its date), in report order. */
export const PROBE_FIELDS = [
  'open',
  'high',
  'low',
  'close',
  'closeIsSplitAdjusted',
  'volume',
  'divCash',
  'splitFactor',
  'providerAdjClose',
] as const;
export type ProbeField = (typeof PROBE_FIELDS)[number];

/** The fields lines without `v` recorded (the probe before 2026-11-18). */
const V1_FIELDS: readonly ProbeField[] = ['close', 'volume', 'divCash', 'providerAdjClose'];

/** The fields a line recorded: a field outside them is unknown on that line, not missing. */
export function recordedFields(l: ProbeLine): readonly ProbeField[] {
  return l.v === 2 ? PROBE_FIELDS : V1_FIELDS;
}

type FieldValue = number | boolean | undefined;

export async function probe(
  plugins: LoadedPlugins,
  o: {
    ticker: string;
    from: string;
    to: string;
    context: (info: PluginInfo) => PluginContext;
    now?: () => Date;
    file?: string;
    /** The saved plug-in descriptions (`savedPluginInfos`): former provider ids still count. */
    saved?: readonly SavedPluginInfo[];
  },
): Promise<ProbeLine[]> {
  const now = o.now ?? (() => new Date());
  const lines: ProbeLine[] = [];
  // No store here: the contexts carry it (a context without one is counted in the run only).
  const quota = providerQuotas(undefined, undefined, formerKeys(allInfos(plugins), o.saved));
  for (const source of plugins.bars) {
    const base = { source: source.info.key, ticker: o.ticker };
    try {
      const ctx = o.context(source.info);
      const http = ctx.http as PluginContext['http'] | undefined;
      if (http) quota(source.info, http);
      // The quota guard counts the ticker against the provider's symbols-per-month limit; a
      // context without a client (tests) can send nothing.
      await http?.forSymbol(o.ticker);
      const bars = await source.fetchBars(o.ticker, o.from, o.to, ctx);
      const at = now().toISOString();
      for (const b of bars) {
        lines.push({
          at,
          ...base,
          v: 2,
          date: b.date,
          ...(b.open !== undefined && { open: b.open }),
          ...(b.high !== undefined && { high: b.high }),
          ...(b.low !== undefined && { low: b.low }),
          close: b.close,
          closeIsSplitAdjusted: b.closeIsSplitAdjusted,
          ...(b.volume !== undefined && { volume: b.volume }),
          divCash: b.divCash,
          splitFactor: b.splitFactor,
          ...(b.providerAdjClose !== undefined && { providerAdjClose: b.providerAdjClose }),
        });
      }
      if (bars.length === 0) lines.push({ at, ...base, error: 'no bars' });
    } catch (e) {
      lines.push({
        at: now().toISOString(),
        ...base,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  const file = o.file ?? join(stateDir(), 'probe.jsonl');
  mkdirSync(join(file, '..'), { recursive: true });
  appendFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
  return lines;
}

/** One value change seen by the probe: the line at `at` differed from the field's last value. */
export interface ProbeChange {
  source: string;
  date: string;
  /** The probe time of the line that showed the new value. */
  at: string;
  field: ProbeField;
  /** Undefined: the source sent no value for the field (on a line that records it). */
  old: FieldValue;
  new: FieldValue;
}

/**
 * Every value change per source and date over all the probe file's lines (oldest first). Each
 * field is compared with its last recorded value for that source and date; a line that did not
 * record a field (written before the field was recorded) neither changes it nor resets it, so a
 * field starts being compared from the first line that records it (C81: every field, every
 * probe date).
 */
export function valueChanges(lines: ProbeLine[]): ProbeChange[] {
  const out: ProbeChange[] = [];
  const last = new Map<string, Map<ProbeField, FieldValue>>();
  for (const l of lines) {
    if (!l.date) continue;
    const key = `${l.source}|${l.date}`;
    const known = last.get(key) ?? new Map<ProbeField, FieldValue>();
    for (const field of recordedFields(l)) {
      const value = l[field];
      if (known.has(field) && known.get(field) !== value) {
        out.push({
          source: l.source,
          date: l.date,
          at: l.at,
          field,
          old: known.get(field),
          new: value,
        });
      }
      known.set(field, value);
    }
    last.set(key, known);
  }
  return out;
}

/**
 * Per source and date: when the bar first appeared, and when any of its recorded values last
 * changed (`valueChanges`), from the probe file's lines (oldest first).
 */
export function finalization(lines: ProbeLine[]) {
  const out = new Map<
    string,
    { source: string; date: string; first: string; lastChange: string; changes: number }
  >();
  for (const l of lines) {
    if (!l.date) continue;
    const key = `${l.source}|${l.date}`;
    if (!out.has(key)) {
      out.set(key, { source: l.source, date: l.date, first: l.at, lastChange: l.at, changes: 0 });
    }
  }
  // A probe line that changed several fields is one change.
  const counted = new Set<string>();
  for (const c of valueChanges(lines)) {
    const key = `${c.source}|${c.date}`;
    const seen = out.get(key)!;
    seen.lastChange = c.at;
    if (!counted.has(`${key}|${c.at}`)) seen.changes++;
    counted.add(`${key}|${c.at}`);
  }
  return [...out.values()];
}
