import { describe, expect, it } from 'vitest';
import type { RawBar } from '../domain';
import { LEGACY_MODEL } from './engine-model';
import { SAFE_STATE, dependencies, forwardDecision } from './forward';
import { Strategy } from './schema';
import { parsePlainAgainstLevel } from './testkit';

const day = (i: number) =>
  new Date(Date.UTC(2026, 0, 5) + i * 86_400_000).toISOString().slice(0, 10);
const bars = (closes: number[]): RawBar[] =>
  closes.map((close, i) => ({
    date: day(i),
    close,
    closeIsSplitAdjusted: false,
    divCash: 0,
    splitFactor: 1,
  }));

// Above its 3-day SMA: hold the 3x fund; else the 1x; safe state the 1x.
const strategy = Strategy.parse({
  name: 't',
  account: 'taxable',
  safeState: { holdings: [{ ticker: 'X', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  signals: [
    {
      id: 'A',
      type: 'compare',
      left: { indicator: 'price', ticker: 'X', totalReturn: false },
      op: '>',
      right: { indicator: 'sma', ticker: 'X', length: 3, totalReturn: false },
    },
  ],
  allocations: [
    { name: 'Risk on', when: { all: ['A'] }, holdings: [{ ticker: 'X3', weight: 100 }] },
    { name: 'Calm', holdings: [{ ticker: 'X', weight: 100 }] },
  ],
});
// As written in a file (no `model`, which `Strategy` refuses), for variants parsed again.
const { model: _model, ...written } = strategy;
const green = { status: 'green' as const, reasons: [] };
const D = day(3);

describe('forwardDecision', () => {
  it('depends on its signal tickers and what it may hold', () => {
    expect(dependencies(strategy)).toEqual(['X', 'X3']);
  });

  it('green: the strategy decides', () => {
    const d = forwardDecision(
      strategy,
      D,
      { X: bars([100, 100, 100, 110]) },
      { X: green, X3: green },
    );
    expect(d).toMatchObject({
      allocation: 'Risk on',
      safeStateApplied: false,
      dataStatus: 'green',
    });
  });

  it('yellow: the decision with its reasons', () => {
    const d = forwardDecision(
      strategy,
      D,
      { X: bars([100, 100, 100, 110]) },
      { X: { status: 'yellow', reasons: ['single_source'] }, X3: green },
    );
    expect(d).toMatchObject({
      allocation: 'Risk on',
      dataStatus: 'yellow',
      reasons: ['X:single_source'],
    });
  });

  it('red on any dependency (a held fund too, or one with no data): the safe state', () => {
    const d = forwardDecision(strategy, D, { X: bars([100, 100, 100, 110]) }, { X: green });
    expect(d).toMatchObject({
      allocation: SAFE_STATE,
      holdings: [{ ticker: 'X', weight: 100 }],
      safeStateApplied: true,
      dataStatus: 'red',
      reasons: ['X3:no_data'],
    });
    expect(d.signals).toEqual({ A: true });
  });

  it('a stand-in that could flip a signal within its band is red; one that could not, yellow', () => {
    const standIn = (band: number) => ({
      status: 'yellow' as const,
      reasons: ['stand_in@s'],
      standIns: [{ date: D, band }],
    });
    // SMA of 100, 100, 101 is 100.33; a 1% band around 101 reaches 99.99: could flip.
    const close = forwardDecision(
      strategy,
      D,
      { X: bars([100, 100, 100, 101]) },
      { X: standIn(0.01), X3: green },
    );
    expect(close).toMatchObject({ dataStatus: 'red', safeStateApplied: true });
    expect(close.reasons).toContain('X:decision_margin');
    const far = forwardDecision(
      strategy,
      D,
      { X: bars([100, 100, 100, 110]) },
      { X: standIn(0.01), X3: green },
    );
    expect(far).toMatchObject({ dataStatus: 'yellow', allocation: 'Risk on' });
  });

  it('decision margin with a derived signal: it moves only through what it reads', () => {
    const derived = Strategy.parse({
      ...written,
      signals: [{ id: 'B', type: 'not', of: 'A' }, ...strategy.signals],
      allocations: [
        { name: 'Calm', when: { all: ['B'] }, holdings: [{ ticker: 'X', weight: 100 }] },
        { name: 'Risk on', holdings: [{ ticker: 'X3', weight: 100 }] },
      ],
    });
    const standIn = {
      status: 'yellow' as const,
      reasons: ['stand_in@s'],
      standIns: [{ date: D, band: 0.01 }],
    };
    const close = forwardDecision(
      derived,
      D,
      { X: bars([100, 100, 100, 101]) },
      { X: standIn, X3: green },
    );
    expect(close).toMatchObject({ dataStatus: 'red', safeStateApplied: true });
    expect(close.reasons).toContain('X:decision_margin');
    expect(close.signals).toEqual({ A: true, B: false });
    const far = forwardDecision(
      derived,
      D,
      { X: bars([100, 100, 100, 110]) },
      { X: standIn, X3: green },
    );
    expect(far).toMatchObject({ dataStatus: 'yellow', allocation: 'Risk on' });
    expect(far.signals).toEqual({ A: true, B: false });
  });

  it('decision margin: shifts every stand-in together, not one at a time', () => {
    const pair = Strategy.parse({
      ...written,
      signals: [
        {
          id: 'A',
          type: 'compare',
          left: { indicator: 'price', ticker: 'X', totalReturn: false },
          op: '>',
          right: { indicator: 'price', ticker: 'Y', totalReturn: false },
        },
      ],
    });
    const standIn = {
      status: 'yellow' as const,
      reasons: ['stand_in@s'],
      standIns: [{ date: D, band: 0.003 }],
    };
    // 100.5 vs 100: neither 0.3% shift alone flips it (100.2 > 100, 100.5 > 100.3); both do.
    const input = { X: bars([100, 100, 100, 100.5]), Y: bars([100, 100, 100, 100]) };
    const one = forwardDecision(pair, D, input, { X: standIn, Y: green, X3: green });
    expect(one).toMatchObject({ dataStatus: 'yellow', allocation: 'Risk on' });
    const both = forwardDecision(pair, D, input, { X: standIn, Y: standIn, X3: green });
    expect(both).toMatchObject({ dataStatus: 'red', safeStateApplied: true });
    expect(both.reasons).toContain('X+Y:decision_margin');
  });

  it('red in the lookback: a red or ungraded day of a signal ticker applies the safe state', () => {
    const input = { X: bars([100, 100, 100, 110]) };
    const red = forwardDecision(strategy, D, input, {
      X: { ...green, lookback: [{ date: day(1), why: 'red' }] },
      X3: green,
    });
    expect(red).toMatchObject({
      allocation: SAFE_STATE,
      safeStateApplied: true,
      dataStatus: 'red',
      reasons: [`X:lookback_red@${day(1)}`],
    });
    // The normal signals are still recorded (not acted on).
    expect(red.signals).toEqual({ A: true });
    const ungraded = forwardDecision(strategy, D, input, {
      X: { ...green, lookback: [{ date: day(2), why: 'ungraded' }] },
      X3: green,
    });
    expect(ungraded).toMatchObject({
      safeStateApplied: true,
      reasons: [`X:lookback_ungraded@${day(2)}`],
    });
  });

  it('red in the lookback of a ticker only held (no signal reads it): the normal decision', () => {
    const d = forwardDecision(
      strategy,
      D,
      { X: bars([100, 100, 100, 110]) },
      { X: green, X3: { ...green, lookback: [{ date: day(1), why: 'red' }] } },
    );
    expect(d).toMatchObject({ allocation: 'Risk on', dataStatus: 'green', reasons: [] });
  });

  it('a red day keeps its own reasons; the lookback adds only the past days', () => {
    const d = forwardDecision(
      strategy,
      D,
      { X: bars([100, 100, 100, 110]) },
      {
        X: {
          status: 'red',
          reasons: ['B.close_match@s'],
          lookback: [{ date: day(2), why: 'red' }],
        },
        X3: green,
      },
    );
    expect(d.reasons).toEqual(['X:B.close_match@s', `X:lookback_red@${day(2)}`]);
    // The day itself in the list is not a lookback day (the day's own grade says it).
    const same = forwardDecision(
      strategy,
      D,
      { X: bars([100, 100, 100, 110]) },
      { X: { ...green, lookback: [{ date: D, why: 'red' }] }, X3: green },
    );
    expect(same).toMatchObject({ allocation: 'Risk on', reasons: [] });
  });

  it('an older unresolved stand-in the signals read: yellow when no signal can flip, else red', () => {
    // SMA(3) on the day reads day 1-3; the stand-in is day 2's close.
    const older = (band: number) => ({
      ...green,
      standIns: [{ date: day(2), band }],
    });
    const far = forwardDecision(
      strategy,
      D,
      { X: bars([100, 100, 100, 110]) },
      { X: older(0.01), X3: green },
    );
    expect(far).toMatchObject({
      allocation: 'Risk on',
      dataStatus: 'yellow',
      reasons: [`X:stand_in_lookback@${day(2)}`],
    });
    // SMA of 100, 100, 101 is 100.33; day 2 at +3% gives 101.33, above the price 101: flips.
    const close = forwardDecision(
      strategy,
      D,
      { X: bars([100, 100, 100, 101]) },
      { X: older(0.03), X3: green },
    );
    expect(close).toMatchObject({ dataStatus: 'red', safeStateApplied: true });
    expect(close.reasons).toEqual([`X:stand_in_lookback@${day(2)}`, 'X:decision_margin']);
    // An older stand-in of a ticker only held is not read by any signal.
    const held = forwardDecision(
      strategy,
      D,
      { X: bars([100, 100, 100, 101]) },
      { X: green, X3: older(0.03) },
    );
    expect(held).toMatchObject({ allocation: 'Risk on', dataStatus: 'green' });
  });

  it("the margin test moves the day's and the older stand-ins together", () => {
    // SMA of 100, 100, 101 is 100.33. With 0.8% bands, day 2 alone at +0.8% gives an SMA of
    // 100.6 (below 101) and the day alone at -0.8% 100.192 against 100.064: neither flips; both
    // together, 100.192 against (100 + 100.8 + 100.192) / 3 = 100.331, do. With 0.5% bands even
    // both together keep it (100.495 against 100.332).
    const both = (band: number) => ({
      status: 'yellow' as const,
      reasons: ['stand_in@s'],
      standIns: [
        { date: day(2), band },
        { date: D, band },
      ],
    });
    const input = { X: bars([100, 100, 100, 101]) };
    expect(forwardDecision(strategy, D, input, { X: both(0.005), X3: green })).toMatchObject({
      dataStatus: 'yellow',
      allocation: 'Risk on',
    });
    for (const date of [day(2), D]) {
      const one = { ...both(0.008), standIns: [{ date, band: 0.008 }] };
      expect(forwardDecision(strategy, D, input, { X: one, X3: green }).dataStatus).toBe('yellow');
    }
    const flips = forwardDecision(strategy, D, input, { X: both(0.008), X3: green });
    expect(flips).toMatchObject({ dataStatus: 'red', safeStateApplied: true });
    expect(flips.reasons).toContain('X:decision_margin');
  });

  it('more than 4 unresolved stand-in prices inside the lookback is red, counted per date', () => {
    // SMA(5): the day reads the last 5 bars (days 3-7); days 0-2 are outside its lookback.
    const long = Strategy.parse({
      ...written,
      signals: [
        {
          id: 'A',
          type: 'compare',
          left: { indicator: 'price', ticker: 'X', totalReturn: false },
          op: '>',
          right: { indicator: 'sma', ticker: 'X', length: 5, totalReturn: false },
        },
      ],
    });
    const D7 = day(7);
    const input = { X: bars([100, 100, 100, 100, 100, 100, 100, 110]) };
    const on = (days: number[]) => ({
      ...green,
      standIns: days.map((i) => ({ date: day(i), band: 1e-6 })),
    });
    const four = forwardDecision(long, D7, input, { X: on([4, 5, 6, 7]), X3: green });
    expect(four).toMatchObject({ dataStatus: 'yellow', allocation: 'Risk on' });
    const five = forwardDecision(long, D7, input, { X: on([3, 4, 5, 6, 7]), X3: green });
    expect(five).toMatchObject({ dataStatus: 'red', safeStateApplied: true });
    expect(five.reasons).toContain('X:decision_margin');
    // Older ones are outside the lookback: neither counted nor named (four are, yellow).
    const older = forwardDecision(long, D7, input, { X: on([0, 1, 2, 4, 5, 6, 7]), X3: green });
    expect(older).toMatchObject({ dataStatus: 'yellow', allocation: 'Risk on' });
    expect(older.reasons).toEqual([4, 5, 6].map((i) => `X:stand_in_lookback@${day(i)}`));
  });

  // In these the state changes on day 4, so an older stand-in is not carried by a state either.
  // A plain price against a level is refused by the schema (C18 (a)); here it tests the engine's
  // lookback and band reading on exact closes.
  const one = (signal: object) =>
    parsePlainAgainstLevel({ ...written, signals: [{ id: 'A', ...signal }] });
  const standInOn = (s: Strategy, input: Record<string, RawBar[]>, i: number) =>
    forwardDecision(s, day(4), input, {
      X: { ...green, standIns: [{ date: day(i), band: 1e-6 }] },
      X3: green,
    });

  it('the lookback is the bars the indicators read: price 1, SMA n, volatility n + 1', () => {
    // Volatility of 3 returns on day 4 reads the closes of days 1-4: calm on day 3, not on day 4.
    const vol = one({
      type: 'compare',
      left: { indicator: 'volatility', ticker: 'X', length: 3, totalReturn: false },
      op: '<',
      right: { threshold: 100 },
    });
    const calm = { X: bars([100, 100, 100, 100, 130]) };
    expect(standInOn(vol, calm, 1).reasons).toEqual([`X:stand_in_lookback@${day(1)}`]);
    expect(standInOn(vol, calm, 0)).toMatchObject({ dataStatus: 'green', reasons: [] });
    // Price alone reads the day only (off on day 3, on on day 4).
    const price = one({
      type: 'compare',
      left: { indicator: 'price', ticker: 'X' },
      op: '>',
      right: { threshold: 105 },
    });
    const up = { X: bars([100, 101, 100, 101, 110]) };
    expect(standInOn(price, up, 3)).toMatchObject({ dataStatus: 'green', reasons: [] });
    expect(standInOn(price, up, 4)).toMatchObject({ dataStatus: 'green' });
  });

  it('total return: an older stand-in on a day with a distribution counts at any age', () => {
    const tr = one({
      type: 'compare',
      left: { indicator: 'price', ticker: 'X', totalReturn: true },
      op: '>',
      right: { threshold: 1.1 },
    });
    // The index: 1 on day 0, 1.01 from day 1 (a distribution of 1), 1.212 on day 4.
    const input = {
      X: bars([100, 100, 100, 100, 120]).map((b, i) => (i === 1 ? { ...b, divCash: 1 } : b)),
    };
    expect(standInOn(tr, input, 1).reasons).toEqual([`X:stand_in_lookback@${day(1)}`]);
    expect(standInOn(tr, input, 2)).toMatchObject({ dataStatus: 'green', reasons: [] });
  });

  it('a state a tolerance band carries keeps an older stand-in in the margin test', () => {
    // Price > 100 with a 3% band (on above 103, off below 97, else kept), off before. Day 2 is a
    // stand-in at 103.05, band 0.1%: its low corner (102.95) keeps it off, so day 2 is red. The
    // engine's state on day 2 is on; day 3's 102 is inside the band, so on is carried from day 2,
    // whose stand-in is outside day 3's 1-bar window. With day 2's low corner day 3 is off.
    const band = one({
      type: 'compare',
      left: { indicator: 'price', ticker: 'X' },
      op: '>',
      right: { threshold: 100 },
      tolerancePct: 3,
    });
    const input = { X: bars([95, 95, 103.05, 102, 90]) };
    const health = { X: { ...green, standIns: [{ date: day(2), band: 0.001 }] }, X3: green };
    const onE = forwardDecision(band, day(2), input, health);
    expect(onE).toMatchObject({ dataStatus: 'red', safeStateApplied: true });
    expect(onE.signals).toEqual({ A: true });
    const next = forwardDecision(band, day(3), input, health);
    expect(next).toMatchObject({ dataStatus: 'red', safeStateApplied: true });
    expect(next.reasons).toEqual([`X:stand_in_lookback@${day(2)}`, 'X:decision_margin']);
    expect(next.signals).toEqual({ A: true });
    // Day 4's 90 leaves the band (off whatever came before): the stand-in no longer counts.
    const after = forwardDecision(band, day(4), input, health);
    expect(after).toMatchObject({ dataStatus: 'green', allocation: 'Calm', reasons: [] });
  });

  it('the margin test on a points band: a stand-in that could reach inside the band is red', () => {
    // Return(1) > 0 with t 2: under the current model a points band (on above 2, off below -2,
    // else kept; requirements 05 "Tolerance semantics"). Days 1-2 return 0 (off: a tie on the
    // first day, then kept); day 3's stand-in close 103 returns 3, on.
    const pts = one({
      type: 'compare',
      left: { indicator: 'return', ticker: 'X', length: 1, totalReturn: false },
      op: '>',
      right: { threshold: 0 },
      tolerancePct: 2,
    });
    expect(pts.model.bands).toBe('points');
    const input = { X: bars([100, 100, 100, 103]) };
    const health = (band: number) => ({
      X: {
        ...green,
        status: 'yellow' as const,
        reasons: ['stand_in@s'],
        standIns: [{ date: D, band }],
      },
      X3: green,
    });
    // A 1% stand-in band: the low corner 101.97 returns 1.97, inside the band, so off is kept.
    const close = forwardDecision(pts, D, input, health(0.01));
    expect(close).toMatchObject({ dataStatus: 'red', safeStateApplied: true });
    expect(close.reasons).toContain('X:decision_margin');
    // A 0.5% band: the corners return 2.485 to 3.515, every one above 2: the normal decision.
    const far = forwardDecision(pts, D, input, health(0.005));
    expect(far).toMatchObject({ dataStatus: 'yellow', allocation: 'Risk on' });
    expect(far.signals).toEqual({ A: true });
    // The legacy model's relative band around a reference of 0 has no width: 1.97 > 0 is on
    // whatever came before, so the same 1% stand-in cannot flip it.
    const legacy = forwardDecision({ ...pts, model: LEGACY_MODEL }, D, input, health(0.01));
    expect(legacy).toMatchObject({ dataStatus: 'yellow', allocation: 'Risk on' });
  });

  it('red when the day cannot be evaluated (no bar that day)', () => {
    const d = forwardDecision(
      strategy,
      day(4),
      { X: bars([100, 100, 100, 110]) },
      { X: green, X3: green },
    );
    expect(d).toMatchObject({ safeStateApplied: true, reasons: ['no_decision'] });
  });
});
