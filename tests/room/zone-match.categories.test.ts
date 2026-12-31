import { beforeEach, describe, expect, it, vi } from 'vitest';

// The pool is the database's: here an invented one that can be made to fail.
const db = vi.hoisted(() => ({ fail: false, failOnce: false, reads: 0, ids: 12, cups: 0, numbersOnly: false, own: [] as Array<{ id: string; only: string; open: boolean; questions?: number }> }));
vi.mock('../../src/db/index.js', () => ({
  sql: async (strings: TemplateStringsArray) => {
    db.reads += 1;
    if (db.fail) throw new Error('connection lost');
    if (db.failOnce) { db.failOnce = false; throw new Error('connection lost'); }
    const query = strings.join('?');
    const ids = Array.from({ length: db.ids }, (_, i) => `moon${i}`);
    if (query.includes('FROM categories')) return ids.map((id, i) => ({ id, slug: i === 0 && db.cups > 0 ? 'world-cup' : i < db.cups ? `world-cup-moon-${i}` : id }));
    return query.includes("ARRAY['mcq']")
      ? [...ids.map((id) => ({ id, category: { id, name: { en: id } }, questions: 40, only: null, open: true })), ...db.own.map((o) => ({ category: { id: o.id, name: { en: o.id } }, questions: 40, ...o }))]
      : [...db.own.map(({ id }) => ({ id, n: 20 })), ...ids.map((id) => ({ id, n: 20 })), ...(db.numbersOnly ? [{ id: 'krill', n: 12 }] : [])];
  },
}));
vi.mock('../../src/modules/room/room.category-stats.js', () => ({ categoryStatsRepo: { globalAccuracy: async () => new Map() } }));

const { onZoneCategoriesChanged, zoneCategoryCatalog } = await import('../../src/modules/room/games/zone-match/zone-match.categories.js');

describe('Kick Off category catalog', () => {
  beforeEach(() => {
    db.fail = false;
    db.failOnce = false;
    db.reads = 0;
    db.ids = 12;
    db.cups = 0;
    db.numbersOnly = false;
    db.own = [];
    zoneCategoryCatalog.forget();
  });

  it('serves the last catalog read when a read fails, and reads again next time', async () => {
    expect((await zoneCategoryCatalog.get()).dealable).toHaveLength(12);
    expect((await zoneCategoryCatalog.read()).oldSince).toBeNull();
    zoneCategoryCatalog.forget();
    db.fail = true;
    const stale = await zoneCategoryCatalog.get();
    expect([stale.ready, stale.dealable?.length]).toEqual([true, 12]);
    const before = db.reads;
    await zoneCategoryCatalog.get();
    expect(db.reads).toBeGreaterThan(before);
    const old = await zoneCategoryCatalog.read();
    expect(old.oldSince).toBeLessThanOrEqual(Date.now());
    db.fail = false;
    expect((await zoneCategoryCatalog.read()).oldSince).toBeNull();
    // Somebody else's good read since says nothing about the one held.
    expect(old.oldSince).not.toBeNull();
  });

  it('reads once more when a replica with no catalog yet fails its first read', async () => {
    vi.resetModules();
    const fresh = (await import('../../src/modules/room/games/zone-match/zone-match.categories.js')).zoneCategoryCatalog;
    db.failOnce = true;
    expect((await fresh.get()).dealable).toHaveLength(12);
  });

  it('does not keep a read begun before a change as the catalog after it', async () => {
    db.ids = 12;
    const before = zoneCategoryCatalog.get();
    zoneCategoryCatalog.forget();
    db.ids = 13;
    await before;
    expect((await zoneCategoryCatalog.get()).dealable).toHaveLength(13);
  });

  it('keeps what only one country sees apart from what everybody is offered, and only while it is open and has enough', async () => {
    db.ids = 11;
    db.own = [{ id: 'krill', only: 'tr', open: true }, { id: 'shut', only: 'tr', open: false }, { id: 'nobody', only: '', open: true }, { id: 'thin', only: 'ge', open: true, questions: 29 }];
    const c = await zoneCategoryCatalog.get();
    expect(c.own!.map((x) => [x.id, x.market])).toEqual([['krill', 'tr']]);
    expect([c.categories, c.dealable!].map((l) => l.length)).toEqual([11, 11]);
    // Eleven for everybody are too few, however many some country has besides.
    expect(c.ready).toBe(false);
    // What is short of it is told apart too: the list for everybody is public.
    expect([c.filling, c.ownFilling!.map((x) => x.id)]).toEqual([[], ['thin']]);
  });

  it('a change of who sees a category is read at the next match here, and told to the other servers', async () => {
    await zoneCategoryCatalog.get();
    const before = db.reads;
    let told = 0;
    onZoneCategoriesChanged(() => { told += 1; if (told > 1) throw new Error('no connection'); });
    zoneCategoryCatalog.changed();
    await zoneCategoryCatalog.get();
    expect(db.reads).toBeGreaterThan(before);
    // One that cannot be told costs nobody the change.
    zoneCategoryCatalog.changed();
    expect(told).toBe(2);
    onZoneCategoriesChanged(() => undefined);
  });

  it('says which categories still fill up, also one that has only number questions', async () => {
    db.numbersOnly = true;
    const { categories, filling } = await zoneCategoryCatalog.get();
    expect(categories).toHaveLength(12);
    expect(filling).toEqual([{ id: 'krill', questions: 0, numbers: 12 }]);
  });

  it('joins the World Cup categories, but never when that would leave too few to deal a match', async () => {
    db.ids = 40;
    db.cups = 20;
    const catalog = await zoneCategoryCatalog.get();
    expect(catalog.merged).toEqual({ into: 'moon0', ids: Array.from({ length: 20 }, (_, i) => `moon${i}`) });
    expect([catalog.ready, catalog.choosable]).toEqual([true, true]);
    zoneCategoryCatalog.forget();
    db.ids = 30; // 20 of the World Cup and 10 others
    const small = await zoneCategoryCatalog.get();
    expect(small.merged).toBeNull();
    expect([small.ready, small.choosable]).toEqual([true, true]);
  });
});
