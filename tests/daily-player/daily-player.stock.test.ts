import { describe, expect, it } from 'vitest';
import '../setup.js';

const { memoryStock, tryDeals } = await import('../../src/modules/daily-player/players/stock.js');
const { randomOf } = await import('../../src/modules/daily-player/daily-player.sheet.js');
type StockItem = import('../../src/modules/daily-player/players/stock.js').StockItem;
type DealGame = import('../../src/modules/daily-player/players/stock.js').DealGame;

const item = (n: number, difficulty: string, over: Partial<StockItem> & { inside?: string } = {}): StockItem =>
  ({ item_id: `m-${n}`, difficulty, tags: [], seen_at: null, payload: { id: `m-${n}`, difficulty: over.inside ?? difficulty, category: { id: `c${n % 2}` } }, ...over });
/** A game that wants two easy pieces and one hard one, and passes over a piece whose own label differs. */
const game = (deal?: DealGame['engine']['deal']): DealGame => ({
  game: 'dato_falso', seats: 2, options: [null],
  engine: { deal: deal ?? (async (pick: (w: Record<string, number>) => Promise<StockItem[]>) => {
    const good = (await pick({ easy: 3, hard: 2 })).filter((i) => (i.payload as { difficulty: string }).difficulty === i.difficulty);
    const easy = good.filter((i) => i.difficulty === 'easy').slice(0, 2);
    const hard = good.filter((i) => i.difficulty === 'hard').slice(0, 1);
    return easy.length < 2 || hard.length < 1 ? null : { itemIds: [...easy, ...hard].map((i) => i.item_id), content: {} };
  }) } as never,
});

describe('what an online game can really deal', () => {
  it('deals everything when nothing is wrong', async () => {
    const stock = [...[1, 2, 3, 4, 5].map((n) => item(n, 'easy')), ...[6, 7, 8].map((n) => item(n, 'hard'))];
    expect(await tryDeals(game(), stock, randomOf('a'), undefined, { tries: 100 })).toMatchObject({ items: 8, dealable: 8, untried: 0, tries: 100, failed: 0, never: [] });
  });

  it('finds the pieces a deal passes over without a word, and the matches that cannot start', async () => {
    const stock = [...[1, 2, 3].map((n) => item(n, 'easy')), ...[4, 5].map((n) => item(n, 'easy', { inside: 'hard' })), ...[6, 7, 8].map((n) => item(n, 'hard'))];
    const trial = await tryDeals(game(), stock, randomOf('b'), undefined, { tries: 200 });
    expect(trial.never.map((i) => i.item_id).sort()).toEqual(['m-4', 'm-5']);
    expect(trial.dealable).toBe(6);
    expect(trial.failed).toBeGreaterThan(20);
    expect(Object.values(trial.byLanguage).reduce((a, b) => a + b, 0)).toBe(trial.failed);
  });

  it('finds a piece under a label no match ever asks for', async () => {
    const stock = [...[1, 2, 3].map((n) => item(n, 'easy')), item(6, 'hard'), item(9, 'expert')];
    expect((await tryDeals(game(), stock, randomOf('c'), undefined, { tries: 50 })).never.map((i) => i.item_id)).toEqual(['m-9']);
  });

  it('counts what the rules leave out on purpose apart', async () => {
    const stock = [...[1, 2, 3].map((n) => item(n, 'easy')), item(6, 'hard'), item(7, 'hard', { inside: 'too long' })];
    const trial = await tryDeals({ ...game(), leavesOut: (p) => p.difficulty === 'too long' }, stock, randomOf('d'), undefined, { tries: 50 });
    expect([trial.onPurpose, trial.never.length, trial.dealable]).toEqual([1, 0, 4]);
  });

  it('picks as the database does: by label, tag, language and a share for each category', async () => {
    const stock = [item(1, 'easy', { tags: ['aud:es'] }), item(2, 'easy', { tags: ['aud:all'] }), item(3, 'easy', { tags: ['face'] }), item(4, 'easy'), item(5, 'hard')];
    const { pick } = memoryStock(stock, randomOf('e'));
    const ids = async (...args: Parameters<ReturnType<typeof pick>>) => (await pick()(...args)).map((i) => i.item_id).sort();
    expect(await ids({ easy: 9 })).toEqual(['m-1', 'm-2', 'm-3', 'm-4']);
    expect(await ids({ easy: 9 }, 'face')).toEqual(['m-3']);
    expect(await ids({ easy: 9 }, undefined, { audience: ['aud:de'] })).toEqual(['m-2', 'm-3', 'm-4']);
    expect(await ids({ easy: 1 }, undefined, { categories: ['c0', 'c1'] })).toHaveLength(2);
    expect((await pick(stock[3]!)({ easy: 1 })).map((i) => i.item_id)).toEqual(['m-4']);
  });
});
