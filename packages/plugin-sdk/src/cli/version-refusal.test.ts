import { CURRENT_MODEL } from '@saku/core';
import { describe, expect, it } from 'vitest';
import { refusalNote } from './version-refusal';

const strategy = (ticker: string) => ({
  name: 'S',
  account: 'taxable',
  safeState: { holdings: [{ ticker: 'CASH_USD', weight: 100 }] },
  evaluation: { frequency: 'daily' },
  signals: [],
  allocations: [{ name: 'In', holdings: [{ ticker, weight: 100 }] }],
});

describe('refusalNote', () => {
  it('is undefined for a version the current schema parses', () => {
    expect(
      refusalNote({ canonicalJson: JSON.stringify({ strategy: strategy('SPY') }), modelKeys: 0 }),
    ).toBe(undefined);
  });

  it('names the first issue path and message for a refused version', () => {
    const note = refusalNote({
      canonicalJson: JSON.stringify({ strategy: strategy('X?L=') }),
      modelKeys: 0,
    });
    expect(note).toMatch(
      /^ {2}REFUSED by the current schema: allocations\.0\.holdings\.0\.ticker: /,
    );
  });

  it('refuses unreadable JSON and a missing strategy', () => {
    expect(refusalNote({ canonicalJson: '{', modelKeys: 0 })).toMatch(
      /REFUSED by the current schema: /,
    );
    expect(refusalNote({ canonicalJson: '{}', modelKeys: 0 })).toMatch(
      /REFUSED by the current schema: /,
    );
  });

  // docs/indicators.md "Version freeze", *No `model`*: model_keys 1 with no model is refused, never
  // read as the legacy or current model; with its model it reads.
  it('refuses a version with model_keys 1 and no model; reads it with its model', () => {
    const text = (model?: object) => JSON.stringify({ strategy: { ...strategy('SPY'), model } });
    expect(refusalNote({ canonicalJson: text(), modelKeys: 1 })).toMatch(
      /^ {2}REFUSED by the current schema: model: no model is stored, but model_keys is 1/,
    );
    expect(refusalNote({ canonicalJson: text(CURRENT_MODEL), modelKeys: 1 })).toBeUndefined();
    expect(refusalNote({ canonicalJson: text(CURRENT_MODEL), modelKeys: 0 })).toMatch(
      /REFUSED by the current schema: model\.bands: "bands" was added in key set 1/,
    );
  });
});
