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
    // Its key-set-1 model (the current one without omittedTotalReturn) reads; the current model
    // holds omittedTotalReturn, a key-set-2 key such a version could not store.
    const { omittedTotalReturn: _key, ...set1 } = CURRENT_MODEL;
    expect(refusalNote({ canonicalJson: text(set1), modelKeys: 1 })).toBeUndefined();
    expect(refusalNote({ canonicalJson: text(CURRENT_MODEL), modelKeys: 1 })).toMatch(
      /REFUSED by the current schema: model\.omittedTotalReturn: "omittedTotalReturn" was added in key set 2/,
    );
    expect(refusalNote({ canonicalJson: text(CURRENT_MODEL), modelKeys: 0 })).toMatch(
      /REFUSED by the current schema: model\.bands: "bands" was added in key set 1/,
    );
  });

  // Key set 2 (totalreturn-default): the current model reads; a model lacking its key does not.
  it('reads a model_keys 2 version with the current model; refuses one lacking a key', () => {
    const text = (model?: object) => JSON.stringify({ strategy: { ...strategy('SPY'), model } });
    expect(refusalNote({ canonicalJson: text(CURRENT_MODEL), modelKeys: 2 })).toBeUndefined();
    const { omittedTotalReturn: _key, ...set1 } = CURRENT_MODEL;
    expect(refusalNote({ canonicalJson: text(set1), modelKeys: 2 })).toMatch(
      /^ {2}REFUSED by the current schema: model\.omittedTotalReturn: /,
    );
  });
});
