// The inverse guard in metrics' leverage reader: the ticker grammar reads L < 0 (the `testfol`
// model computes inverse funds, requirements 05), but an inverse ticker's exposure has no value
// (`holdingsMissing`), since whether it counts L or |L| is not defined yet (docs/analytics.md).
import { describe, expect, it } from 'vitest';
import { metrics } from './metrics';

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
