import { describe, expect, it } from 'vitest';
import '../setup.js';

const { drawOnPaper, lastsFor, pickCountry } = await import('../../src/modules/harness/harness.country-boards.js');
let fresh = 0;
const six = (...clues: string[]) => [...clues, ...Array.from({ length: 6 - clues.length }, () => `zorq ${fresh += 1}`)];

describe('how long a country’s Tic Tac Toe boards last', () => {
  it('as long as at least every second day has one: between them the world’s stands', () => {
    expect(lastsFor([])).toBe(0);
    expect(lastsFor([false, false, true])).toBe(0);
    expect(lastsFor([true, true, false, true, false, false, false, false])).toBe(6);
    expect(lastsFor(Array.from({ length: 60 }, (_, i) => i % 3 !== 2))).toBe(60);
  });

  it('draws the days on paper as they are drawn for real', async () => {
    const left = Array.from({ length: 10 }, () => ({ clues: six() }));
    const own = await drawOnPaper({ left, room: 4, shown: [{ day: '2027-02-02', clues: six() }], closed: new Set(['2027-02-03']) }, '2027-02-01', 8);
    // The first stands already, the second was taken out, and then there is room for four.
    expect(own).toEqual([true, false, true, true, true, true, false, false]);
    // One clue on every board: two days running, then the world's.
    expect(await drawOnPaper({ left: Array.from({ length: 9 }, () => ({ clues: six('A') })), room: 9, shown: [], closed: new Set() }, '2027-02-01', 6)).toEqual([true, true, false, true, true, false]);
  });

  it('orders for the emptiest that is short and not resting', () => {
    const line = (market: string, days: number, own = days) => ({ market, theme: 'x', days, own });
    expect(pickCountry([line('tr', 20), line('ge', 12), line('it', 60)], 30, new Set())?.market).toBe('ge');
    expect(pickCountry([line('tr', 20), line('ge', 12), line('it', 60)], 30, new Set(['ge']))?.market).toBe('tr');
    expect(pickCountry([line('it', 30)], 30, new Set())).toBeUndefined();
  });
});
