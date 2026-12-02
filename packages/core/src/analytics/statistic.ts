// Shared shapes of the statistics (docs/analytics.md "Statistics"): a value or "no value" with a
// reason, as a metric; and the near-tie rule every deciding comparison uses.
import type { TradingDate } from '../domain';
import { NO_VALUE_REASONS, TIE } from './metrics';

export const STATISTIC_NO_VALUE_REASONS = [
  ...NO_VALUE_REASONS,
  /** Fewer trials than the statistic compares. */
  'tooFewTrials',
  /** The data does not span the window. */
  'notCovered',
  /** The series compared (trials, or a walk-forward's strategy and benchmark) do not share their dates. */
  'datesDiffer',
  /** Red on more than 0.5% of the dates checked (D8), with the yellow and red day counts. */
  'dataHealth',
  /** A value compared is unknown (e.g. no usable FX rate), with that point's date and reason. */
  'equityUnknown',
] as const;
export type StatisticReason = (typeof STATISTIC_NO_VALUE_REASONS)[number];
/** The reasons a no value carries alone (the other two carry their fields). */
export type PlainStatisticReason = Exclude<StatisticReason, 'dataHealth' | 'equityUnknown'>;

/** An unknown point's own date and reason ("Metrics" "Unknown equity"). */
export interface UnknownEquity {
  date: TradingDate;
  reason: string;
}

/** No-value shapes: "Statistics", "Data health inputs" (no other fields). */
export type Statistic<T> =
  | { ok: true; value: T }
  | { ok: false; reason: PlainStatisticReason }
  | { ok: false; reason: 'dataHealth'; yellowDays: number; redDays: number }
  | { ok: false; reason: 'equityUnknown'; unknown: UnknownEquity };

/** The statistics shown to users (each has its texts under `statistics.<id>`). */
export const STATISTIC_IDS = [
  'deflatedSharpe',
  'overfittingProbability',
  'effectiveTrials',
  'walkForward',
  'crisisSurvival',
  'goalProbability',
] as const;

export const ok = <T>(v: T): Statistic<T> => ({ ok: true, value: v });
/** A no value with its reason alone; `dataHealth` and `equityUnknown` carry fields (below). */
export const noValue = <T>(reason: PlainStatisticReason): Statistic<T> => {
  // Refused at run time too: rebuilt from the reason alone, the counts or the date would be lost.
  if ((reason as string) === 'dataHealth' || (reason as string) === 'equityUnknown') {
    throw new Error(`noValue: ${reason} carries its fields (noHealth, noEquity).`);
  }
  return { ok: false, reason };
};
/** Too many red days: the yellow and red day counts over the dates checked. */
export const noHealth = <T>(counts: { yellowDays: number; redDays: number }): Statistic<T> => ({
  ok: false,
  reason: 'dataHealth',
  yellowDays: counts.yellowDays,
  redDays: counts.redDays,
});
/** An unknown point compared: its own `unknown` object, passed through as it is. */
export const noEquity = <T>(unknown: UnknownEquity): Statistic<T> => ({
  ok: false,
  reason: 'equityUnknown',
  unknown,
});

/** Near tie (relative, the near-tie rule): rounding never flips a decision between implementations. */
export function nearTie(a: number, b: number): boolean {
  return Math.abs(a - b) <= TIE * Math.max(Math.abs(a), Math.abs(b));
}
