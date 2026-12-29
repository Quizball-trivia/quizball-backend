import { describe, expect, it, vi } from 'vitest';
import { createReadOnlyHealer } from '../../src/db/read-only-heal.js';

const stuck = Object.assign(new Error('read-only'), { code: '25006' });
const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup(resetOne: () => Promise<boolean>) {
  let clock = 0;
  const deps = { resetOne: vi.fn(resetOne), onHealed: vi.fn(), onFailed: vi.fn(), now: () => clock };
  return { deps, heal: createReadOnlyHealer(deps), tick: (ms: number) => { clock += ms; } };
}

describe('read-only connection repair', () => {
  it('ignores every other error', async () => {
    const { deps, heal } = setup(async () => true);
    heal(new Error('boom'));
    heal(Object.assign(new Error('unique'), { code: '23505' }));
    await settle();
    expect(deps.resetOne).not.toHaveBeenCalled();
  });

  it('runs one repair at a time, at most once a second, and reports what it repaired', async () => {
    let first = true;
    const { deps, heal, tick } = setup(async () => { const was = first; first = false; return was; });
    heal(stuck);
    heal(stuck);
    await settle();
    expect(deps.resetOne).toHaveBeenCalledTimes(12);
    expect(deps.onHealed.mock.calls).toEqual([[1]]);
    heal(stuck);
    expect(deps.resetOne).toHaveBeenCalledTimes(12);
    tick(1_000);
    heal(stuck);
    await settle();
    expect(deps.resetOne).toHaveBeenCalledTimes(24);
    expect(deps.onHealed).toHaveBeenCalledTimes(1);
  });

  it('survives a failed repair and can run again', async () => {
    const { deps, heal, tick } = setup(async () => { throw new Error('pool busy'); });
    heal(stuck);
    await settle();
    expect(deps.onFailed).toHaveBeenCalledTimes(1);
    tick(1_000);
    heal(stuck);
    expect(deps.resetOne).toHaveBeenCalledTimes(24);
  });
});
