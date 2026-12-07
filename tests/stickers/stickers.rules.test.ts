import { describe, expect, it } from 'vitest';
import {
  DROPS_PER_DAY, DROP_PITY, EXTRA_ONE_IN, PACK_SIZE, SWAP_COST, drawPack, drawSingle, roadPackLevels, rollDrop, sparesOf, spendSpares, tierPackTiers,
  type StickerDef,
} from '../../src/modules/stickers/stickers.rules.js';

const ALBUM: StickerDef[] = [
  ...Array.from({ length: 96 }, (_, i) => ({ id: `b${i}`, finish: 'base' as const })),
  ...Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, finish: 'shiny' as const })),
];
const EXTRAS: StickerDef[] = Array.from({ length: 12 }, (_, i) => ({ id: `x${i}`, finish: 'extra' as const }));

function seeded(seed: number) {
  let a = seed;
  return () => {
    a = (a * 1664525 + 1013904223) % 4294967296;
    return a / 4294967296;
  };
}

describe('drawPack', () => {
  it('gives PACK_SIZE different album stickers', () => {
    for (let s = 1; s < 200; s++) {
      const ids = drawPack(ALBUM, EXTRAS, new Map(), seeded(s)).filter((id) => !id.startsWith('x'));
      expect(ids).toHaveLength(PACK_SIZE);
      expect(new Set(ids).size).toBe(PACK_SIZE);
    }
  });

  it('promises nothing new: the last missing sticker turns up only by chance (owner 12-06, hard album)', () => {
    const owned = new Map(ALBUM.slice(0, 107).map((d) => [d.id, 3]));
    let hits = 0;
    for (let s = 1; s <= 400; s++) if (drawPack(ALBUM, EXTRAS, owned, seeded(s)).includes(ALBUM[107]!.id)) hits++;
    expect(hits).toBeGreaterThan(0);
    expect(hits).toBeLessThan(100);
  });

  it('adds an Extra about one pack in EXTRA_ONE_IN, never one already held', () => {
    const owned = new Map([['x0', 1]]);
    let extras = 0;
    for (let s = 1; s <= 5000; s++) {
      const ids = drawPack(ALBUM, EXTRAS, owned, seeded(s * 31));
      const x = ids.filter((id) => id.startsWith('x'));
      expect(x).not.toContain('x0');
      extras += x.length;
    }
    expect(extras / 5000).toBeGreaterThan(0.6 / EXTRA_ONE_IN);
    expect(extras / 5000).toBeLessThan(1.6 / EXTRA_ONE_IN);
  });
});

describe('rollDrop', () => {
  it('never drops on a loss and resets the run', () => {
    const r = rollDrop({ dry: 3, run: 4, dropsToday: 0 }, false, 0);
    expect(r).toEqual({ dropped: false, next: { dry: 3, run: 0, dropsToday: 0 } });
  });

  it('drops for sure after DROP_PITY dry wins', () => {
    expect(rollDrop({ dry: DROP_PITY - 1, run: 0, dropsToday: 0 }, true, 0.99).dropped).toBe(true);
  });

  it('stops at DROPS_PER_DAY', () => {
    expect(rollDrop({ dry: DROP_PITY, run: 5, dropsToday: DROPS_PER_DAY }, true, 0).dropped).toBe(false);
  });

  it('a run of wins raises the chance', () => {
    expect(rollDrop({ dry: 0, run: 0, dropsToday: 0 }, true, 0.1).dropped).toBe(false);
    expect(rollDrop({ dry: 0, run: 2, dropsToday: 0 }, true, 0.1).dropped).toBe(true);
  });
});

describe('earned packs', () => {
  it('Road: level 2 and every second level after it', () => {
    expect(roadPackLevels(1)).toEqual([]);
    expect(roadPackLevels(7)).toEqual([2, 4, 6]);
  });

  it('rank: only tiers climbed above placement', () => {
    expect(tierPackTiers(null, 6)).toEqual([]);
    expect(tierPackTiers(3, 3)).toEqual([]);
    expect(tierPackTiers(3, 6)).toEqual([4, 5, 6]);
  });
});

describe('swaps', () => {
  it('spends the most-copied spares first and only spares', () => {
    const owned = new Map([['b0', 5], ['b1', 3], ['b2', 1]]);
    expect(sparesOf(ALBUM, owned)).toBe(6);
    expect(spendSpares(ALBUM, owned, SWAP_COST.base)).toBeNull();
    const taken = spendSpares(ALBUM, new Map([['b0', 6], ['b1', 3], ['b2', 1]]), SWAP_COST.base)!;
    expect(Object.fromEntries(taken)).toEqual({ b0: 5, b1: 2 });
  });

  it('a loose sticker leans toward missing ones', () => {
    const owned = new Map(ALBUM.slice(0, 54).map((d) => [d.id, 1]));
    let missing = 0;
    for (let s = 1; s <= 4000; s++) if (!owned.has(drawSingle(ALBUM, owned, seeded(s * 7)))) missing++;
    expect(missing / 4000).toBeGreaterThan(0.6);
  });
});

describe('advertised weights', () => {
  it('a shiny is a third as likely as a normal card (one roll decides between one of each)', async () => {
    const { drawSingle, SHINY_WEIGHT } = await import('../../src/modules/stickers/stickers.rules.js');
    const pool = [{ id: 'a', finish: 'base' as const }, { id: 's', finish: 'shiny' as const }];
    const owned = new Map([['a', 1], ['s', 1]]);
    const edge = 1 / (1 + SHINY_WEIGHT);
    expect(drawSingle(pool, owned, () => edge - 0.01)).toBe('a');
    expect(drawSingle(pool, owned, () => edge + 0.01)).toBe('s');
    expect(drawSingle(pool, owned, () => 0.6)).toBe('a');
  });
});
