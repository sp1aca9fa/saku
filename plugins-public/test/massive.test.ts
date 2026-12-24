import { fixtureContext } from '@saku/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { massive, massiveBarDate } from '../src/massive';
import { fixture } from './fixture';

const answers = (url: URL) =>
  url.pathname.startsWith('/v2/aggs/ticker/AAA/')
    ? fixture('massive-aggs.json')
    : url.pathname === '/stocks/v1/dividends'
      ? fixture('massive-dividends.json')
      : url.pathname === '/stocks/v1/splits'
        ? fixture('massive-splits.json')
        : undefined;

describe('Massive', () => {
  it('joins unadjusted aggregates with dividends and splits', async () => {
    const ctx = fixtureContext(answers, { apiKey: 'k' });
    const bars = await massive.fetchBars('AAA', '2026-01-02', '2026-01-06', ctx);
    expect(bars.map((b) => [b.date, b.close, b.divCash, b.splitFactor])).toEqual([
      ['2026-01-02', 101.0, 0, 1],
      ['2026-01-05', 100.5, 0.5, 1],
      ['2026-01-06', 50.8, 0, 2],
    ]);
    expect(ctx.requested[0]).toContain('adjusted=false');
    expect(ctx.headers[0]?.Authorization).toBe('Bearer k');
  });

  it('follows next_url', async () => {
    let first = true;
    const ctx = fixtureContext(
      (url) => {
        if (url.pathname.startsWith('/v2/aggs/')) {
          const page = fixture('massive-aggs.json') as { results: unknown[] };
          if (!first) return { results: page.results.slice(2) };
          first = false;
          return {
            results: page.results.slice(0, 2),
            next_url: 'https://api.massive.com/v2/aggs/cursor/x',
          };
        }
        return answers(url);
      },
      { apiKey: 'k' },
    );
    const bars = await massive.fetchBars('AAA', '2026-01-02', '2026-01-06', ctx);
    expect(bars).toHaveLength(3);
  });

  // From 2026-12-07 `t` is 21:00 New York on the evening before the bar's date.
  const bar = (t: string, c: number) => ({ t: Date.parse(t), o: c, h: c, l: c, c, v: 1000 });
  const fetchDec = (results: unknown[], dividends: unknown[] = []) =>
    massive.fetchBars(
      'AAA',
      '2026-12-04',
      '2026-12-08',
      fixtureContext(
        (url) => ({
          results: url.pathname.startsWith('/v2/aggs/')
            ? results
            : dividends.filter(() => url.pathname.endsWith('/dividends')),
        }),
        { apiKey: 'k' },
      ),
    );
  const friday = bar('2026-12-04T05:00:00Z', 100);
  const monday = bar('2026-12-07T02:00:00Z', 101);
  const tuesday = bar('2026-12-08T02:00:00Z', 102);

  it('dates bars stamped at midnight and on the evening before, in one answer', async () => {
    const bars = await fetchDec([friday, monday, tuesday]);
    expect(bars.map((b) => [b.date, b.close])).toEqual([
      ['2026-12-04', 100],
      ['2026-12-07', 101],
      ['2026-12-08', 102],
    ]);
  });

  it('puts a dividend of the last day on its bar', async () => {
    const bars = await fetchDec(
      [friday, monday, tuesday],
      [{ ex_dividend_date: '2026-12-08', cash_amount: 0.5, currency: 'USD' }],
    );
    expect(bars.map((b) => b.divCash)).toEqual([0, 0, 0.5]);
  });

  it('reads both stamps in summer and winter time and over clock changes', () => {
    expect(massiveBarDate(Date.parse('2026-07-02T04:00:00Z'))).toBe('2026-07-02');
    expect(massiveBarDate(Date.parse('2027-07-02T01:00:00Z'))).toBe('2027-07-02');
    expect(massiveBarDate(Date.parse('2027-01-01T02:00:00Z'))).toBe('2027-01-01');
    // Clocks change on Sunday 2027-03-14 and 2027-11-07; Monday's bar starts that evening.
    expect(massiveBarDate(Date.parse('2027-03-15T01:00:00Z'))).toBe('2027-03-15');
    expect(massiveBarDate(Date.parse('2027-11-08T02:00:00Z'))).toBe('2027-11-08');
  });

  it('refuses a stamp it does not know, instead of storing a wrong date', async () => {
    // Midnight UTC, 20:00 and 22:00 New York, one second off.
    for (const t of [
      '2026-12-08T00:00:00Z',
      '2026-12-08T01:00:00Z',
      '2026-12-08T03:00:00Z',
      '2026-12-08T02:00:01Z',
    ]) {
      await expect(fetchDec([friday, bar(t, 101)])).rejects.toThrow('unknown time stamp');
    }
  });

  it('refuses two bars for one date', async () => {
    const midnight = bar('2026-12-07T05:00:00Z', 99);
    await expect(fetchDec([monday, midnight])).rejects.toThrow('two bars for AAA on 2026-12-07');
  });

  // How the provider reads the range: by a bar's date (its docs) or by its stamp `t`. Both must do.
  const nyDate = (t: number) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(t);
  it.each([
    ['date', massiveBarDate],
    ['stamp', nyDate],
  ])('returns exactly the days asked for when the range is read by %s', async (_by, dayOf) => {
    const stored = [
      friday,
      monday,
      tuesday,
      bar('2026-12-09T02:00:00Z', 103),
      bar('2026-12-10T02:00:00Z', 104),
    ];
    const ctx = fixtureContext(
      (url) => {
        const [start = '', end = ''] = url.pathname.split('/').slice(-2);
        if (url.pathname.startsWith('/v2/aggs/')) {
          return { results: stored.filter((b) => dayOf(b.t) >= start && dayOf(b.t) <= end) };
        }
        const dividend = { ex_dividend_date: '2026-12-08', cash_amount: 0.5, currency: 'USD' };
        return { results: url.pathname.endsWith('/dividends') ? [dividend] : [] };
      },
      { apiKey: 'k' },
    );
    const bars = await massive.fetchBars('AAA', '2026-12-08', '2026-12-09', ctx);
    expect(bars.map((b) => [b.date, b.close, b.divCash])).toEqual([
      ['2026-12-08', 102, 0.5],
      ['2026-12-09', 103, 0],
    ]);
  });

  it('asks from a day earlier only where bars are stamped on the evening before', async () => {
    for (const [from, asked] of [
      ['2026-12-04', '2026-12-04'],
      ['2026-12-07', '2026-12-06'],
    ] as const) {
      const ctx = fixtureContext(() => ({ results: [] }), { apiKey: 'k' });
      await massive.fetchBars('AAA', from, '2026-12-08', ctx);
      expect(ctx.requested[0]).toContain(`/${asked}/2026-12-08?`);
    }
  });
});
