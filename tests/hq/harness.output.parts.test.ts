import { describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { partsKeeper } from '../../src/modules/harness/harness.output.parts.js';

const HOUR = 3_600_000;
const make = () => { let t = 1_000_000; const keeper = partsKeeper({ eachMs: 15_000, allMs: 45_000, now: () => t }); return { keeper, pass: (ms: number) => { t += ms; }, at: () => new Date(t).toISOString() }; };
const fails = async () => { throw new Error('canceling statement due to statement timeout'); };

describe('parts that stand alone', () => {
  it('gives the last good answer of the same day with its time, and nothing when there is none', async () => {
    const { keeper, pass, at } = make();
    const first = at();
    expect((await keeper.look('mon').read('moon', 'the moon', async () => 7))?.value).toBe(7);
    pass(HOUR);
    const look = keeper.look('mon');
    expect(await look.read('moon', 'the moon', fails)).toEqual({ value: 7, at: new Date(first) });
    expect(await look.read('sun', 'the sun', fails)).toBeUndefined();
    expect(look.notRead).toEqual([{ key: 'moon', name: 'the moon', at: first }, { key: 'sun', name: 'the sun', at: null }]);
    expect(await keeper.look('tue').read('moon', 'the moon', fails)).toBeUndefined();
    pass(6 * HOUR);
    expect(await keeper.look('mon').read('moon', 'the moon', fails)).toBeUndefined();
  });

  it('an answer that is nothing is an answer', async () => {
    const { keeper } = make();
    const look = keeper.look('mon');
    expect((await look.read('moon', 'the moon', async () => null))?.value).toBeNull();
    expect(look.notRead).toEqual([]);
  });

  it('gives each its time, all together no more than the page may take, and does not begin what cannot end', async () => {
    const { keeper, pass } = make();
    const look = keeper.look('mon');
    const given: number[] = [];
    const slow = (ms: number) => async (may: number) => { given.push(may); pass(ms); return ms; };
    for (const [k, ms] of [['a', 15_000], ['b', 15_000], ['c', 10_000], ['d', 4_800]] as const) await look.read(k, k, slow(ms));
    const never = vi.fn(async () => 1);
    expect(await look.read('e', 'e', never)).toBeUndefined();
    expect([given, never.mock.calls.length, look.notRead.map((p) => p.key)]).toEqual([[15_000, 15_000, 15_000, 5_000], 0, ['e']]);
  });

  it('reads the slow ones again only when they are old, and forgets what was asked for before it was cleared', async () => {
    const { keeper, pass } = make();
    const read = vi.fn(async () => 1);
    for (const wait of [0, HOUR, HOUR]) { pass(wait); await keeper.look('mon').read('moon', 'the moon', read, { freshMs: 2 * HOUR }); }
    expect(read).toHaveBeenCalledTimes(2);
    let end!: (n: number) => void;
    const late = keeper.look('mon').read('late', 'late', () => new Promise<number>((r) => { end = r; }));
    keeper.clear(); end(5);
    expect((await late)?.value).toBe(5);
    expect(await keeper.look('mon').read('late', 'late', fails)).toBeUndefined();
  });

  it('waits for none longer than its time, also when the read keeps to no limit, and what comes later counts for nothing', async () => {
    const keeper = partsKeeper({ eachMs: 520, allMs: 5_000 });
    let end!: (n: number) => void;
    const look = keeper.look('mon');
    const began = performance.now();
    expect(await look.read('moon', 'the moon', () => new Promise<number>((r) => { end = r; }))).toBeUndefined();
    expect(performance.now() - began).toBeGreaterThan(500);
    expect(look.notRead).toEqual([{ key: 'moon', name: 'the moon', at: null }]);
    end(7);
    await new Promise((r) => setImmediate(r));
    expect(await keeper.look('mon').read('moon', 'the moon', fails)).toBeUndefined();
    // One that fails after it was given up is nobody's error.
    let no!: (e: Error) => void;
    await keeper.look('mon').read('sun', 'the sun', () => new Promise<number>((_, r) => { no = r; }));
    no(new Error('late'));
    await new Promise((r) => setImmediate(r));
  });

  it('says when an answer out of a cache was really counted', async () => {
    const { keeper, pass, at } = make();
    const counted = Date.parse(at());
    pass(60_000);
    const from = { countedAt: (v: { at: number }) => v.at };
    expect((await keeper.look('mon').read('moon', 'the moon', async () => ({ at: counted }), from))?.at.getTime()).toBe(counted);
    const look = keeper.look('mon');
    await look.read('moon', 'the moon', fails, from);
    expect(look.notRead[0]!.at).toBe(new Date(counted).toISOString());
  });
});
