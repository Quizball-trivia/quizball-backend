import { beforeEach, describe, expect, it, vi } from 'vitest';

// The pool is the database's: here an invented one that can be made to fail.
const db = vi.hoisted(() => ({ fail: false, failOnce: false, reads: 0, ids: 12 }));
vi.mock('../../src/db/index.js', () => ({
  sql: async (strings: TemplateStringsArray) => {
    db.reads += 1;
    if (db.fail) throw new Error('connection lost');
    if (db.failOnce) { db.failOnce = false; throw new Error('connection lost'); }
    const query = strings.join('?');
    const ids = Array.from({ length: db.ids }, (_, i) => `moon${i}`);
    return query.includes("ARRAY['mcq']")
      ? ids.map((id) => ({ id, category: { id, name: { en: id } }, questions: 40 }))
      : ids.map((id) => ({ id, n: 20 }));
  },
}));
vi.mock('../../src/modules/room/room.category-stats.js', () => ({ categoryStatsRepo: { globalAccuracy: async () => new Map() } }));

const { zoneCategoryCatalog } = await import('../../src/modules/room/games/zone-match/zone-match.categories.js');

describe('Kick Off category catalog', () => {
  beforeEach(() => {
    db.fail = false;
    db.failOnce = false;
    db.reads = 0;
    db.ids = 12;
    zoneCategoryCatalog.forget();
  });

  it('serves the last catalog read when a read fails, and reads again next time', async () => {
    expect((await zoneCategoryCatalog.get()).dealable).toHaveLength(12);
    zoneCategoryCatalog.forget();
    db.fail = true;
    const stale = await zoneCategoryCatalog.get();
    expect([stale.ready, stale.dealable?.length]).toEqual([true, 12]);
    const before = db.reads;
    await zoneCategoryCatalog.get();
    expect(db.reads).toBeGreaterThan(before);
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
});
