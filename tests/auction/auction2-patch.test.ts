import { describe, expect, it } from 'vitest';
import { diffState } from '../../src/modules/auction/v2/auction2.patch.js';

describe('auction 2.0 state patches', () => {
  it('says nothing about what stayed the same', () => {
    const state = { a: 1, list: [{ b: 1 }, { b: 2 }], none: null };
    expect(diffState(state, structuredClone(state))).toEqual([]);
  });

  it('names a changed value, a new one and one that is gone', () => {
    expect(diffState({ kept: 1, changed: { to: 'x', same: 1 }, gone: 1 }, { kept: 1, changed: { to: null, same: 1 }, added: [1] })).toEqual([
      { path: ['gone'] }, { path: ['changed', 'to'], value: null }, { path: ['added'], value: [1] },
    ]);
  });

  it('treats a key set to undefined as one that is not there, as JSON does', () => {
    expect(diffState({ a: undefined, b: 1 }, { b: undefined, a: undefined })).toEqual([{ path: ['b'] }]);
  });

  it('adds to a list that grew, and sends one that shrank whole', () => {
    expect(diffState({ bids: [{ amount: 1 }] }, { bids: [{ amount: 1 }, { amount: 2 }] })).toEqual([{ path: ['bids', 1], value: { amount: 2 } }]);
    expect(diffState({ bids: [1, 2] }, { bids: [2] })).toEqual([{ path: ['bids'], value: [2] }]);
  });

  it('replaces a value whose kind changed', () => {
    expect(diffState({ lot: null, x: [1] }, { lot: { id: 'l' }, x: { 0: 1 } })).toEqual([{ path: ['lot'], value: { id: 'l' } }, { path: ['x'], value: { 0: 1 } }]);
  });
});
