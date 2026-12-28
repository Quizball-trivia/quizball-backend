import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** Opt-in, real PostgreSQL with the market_mix migration applied: MARKET_MIX_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_mix */
const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  return { sql: connect(process.env.MARKET_MIX_TEST_DATABASE_URL ?? 'postgresql://localhost:1/unused', { max: 2 }) };
});
const { member, catalog, note } = vi.hoisted(() => ({ member: vi.fn(), catalog: { value: null as unknown }, note: vi.fn() }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/modules/hq/index.js', () => ({ hqService: { actingMember: member } }));
vi.mock('../../src/modules/harness/harness.repo.js', () => ({ harnessRepo: { categoryMarkets: async () => [{ category_id: moon, market: 'ar', market_only: false }], note } }));
vi.mock('../../src/modules/room/games/zone-match/zone-match.categories.js', () => ({ zoneCategoryCatalog: { get: async () => catalog.value, read: async () => ({ value: catalog.value, oldSince: null }) } }));

const url = process.env.MARKET_MIX_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { marketMix } = await import('../../src/modules/harness/harness.market-mix.js');

const moon = randomUUID();
const star = randomUUID();
const tester = { kind: 'human', status: 'active', name: 'Tester' };

describe.skipIf(!url)('what each country sees, stored', () => {
  beforeAll(async () => {
    // A schema-only copy has no markets but the ones this migration adds.
    await db.sql`INSERT INTO markets (code, name, countries) VALUES ('ge', 'Georgia', ARRAY['GE']), ('ar', 'Argentina', ARRAY['AR']) ON CONFLICT DO NOTHING`;
  });
  afterAll(async () => { await db.sql`DELETE FROM market_mix`; await db.sql.end(); });
  beforeEach(async () => {
    await db.sql`DELETE FROM market_mix`;
    member.mockReset().mockResolvedValue(tester);
    note.mockReset().mockResolvedValue(undefined);
    catalog.value = { categories: [{ id: moon, name: { en: 'Moon League' }, questions: 40 }, { id: star, name: { en: 'Star League' }, questions: 45 }], merged: null, ready: true, choosable: true };
  });

  it('starts with nothing set, and lists every market and everywhere else', async () => {
    const view = await marketMix.view();
    expect(view.set).toEqual([]);
    expect(view.markets.map((m) => m.code)).toEqual(expect.arrayContaining(['ge', 'ar', 'us', 'in', 'arab', 'latam', 'other']));
    expect(view.categories.find((c) => c.id === moon)?.home).toBe('ar');
  });

  it('stores a level, changes it, and normal is nothing stored', async () => {
    // More categories than a match offers: with fewer, even one that is never wanted fills a place.
    const known = catalog.value as { categories: object[] };
    known.categories.push(...Array.from({ length: 20 }, (_, i) => ({ id: randomUUID(), name: { en: `Comet League ${i}` }, questions: 40 })));
    expect((await marketMix.set({ market: 'ar', categoryIds: [moon, star], level: 'more' }, 'u')).set).toHaveLength(2);
    const view = await marketMix.set({ market: 'ar', categoryIds: [moon], level: 'never' }, 'u');
    expect(view.set.find((s) => s.categoryId === moon)).toMatchObject({ market: 'ar', level: 'never', by: 'Tester' });
    expect(view.chance.ar[moon]).toBe(0);
    await marketMix.set({ market: 'ar', categoryIds: [moon, star], level: 'normal' }, 'u');
    expect(await db.sql`SELECT 1 FROM market_mix`).toHaveLength(0);
    expect(note).toHaveBeenCalledTimes(3);
  });

  it('has the agents fill first what a country sees more of, not what one sees less of', async () => {
    await db.sql`INSERT INTO categories (id, slug, name, is_active) SELECT id::uuid, 'mix-' || left(id, 8), '{"en": "Moon"}', true FROM unnest(${[moon, star]}::text[]) id`;
    await marketMix.set({ market: 'ar', categoryIds: [moon], level: 'more' }, 'u');
    await marketMix.set({ market: 'ge', categoryIds: [star], level: 'less' }, 'u');
    const first = (await db.sql`SELECT harness.kick_off_first() AS id`).map((r) => r.id);
    await db.sql`DELETE FROM categories WHERE id = ANY(${[moon, star]}::uuid[])`;
    expect(first).toContain(moon);
    expect(first).not.toContain(star);
  });

  it('refuses an unknown market or category, and anyone who is not an active person of the team', async () => {
    await expect(marketMix.set({ market: 'zz', categoryIds: [moon], level: 'more' }, 'u')).rejects.toThrow('Unknown market');
    await expect(marketMix.set({ market: 'ar', categoryIds: [randomUUID()], level: 'more' }, 'u')).rejects.toThrow('does not have that category');
    for (const who of [{ ...tester, kind: 'agent' }, { ...tester, status: 'archived' }]) {
      member.mockResolvedValue(who);
      await expect(marketMix.set({ market: 'ar', categoryIds: [moon], level: 'more' }, 'u')).rejects.toThrow('Only active team members');
    }
    expect(await db.sql`SELECT 1 FROM market_mix`).toHaveLength(0);
  });
});
