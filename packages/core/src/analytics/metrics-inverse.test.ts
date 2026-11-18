// The inverse guard in metrics' leverage reader. The ticker parser refuses L <= 0 today, so the
// guard is reached only by mocking the parser (a file of its own: vi.mock applies file-wide).
import { describe, expect, it, vi } from 'vitest';
import { metrics } from './metrics';

vi.mock('../strategy/ticker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../strategy/ticker')>();
  return {
    ...actual,
    parseTicker: (ticker: string) =>
      ticker === 'SH?L=-1'
        ? { base: 'SH', leverage: -1, expensePct: 0 }
        : actual.parseTicker(ticker),
  };
});

describe('average exposure with an inverse ticker', () => {
  it('is no value (holdingsMissing) while metrics do not build inverse exposure', () => {
    const points = [
      { date: '2024-01-01', equity: 1, traded: true, weights: { 'SH?L=-1': 1 } },
      { date: '2024-01-02', equity: 1.01, traded: false, weights: { 'SH?L=-1': 1 } },
      { date: '2024-01-03', equity: 1.02, traded: false, weights: { 'SH?L=-1': 1 } },
    ];
    const m = metrics({ currency: 'USD', points }).averageExposure;
    expect(m.ok).toBe(false);
    expect(m.ok ? 'value' : m.reason).toBe('holdingsMissing');
  });
});
