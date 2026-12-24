// Massive, formerly Polygon (official API): unadjusted daily aggregates with dividends and splits
// from the corporate actions endpoints. Free plan: 2 years, 5 calls per minute.
// https://massive.com/docs
import { tradingDateOf, zonedInstant } from '@saku/core';
import type { BarSource, PluginContext, RawBar } from '@saku/plugin-sdk';
import { z } from 'zod';

const BASE = 'https://api.massive.com';

const Aggs = z.object({
  results: z
    .array(
      z.object({
        t: z.number(),
        o: z.number(),
        h: z.number(),
        l: z.number(),
        c: z.number(),
        v: z.number(),
      }),
    )
    .optional(),
  next_url: z.string().optional(),
});
const Dividends = z.object({
  results: z.array(
    z.object({ ex_dividend_date: z.string(), cash_amount: z.number(), currency: z.string() }),
  ),
  next_url: z.string().optional(),
});
const Splits = z.object({
  results: z.array(
    z.object({ execution_date: z.string(), split_from: z.number(), split_to: z.number() }),
  ),
  next_url: z.string().optional(),
});

const NEW_YORK = 'America/New_York';

/** The first date whose bar is stamped on the evening before it. */
const EVENING_STAMPS_FROM = '2026-12-07';

const addDays = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * The trading date of a daily bar's `t`. Up to 2026-12-04 a bar is stamped at midnight New York on
 * its date; from 2026-12-07 (23-hour trading) at 21:00 New York on the evening before it
 * (https://massive.com/docs/rest/stocks/aggregates/custom-bars). Any other time is a convention
 * this code does not know: refused, since a guess would store every bar under a wrong date.
 */
export function massiveBarDate(t: number): string {
  const day = tradingDateOf(t);
  if (t === Date.parse(zonedInstant(day, '00:00', NEW_YORK))) return day;
  if (t === Date.parse(zonedInstant(day, '21:00', NEW_YORK))) return addDays(day, 1);
  throw new Error(`Massive: a daily bar has an unknown time stamp (${t})`);
}

const auth = (ctx: PluginContext) => ({ Authorization: `Bearer ${ctx.apiKey}` });

/** Follows `next_url` until the last page. */
async function pages<T extends { next_url?: string | undefined }>(
  url: string,
  schema: z.ZodType<T>,
  ctx: PluginContext,
): Promise<T[]> {
  const out: T[] = [];
  for (let next: string | undefined = url; next;) {
    const page: T = schema.parse(await ctx.http.json(next, auth(ctx)));
    out.push(page);
    next = page.next_url;
  }
  return out;
}

export const massive: BarSource = {
  info: {
    key: 'massive',
    kind: 'bar',
    name: 'Massive',
    provides: { markets: ['US'] },
    suggestedRole: 'secondary',
    limits: { perMinute: 5 },
    history: { years: 2 },
    keyEnv: 'MASSIVE_API_KEY',
    termsUrl: 'https://massive.com/legal/individuals-terms-of-service',
    // Market Data Terms forbid AI training and AI tools using the data for their own purposes
    // (docs/data-spike.md, Terms).
    noAi: true,
  },

  async fetchBars(ticker, from, to, ctx) {
    const t = encodeURIComponent(ticker);
    const bars = new Map<string, RawBar>();
    // Asked from a day earlier: a range read by `t` would leave out the first bar, stamped on the
    // evening before `from`. What falls outside the range asked for is dropped below.
    const start = from >= EVENING_STAMPS_FROM ? addDays(from, -1) : from;
    const aggs = await pages(
      `${BASE}/v2/aggs/ticker/${t}/range/1/day/${start}/${to}?adjusted=false&sort=asc&limit=50000`,
      Aggs,
      ctx,
    );
    for (const a of aggs.flatMap((p) => p.results ?? [])) {
      const date = massiveBarDate(a.t);
      if (date < from || date > to) continue;
      if (bars.has(date)) throw new Error(`Massive: two bars for ${ticker} on ${date}`);
      bars.set(date, {
        date,
        open: a.o,
        high: a.h,
        low: a.l,
        close: a.c,
        closeIsSplitAdjusted: false,
        volume: a.v,
        divCash: 0,
        splitFactor: 1,
      });
    }
    const onDate = (date: string, what: string) => {
      const bar = bars.get(date);
      if (!bar) throw new Error(`Massive: ${what} for ${ticker} on ${date} has no bar`);
      return bar;
    };
    const dividends = await pages(
      `${BASE}/stocks/v1/dividends?ticker=${t}&ex_dividend_date.gte=${from}&ex_dividend_date.lte=${to}&limit=5000`,
      Dividends,
      ctx,
    );
    for (const d of dividends.flatMap((p) => p.results)) {
      if (d.currency !== 'USD') throw new Error(`Massive: ${ticker} dividend in ${d.currency}`);
      onDate(d.ex_dividend_date, 'dividend').divCash += d.cash_amount;
    }
    const splits = await pages(
      `${BASE}/stocks/v1/splits?ticker=${t}&execution_date.gte=${from}&execution_date.lte=${to}&limit=5000`,
      Splits,
      ctx,
    );
    for (const s of splits.flatMap((p) => p.results)) {
      onDate(s.execution_date, 'split').splitFactor *= s.split_to / s.split_from;
    }
    return [...bars.values()].sort((a, b) => a.date.localeCompare(b.date));
  },
};
