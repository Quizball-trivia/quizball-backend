import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CATEGORY_COUNT, DRAFT_BAN_MS, DRAFT_BAN_REVEAL_MS, DRAFT_BANS, DRAFT_DEAL_MS, DRAFT_LEAD_MS, LINEUP_MS, draftAvailable, type DraftState,
} from '../../src/modules/room/games/zone-match/engine/zoneMatch.machine.js';
import { HIDDEN_BAN } from '../../src/modules/room/games/zone-match/engine/zoneMatch.view.js';
import {
  IDLE_FORFEIT_MS, afterOutage, applyCommand, startMatch, tick, viewOf, zoneMatchPackSchema, type ZoneMatchContent, type ZoneMatchState,
} from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { ZONE_MATCH_DRAFT_VERSION, ZONE_MATCH_PICK_DRAFT_VERSION, ZONE_STATS_PER_CATEGORY, zoneMatchPickDraftV4Engine, zoneMatchRoomEngine } from '../../src/modules/room/games/zone-match/zone-match.room.js';
import { zoneBotInternals } from '../../src/modules/room/games/zone-match/zone-match.bot.js';
import { clientCanPlay, roomEngineFor } from '../../src/modules/room/room.registry.js';
import { roomOptionsToken, roomOptionsVersion } from '../../src/realtime/client-games.js';
import type { RoomPoolItem } from '../../src/modules/room/room.repo.js';

// The catalog and the stats store are the database's; here they are invented stand-ins.
const { catalog, stats } = vi.hoisted(() => ({ catalog: { ids: [] as string[], merged: null as { into: string; ids: string[] } | null, dealable: null as string[] | null, down: false, direct: null as string[] | null, own: [] as Array<{ id: string; market: string }>, reads: 0, nowOnly: {} as Record<string, string> }, stats: vi.fn() }));
vi.mock('../../src/modules/room/games/zone-match/zone-match.categories.js', () => ({
  zoneCategoryCatalog: { get: async () => {
    catalog.reads += 1;
    if (catalog.down) throw new Error('catalog read failed');
    return { categories: catalog.ids.map((id) => ({ id, name: { en: `Category ${id.slice(3)}` }, imageUrl: null, icon: null })), merged: catalog.merged, own: catalog.own, ready: true, choosable: catalog.ids.length >= 14, dealable: catalog.dealable ?? catalog.ids };
  } },
  zoneDealableIdsDirect: async () => {
    if (!catalog.direct) throw new Error('pool read failed');
    return catalog.direct;
  },
}));
// What the players' markets see more or less of (even unless a test says otherwise).
const { mix } = vi.hoisted(() => ({ mix: { weights: {} as Record<string, number>, one: null as Record<string, number> | null, asked: [] as string[][], countries: {} as Record<string, string>, late: false } }));
vi.mock('../../src/modules/markets/market-mix.service.js', () => ({
  marketMixRepo: {},
  marketMixService: { forMatch: async (_game: string, ids: string[], { shared = false }: { shared?: boolean } = {}) => {
    mix.asked.push(ids);
    const of = [...new Set(ids.map((id) => mix.countries[id]))];
    return { shared: shared && !mix.late && of.length === 1 ? of[0] ?? null : null, category: (id: string) => mix.weights[id] ?? 1, oneCategory: (id: string) => (mix.one ?? mix.weights)[id] ?? 1, tag: () => 1 };
  } },
}));
vi.mock('../../src/modules/room/room.category-stats.js', () => ({ getCategoryStats: (...args: unknown[]) => stats(...args) }));

// Invented content only (the repo is public): made-up categories, questions and numbers.
const text = (t: string) => ({ en: t });
const CATS = Array.from({ length: 20 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const DIFFS = ['easy', 'medium', 'hard'] as const;
type Row = RoomPoolItem & { tag: 'mcq' | 'stat'; cat?: string };
const mcqRows = (cats: typeof CATS, n = 30): Row[] => cats.flatMap((c) =>
  Array.from({ length: n }, (_, q) => ({
    item_id: `${c.id}-q${q}`, difficulty: DIFFS[q % 3], tag: 'mcq' as const, cat: c.id, seen_at: q < 3 ? '2026-11-20T00:00:00Z' : null,
    payload: { category: c, prompt: text(`Made-up question ${q} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: q % 4 },
  })));
const statRows = (cats: typeof CATS, n = 12): Row[] => cats.flatMap((c) =>
  Array.from({ length: n }, (_, q) => ({
    item_id: `${c.id}-n${q}`, difficulty: DIFFS[q % 3], tag: 'stat' as const, cat: c.id, seen_at: q < 3 ? '2026-11-20T00:00:00Z' : null,
    payload: { category: { id: c.id }, kind: 'invented', source: 'Invented data', prompt: text(`Invented number ${q} of ${c.id}?`), unit: text('units'), value: q * 3, precision: 0 },
  })));
const STATS = statRows(CATS);
const POOL = [...mcqRows(CATS), ...STATS];

/** The repo's contract: per difficulty (per category and difficulty when categories are given), of one tag, unseen first. */
const pickFrom = (pool: Row[]) => async (wanted: Record<string, number>, tag?: string, opts?: { categories?: string[] | null; market?: string | null }) => {
  // As the draw does: what only one country sees is asked of the table itself, whatever the catalog says.
  const rows = pool.filter((r) => r.tag === tag && (!catalog.nowOnly[r.cat!] || catalog.nowOnly[r.cat!] === opts?.market) && (!opts?.categories || (r.cat && opts.categories.includes(r.cat))));
  const groups = new Map<string, Row[]>();
  const order = [...rows].sort(() => Math.random() - 0.5).sort((a, b) => (a.seen_at ? 1 : 0) - (b.seen_at ? 1 : 0));
  for (const r of order) {
    const key = `${r.difficulty}|${opts?.categories ? r.cat : ''}`;
    const g = groups.get(key) ?? [];
    if (g.length < (wanted[r.difficulty] ?? 0)) g.push(r);
    groups.set(key, g);
  }
  return [...groups.values()].flat();
};

const HUMAN = { userId: '00000000-0000-4000-8000-000000000001', isGuest: false, isBot: false };
const OTHER = { userId: '00000000-0000-4000-8000-000000000002', isGuest: false, isBot: false };
const GUEST = { userId: '00000000-0000-4000-8000-000000000003', isGuest: true, isBot: false };
const BOT = { userId: '00000000-0000-4000-8000-000000000004', isGuest: false, isBot: true };

async function deal(players = [HUMAN, OTHER], pool = POOL): Promise<ZoneMatchContent> {
  const dealt = await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, players, maxVersion: ZONE_MATCH_DRAFT_VERSION });
  expect(dealt).not.toBeNull();
  return zoneMatchPackSchema.parse(dealt!.content);
}

beforeEach(() => {
  catalog.ids = CATS.map((c) => c.id);
  catalog.dealable = null;
  catalog.merged = null;
  catalog.down = false;
  catalog.direct = null;
  Object.assign(mix, { weights: {}, one: null, asked: [] });
  stats.mockReset();
  stats.mockImplementation(async (users: string[]) => new Map(users.map((u) => [u, {}])));
});

/** Runs the clock to the next boundary. */
const step = (s: ZoneMatchState, pack: ZoneMatchContent) => tick(s, pack, s.deadline);
/** From the start to the draft's ban step. */
const toBan = (pack: ZoneMatchContent) => step(startMatch(2, pack, 0), pack);
const draftOf = (s: ZoneMatchState) => s.match.draft as DraftState;

describe('zone match draft: the deal', () => {
  it('deals a pool of 14 draftable categories, ten questions each, unseen first', async () => {
    const pack = await deal();
    expect(pack.draft!.pool).toHaveLength(14);
    expect(new Set(pack.draft!.pool).size).toBe(14);
    expect(pack.categories.map((c) => c.id)).toEqual(pack.draft!.pool);
    for (const id of pack.draft!.pool) {
      const qs = pack.mcqs.filter((q) => q.categoryId === id);
      expect(qs).toHaveLength(10);
      // The three seen questions of each invented category come last: ten unseen ones are there.
      expect(qs.some((q) => /question [012] of/.test(q.prompt.en))).toBe(false);
    }
    expect(zoneMatchRoomEngine.versionForContent!(pack)).toBe(ZONE_MATCH_DRAFT_VERSION);
  });

  it('deals every category its own number questions, unseen first, without their private fields', async () => {
    const pack = await deal();
    expect(pack.numerics).toHaveLength(14 * ZONE_STATS_PER_CATEGORY);
    for (const id of pack.draft!.pool) {
      const own = pack.numerics.filter((n) => n.categoryId === id);
      expect(own).toHaveLength(ZONE_STATS_PER_CATEGORY);
      for (const n of own) expect(n.prompt.en).toMatch(new RegExp(`number (?:[3-9]|1[01]) of ${id}\\?$`));
      for (const n of own) expect(Object.keys(n).sort()).toEqual(['categoryId', 'id', 'precision', 'prompt', 'step', 'unit', 'value']);
    }
  });

  it('never deals a category that has no number questions of its own, drafted or at random', async () => {
    const without = CATS[0].id;
    const pool = [...mcqRows(CATS), ...statRows(CATS.slice(1))];
    for (let i = 0; i < 20; i += 1) expect((await deal([HUMAN, OTHER], pool)).categories.map((c) => c.id)).not.toContain(without);
    const random = await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, players: [HUMAN, OTHER], maxVersion: 2 });
    const pack = zoneMatchPackSchema.parse(random!.content);
    expect(pack.categories.map((c) => c.id)).not.toContain(without);
    expect(pack.numerics.every((n) => pack.categories.some((c) => c.id === n.categoryId))).toBe(true);
  });

  it('shows joined categories as one, always there, with questions from several of its parts', async () => {
    const cats = Array.from({ length: 40 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
    const pool = [...mcqRows(cats), ...statRows(cats)];
    catalog.ids = cats.map((c) => c.id);
    catalog.merged = { into: 'cat0', ids: catalog.ids.slice(0, 20) };
    const parts = new Set<string>();
    const places = new Set<number>();
    for (let i = 0; i < 25; i += 1) {
      const pack = await deal([HUMAN, OTHER], pool);
      expect(pack.draft!.pool).toHaveLength(14);
      expect(pack.draft!.pool.filter((id) => catalog.merged!.ids.includes(id))).toEqual(['cat0']);
      expect(pack.categories.map((c) => c.id)).toEqual(pack.draft!.pool);
      expect(pack.categories.find((c) => c.id === 'cat0')!.name.en).toBe('Category 0');
      const cup = pack.mcqs.filter((q) => q.categoryId === 'cat0');
      expect(cup).toHaveLength(10);
      expect(new Set(cup.map((q) => q.id)).size).toBe(10);
      expect(pack.numerics.filter((n) => n.categoryId === 'cat0')).toHaveLength(ZONE_STATS_PER_CATEGORY);
      for (const q of cup) parts.add(q.id.split('-')[0]);
      places.add(pack.draft!.pool.indexOf('cat0'));
    }
    expect(parts.size).toBeGreaterThan(8);
    expect([...parts].every((id) => catalog.merged!.ids.includes(id))).toBe(true);
    expect(places.size).toBeGreaterThan(3); // not always the first card
    const random = await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, players: [HUMAN, OTHER], maxVersion: 2 });
    expect(zoneMatchPackSchema.parse(random!.content).categories.filter((c) => catalog.merged!.ids.includes(c.id)).length).toBeLessThanOrEqual(1);
  });

  it('a broken row of a joined category costs that row, never the match', async () => {
    catalog.merged = { into: 'cat0', ids: ['cat0', 'cat1', 'cat2'] };
    const long = { ...CATS[0], name: { en: 'Category 0', es: 'x'.repeat(5_000) } };
    const pool = [{ ...POOL[0], item_id: 'cat0-broken', seen_at: null, payload: { ...(POOL[0].payload as object), category: long } } as Row, ...POOL];
    for (let i = 0; i < 10; i += 1) expect((await deal([HUMAN, OTHER], pool)).draft!.pool).toHaveLength(14);
  });

  it('deals the joined categories apart again when the others cannot fill a match after all', async () => {
    catalog.merged = { into: 'cat0', ids: CATS.slice(0, 7).map((c) => c.id) };
    // Of the 13 others, three have lost their questions since the catalogue was read: 11 cards left with the joined one.
    const pool = POOL.filter((r) => !['cat17', 'cat18', 'cat19'].includes(r.cat!));
    for (let i = 0; i < 10; i += 1) {
      const dealt = await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, players: [HUMAN, OTHER], maxVersion: ZONE_MATCH_DRAFT_VERSION });
      expect(zoneMatchPackSchema.parse(dealt!.content).draft!.pool).toHaveLength(14);
    }
  });

  describe('a category only one country sees', () => {
    const HOME = { id: 'home', name: text('Home clubs'), imageUrl: null, icon: null };
    const pool = [...POOL, ...mcqRows([HOME]), ...statRows([HOME])];
    const TR = { [HUMAN.userId]: 'tr', [OTHER.userId]: 'tr' };
    beforeEach(() => { catalog.nowOnly = { home: 'tr' }; catalog.own = [{ id: 'home', market: 'tr' }]; mix.weights = { home: 1_000 }; mix.countries = { ...TR }; mix.asked = []; });
    afterEach(() => { catalog.nowOnly = {}; catalog.down = false; catalog.own = []; mix.weights = {}; mix.countries = {}; mix.late = false; });
    const has = async (players: Array<typeof HUMAN>) => (await deal(players, pool)).categories.some((c) => c.id === 'home');

    it('is offered when everybody in the match is from there; a computer player has no say', async () => {
      expect(await has([HUMAN, OTHER])).toBe(true);
      delete mix.countries[OTHER.userId];
      expect(await has([HUMAN, BOT])).toBe(true);
    });

    it.each([
      ['one is from another country', [HUMAN, OTHER], { ...TR, [OTHER.userId]: 'ge' }], ['one\'s country is not known', [HUMAN, OTHER], { [HUMAN.userId]: 'tr' }],
      ['one is a guest', [HUMAN, GUEST], TR], ['both are from another country', [HUMAN, OTHER], { [HUMAN.userId]: 'ge', [OTHER.userId]: 'ge' }],
    ])('never when %s', async (_what, players, countries) => {
      mix.countries = countries as Record<string, string>;
      for (let i = 0; i < 3; i += 1) expect(await has(players)).toBe(false);
    });

    it('nor when the countries are not known in time, nor in a random deal of others; that of its own may have it', async () => {
      mix.late = true;
      expect(await has([HUMAN, OTHER])).toBe(false);
      mix.late = false;
      const random = async (players: Array<typeof HUMAN>) => {
        const dealt = await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, players, maxVersion: 2 });
        const pack = zoneMatchPackSchema.parse(dealt!.content);
        expect(pack.draft).toBeUndefined();
        return pack.categories.some((c) => c.id === 'home');
      };
      expect(await random([HUMAN, OTHER])).toBe(true);
      expect(await random([HUMAN, GUEST])).toBe(false);
    });

    it('where they are from is asked once for a match, whatever is tried after it, and not at all of a guest\'s', async () => {
      // Too few for a draft and for a random deal: all four attempts are made.
      const thin = pool.filter((row) => ['home', 'cat0', 'cat1'].includes(row.cat!));
      expect(await zoneMatchRoomEngine.deal(pickFrom(thin), null, 2, { locales: ['en'], unknownLocale: false, players: [HUMAN, OTHER], maxVersion: ZONE_MATCH_DRAFT_VERSION })).toBeNull();
      expect(mix.asked).toHaveLength(1);
    });

    it('one that became a country\'s own a moment ago is not dealt from an old catalog, and the match starts all the same', async () => {
      // This server still takes it for everybody's.
      catalog.nowOnly = { home: 'tr', cat3: 'tr' };
      mix.weights = { cat3: 1_000 };
      mix.countries = { ...TR, [OTHER.userId]: 'ge' };
      for (let i = 0; i < 3; i += 1) expect((await deal([HUMAN, OTHER], pool)).categories.map((c) => c.id)).not.toContain('cat3');
      catalog.own = [];
      mix.countries = { ...TR };
      expect((await deal([HUMAN, OTHER], pool)).categories.map((c) => c.id)).not.toContain('cat3');
    });

    it('the catalog is read once for a match, also when it cannot be read; then nobody is asked anything and there is none', async () => {
      catalog.reads = 0;
      await deal([HUMAN, OTHER], pool);
      expect(catalog.reads).toBe(1);
      Object.assign(catalog, { reads: 0, down: true, direct: CATS.map((c) => c.id) });
      const dealt = await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, players: [HUMAN, OTHER], maxVersion: ZONE_MATCH_DRAFT_VERSION });
      expect([catalog.reads, mix.asked.length]).toEqual([1, 2]);
      expect(zoneMatchPackSchema.parse(dealt!.content).categories.some((c) => c.id === 'home')).toBe(false);
      Object.assign(catalog, { direct: null });
    });

    it('a deal without anybody named, as the queue of the other games makes it, has none', async () => {
      const dealt = await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, maxVersion: ZONE_MATCH_DRAFT_VERSION });
      expect(zoneMatchPackSchema.parse(dealt!.content).categories.some((c) => c.id === 'home')).toBe(false);
    });

    it('comes three times as often as another one', async () => {
      mix.weights = {};
      let n = 0;
      for (let i = 0; i < 150; i += 1) if (await has([HUMAN, OTHER])) n += 1;
      // Of 21 fourteen are offered: an even draw gives 100 of 150, a triple weight some 145.
      expect(n).toBeGreaterThan(125);
    });
  });

  it("a joined category's record adds up all of its parts", async () => {
    catalog.merged = { into: 'cat0', ids: ['cat0', 'cat1', 'cat2'] };
    stats.mockImplementation(async (users: string[]) => new Map(users.map((u) => [u, { cat1: { answered: 10, correct: 4 }, cat2: { answered: 5, correct: 5 } }])));
    const pack = await deal([HUMAN, GUEST]);
    expect(pack.draft!.stats[0]).toEqual({ cat0: [15, 9] });
  });

  it('snapshots each signed-in seat its own record in the pool, a guest none, and a bot believable numbers', async () => {
    stats.mockImplementation(async (users: string[], ids: string[]) => new Map(users.map((u) => [u, { [ids[0]]: { answered: 20, correct: 15 }, 'not-in-pool': { answered: 9, correct: 9 } }])));
    const pack = await deal([HUMAN, GUEST]);
    expect(stats).toHaveBeenCalledWith([HUMAN.userId], pack.draft!.pool, 'zone_match');
    expect(pack.draft!.stats[0]).toEqual({ [pack.draft!.pool[0]]: [20, 15] });
    expect(pack.draft!.stats[1]).toEqual({});
    const withBot = await deal([HUMAN, BOT]);
    const bot = Object.entries(withBot.draft!.stats[1]);
    expect(bot.length).toBeGreaterThan(0);
    for (const [id, [answered, correct]] of bot) {
      expect(withBot.draft!.pool).toContain(id);
      expect(correct).toBeLessThanOrEqual(answered);
    }
  });

  it('never fails the match over the stats: a failed read shows no records', async () => {
    stats.mockRejectedValue(new Error('down'));
    const pack = await deal();
    expect(pack.draft!.stats).toEqual([{}, {}]);
  });

  it('passes over a catalog category the pool no longer fills', async () => {
    catalog.ids = [...CATS.map((c) => c.id), 'retired'];
    for (let i = 0; i < 10; i += 1) expect((await deal()).draft!.pool).not.toContain('retired');
  });

  it('deals at random (version 2) when the pool has too few draftable categories', async () => {
    // Two bans each and five dealt each need fourteen: thirteen is not a draft.
    catalog.ids = CATS.slice(0, 13).map((c) => c.id);
    const pack = await deal();
    expect(pack.draft).toBeUndefined();
    expect(pack.categories).toHaveLength(12);
    expect(zoneMatchRoomEngine.versionForContent!(pack)).toBe(2);
  });

  it('refuses a pack whose draft names a category it does not carry, repeats one, or is too small', async () => {
    const pack = await deal();
    const d = pack.draft!;
    expect(zoneMatchPackSchema.safeParse({ ...pack, draft: { ...d, pool: [...d.pool.slice(0, 13), 'zzz'] } }).success).toBe(false);
    expect(zoneMatchPackSchema.safeParse({ ...pack, draft: { ...d, pool: [...d.pool.slice(0, 13), d.pool[0]] } }).success).toBe(false);
    expect(zoneMatchPackSchema.safeParse({ ...pack, draft: { ...d, pool: d.pool.slice(0, 11) } }).success).toBe(false);
    // A pack stored for the old turn-by-turn draft (as few as twelve categories) still loads.
    expect(zoneMatchPackSchema.safeParse({ ...pack, draft: { ...d, pool: d.pool.slice(0, 12) } }).success).toBe(true);
    expect(zoneMatchPackSchema.safeParse({ ...pack, draft: { ...d, stats: [{ [d.pool[0]]: [3, 4] }, {}] } }).success).toBe(false);
  });

  it('new matches are version 6, drawn only by a tab declaring zone_match@6; rooms ask only @2 (they draft when everyone can); older versions still load', () => {
    expect(zoneMatchRoomEngine.version).toBe(6);
    expect(ZONE_MATCH_DRAFT_VERSION).toBe(6);
    // A tab of the turn-by-turn draft declared @4 (and @5): it has no screen for the bans and the deal.
    expect(clientCanPlay('zone_match', ['zone_match', 'zone_match@2', 'zone_match@4', 'zone_match@5'], 6)).toBe(false);
    expect(clientCanPlay('zone_match', ['zone_match', 'zone_match@2', 'zone_match@6'], 6)).toBe(true);
    for (const v of [1, 2, 4, 5, 6, 7]) expect(roomEngineFor('zone_match', v)).toBeTruthy();
    // A match that began under the turn-by-turn draft keeps its version and its coins.
    expect(zoneMatchPickDraftV4Engine.version).toBe(ZONE_MATCH_PICK_DRAFT_VERSION);
    expect(roomOptionsVersion({ room_game: 'zone_match', room_options: null })).toBe(2);
    expect(roomOptionsToken({ room_game: 'zone_match', room_options: null })).toBe('zone_match@2');
  });

  it('deals the draft only when every human seat can draw it: else (or unchecked) the random deal, version 2', async () => {
    // A tab of the turn-by-turn draft (4, 5) cannot draw this one either.
    for (const maxVersion of [2, 4, 5, undefined]) {
      const dealt = await zoneMatchRoomEngine.deal(pickFrom(POOL), null, 2, { locales: ['en'], unknownLocale: false, players: [HUMAN, OTHER], ...(maxVersion ? { maxVersion } : {}) });
      expect(dealt).not.toBeNull();
      const pack = zoneMatchRoomEngine.parseContent(dealt!.content)!;
      expect(pack.draft).toBeUndefined();
      expect(zoneMatchRoomEngine.versionForContent!(pack)).toBe(2);
    }
  });

  it('fills the random deal from every fillable category when none can be drafted (75 of them)', async () => {
    const many = Array.from({ length: 75 }, (_, i) => ({ id: `thin${i}`, name: text(`Thin ${i}`), imageUrl: null, icon: null }));
    catalog.ids = [];
    catalog.dealable = many.map((c) => c.id);
    const pool = [...mcqRows(many, 12), ...statRows(many, 4)];
    for (let i = 0; i < 20; i += 1) {
      const pack = zoneMatchPackSchema.parse((await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, players: [HUMAN, OTHER], maxVersion: 4 }))!.content);
      expect(pack.draft).toBeUndefined();
      expect(pack.categories).toHaveLength(12);
    }
  });

  it('fills all 12 categories in the random deal from a big catalog (75 categories), every time', async () => {
    const many = Array.from({ length: 75 }, (_, i) => ({ id: `wide${i}`, name: text(`Wide ${i}`), imageUrl: null, icon: null }));
    catalog.ids = many.map((c) => c.id);
    const pool = [...mcqRows(many), ...statRows(many)];
    for (let i = 0; i < 40; i += 1) {
      const dealt = await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, players: [HUMAN, OTHER], maxVersion: 2 });
      expect(dealt).not.toBeNull();
      const pack = zoneMatchPackSchema.parse(dealt!.content);
      expect(pack.draft).toBeUndefined();
      expect(pack.categories).toHaveLength(12);
    }
  });

  describe("with a market's settings", () => {
    const wide = Array.from({ length: 40 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
    const pool = [...mcqRows(wide), ...statRows(wide)];
    const times = async (n: number, id: string, make: () => Promise<ZoneMatchContent>) => {
      let seen = 0;
      for (let i = 0; i < n; i += 1) if ((await make()).categories.some((c) => c.id === id)) seen += 1;
      return seen;
    };
    const random = async () => zoneMatchPackSchema.parse((await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, players: [HUMAN, OTHER], maxVersion: 2 }))!.content);
    beforeEach(() => { catalog.ids = wide.map((c) => c.id); });

    it('offers what is turned up far more often, and what is set to never not at all, drafted or at random', async () => {
      mix.weights = { cat1: 500, cat2: 0 };
      for (const make of [() => deal([HUMAN, OTHER], pool), random]) {
        expect(await times(30, 'cat1', make)).toBeGreaterThan(25);
        expect(await times(30, 'cat2', make)).toBe(0);
      }
    });

    it('still fills a match when almost everything is set to never', async () => {
      mix.weights = Object.fromEntries(wide.slice(3).map((c) => [c.id, 0]));
      const pack = await deal([HUMAN, OTHER], pool);
      expect(pack.draft!.pool).toHaveLength(14);
      expect(pack.draft!.pool).toEqual(expect.arrayContaining(['cat0', 'cat1', 'cat2']));
    });

    it('leaves the joined card out, parts and all, when it is set to never', async () => {
      catalog.merged = { into: 'cat0', ids: catalog.ids.slice(0, 10) };
      mix.weights = { cat0: 0 };
      for (let i = 0; i < 10; i += 1) {
        const pack = await deal([HUMAN, OTHER], pool);
        expect(pack.draft!.pool.filter((id) => catalog.merged!.ids.includes(id))).toEqual([]);
      }
    });

    it('always offers the joined card when the player who decides it sees it as usual, whatever the average', async () => {
      catalog.merged = { into: 'cat0', ids: catalog.ids.slice(0, 10) };
      mix.weights = { cat0: 0.5 };
      mix.one = {};
      for (let i = 0; i < 10; i += 1) expect((await deal([HUMAN, OTHER], pool)).draft!.pool).toContain('cat0');
    });

    it('deals each category about as often as HQ tells the team', async () => {
      const { chancesFor } = await import('../../src/modules/harness/harness.market-mix.js');
      catalog.merged = { into: 'cat0', ids: catalog.ids.slice(0, 10) };
      mix.weights = { cat0: 1 / 3, cat11: 8, cat12: 3, cat13: 1 / 3 };
      const said = chancesFor(wide.map((c, i) => ({ id: c.id, worldCup: i === 0 ? 'card' as const : i < 10 ? 'part' as const : null })), (id) => mix.weights[id] ?? 1);
      const seen = new Map<string, number>();
      const rounds = 250;
      for (let i = 0; i < rounds; i += 1) for (const id of (await deal([HUMAN, OTHER], pool)).draft!.pool) seen.set(id, (seen.get(id) ?? 0) + 1);
      for (const id of ['cat0', 'cat11', 'cat12', 'cat13', 'cat20']) expect(Math.abs((seen.get(id) ?? 0) / rounds - said[id]), id).toBeLessThan(0.13);
    }, 30_000);

    it('asks about the people only', async () => {
      expect((await deal([HUMAN, { ...OTHER, isBot: true }], pool)).draft!.pool).toHaveLength(14);
      expect(mix.asked).toEqual([[HUMAN.userId]]);
    });
  });

  it('still fills the random deal from 75 categories when the catalog cannot be read, from the category ids alone', async () => {
    const many = Array.from({ length: 75 }, (_, i) => ({ id: `cold${i}`, name: text(`Cold ${i}`), imageUrl: null, icon: null }));
    catalog.down = true;
    catalog.direct = many.map((c) => c.id);
    const pool = [...mcqRows(many), ...statRows(many)];
    for (let i = 0; i < 40; i += 1) {
      const dealt = await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, players: [HUMAN, OTHER], maxVersion: 4 });
      expect(dealt).not.toBeNull();
      const pack = zoneMatchPackSchema.parse(dealt!.content);
      expect(pack.draft).toBeUndefined();
      expect(pack.categories).toHaveLength(12);
    }
  });
});

/** Seat `seat` bans the pool's category at `index`, `before` ms ahead of the clock's end. */
const banAt = (s: ZoneMatchState, pack: ZoneMatchContent, seat: number, index: number, before = 5000) =>
  applyCommand(s, pack, seat, { type: 'ban', categoryId: pack.draft!.pool[index] }, s.deadline - before);
/** Every ban in: seat 0 bans `mine`, seat 1 `theirs`. */
function allBans(pack: ZoneMatchContent, mine: [number, number] = [0, 1], theirs: [number, number] = [2, 3]): ZoneMatchState {
  let s = toBan(pack);
  for (const index of mine) s = banAt(s, pack, 0, index).state;
  for (const index of theirs) s = banAt(s, pack, 1, index).state;
  return s;
}
const dealtIds = (s: ZoneMatchState) => [...draftOf(s).hands!.player, ...draftOf(s).hands!.opponent];

describe('zone match draft: the rules', () => {
  it('opens with the bans after the showdown: one 15 s clock for both seats after the lead-in', async () => {
    const pack = await deal();
    const s = toBan(pack);
    expect(s.match.stage).toBe('draft');
    expect(draftOf(s)).toMatchObject({ step: 'ban', bans: { player: [], opponent: [] }, hands: null });
    const showdownEnd = startMatch(2, pack, 0).deadline;
    expect(DRAFT_BAN_MS).toBe(15000);
    expect(s.deadline).toBe(showdownEnd + DRAFT_LEAD_MS + DRAFT_BAN_MS);
  });

  it("hides a seat's bans from the other until every ban is in (views and their serialized form), then shows them all", async () => {
    const pack = await deal();
    const pool = pack.draft!.pool;
    let s = toBan(pack);
    s = banAt(s, pack, 0, 3).state;
    const rival = viewOf(s, pack, 1, 'en');
    expect(rival.match.draft!.bans.opponent).toEqual([HIDDEN_BAN]);
    // Whatever was banned, the rival's whole view is the same (and the same after a save and reload).
    const other = banAt(toBan(pack), pack, 0, 11).state;
    const reloaded = JSON.parse(JSON.stringify(other)) as ZoneMatchState;
    expect(JSON.stringify(viewOf(reloaded, pack, 1, 'en'))).toBe(JSON.stringify(rival));
    // And for the other seat banning first.
    const fromOne = (index: number) => JSON.stringify(viewOf(banAt(toBan(pack), pack, 1, index).state, pack, 0, 'en'));
    expect(fromOne(1)).toBe(fromOne(9));
    expect(viewOf(s, pack, 0, 'en').match.draft!.bans.player).toEqual([pool[3]]);
    // The same category twice, and a third ban, are refused; the second ban is taken.
    expect(banAt(s, pack, 0, 3, 4000).error).toBe('rejected');
    s = banAt(s, pack, 0, 6, 4000).state;
    expect(draftOf(s).bans.player).toEqual([pool[3], pool[6]]);
    expect(banAt(s, pack, 0, 8, 3500).error).toBe('rejected');
    expect(viewOf(s, pack, 1, 'en').match.draft!.bans.opponent).toEqual([HIDDEN_BAN, HIDDEN_BAN]);
    // One side done is not the reveal: the other still has its clock.
    expect(draftOf(s).step).toBe('ban');
    s = banAt(s, pack, 1, 7, 3000).state;
    expect(draftOf(s).step).toBe('ban');
    s = banAt(s, pack, 1, 9, 2500).state;
    expect(draftOf(s).step).toBe('banReveal');
    for (const seat of [0, 1]) {
      const bans = viewOf(s, pack, seat, 'en').match.draft!.bans;
      expect(bans.player).toEqual(seat === 0 ? [pool[3], pool[6]] : [pool[7], pool[9]]);
      expect(bans.opponent).toEqual(seat === 0 ? [pool[7], pool[9]] : [pool[3], pool[6]]);
    }
  });

  it('deals what nobody banned: shuffled, five to each seat, all ten different, and those are the match hands', async () => {
    const pack = await deal();
    const pool = pack.draft!.pool;
    let s = allBans(pack);
    const revealAt = s.deadline;
    s = step(s, pack);
    expect(draftOf(s).step).toBe('deal');
    expect(s.deadline).toBe(revealAt + DRAFT_DEAL_MS);
    const hands = draftOf(s).hands!;
    expect(hands.player).toHaveLength(CATEGORY_COUNT);
    expect(hands.opponent).toHaveLength(CATEGORY_COUNT);
    expect([...dealtIds(s)].sort()).toEqual(pool.slice(4).sort());
    // Each seat sees its own hand as its own while the deal plays.
    for (const seat of [0, 1]) {
      const v = viewOf(s, pack, seat, 'en').match.draft!.hands!;
      expect(v.player).toEqual(seat === 0 ? hands.player : hands.opponent);
      expect(v.opponent).toEqual(seat === 0 ? hands.opponent : hands.player);
    }
    const dealEnd = s.deadline;
    s = step(s, pack);
    // The hands were just dealt on screen: straight to the line-up, not the same ten cards again.
    expect(s.match.stage).toBe('lineup');
    expect(s.deadline).toBe(dealEnd + LINEUP_MS);
    expect(s.match.categories.player.map((c) => c.id)).toEqual(hands.player);
    expect(s.match.categories.opponent.map((c) => c.id)).toEqual(hands.opponent);
  });

  it('is a shuffle: other matches of the same pool and bans deal other hands', async () => {
    const pack = await deal();
    const hands = new Set<string>();
    for (let seed = 1; seed <= 8; seed += 1) {
      const seeded = { ...pack, seed };
      hands.add(JSON.stringify(draftOf(step(allBans(seeded), seeded)).hands));
    }
    expect(hands.size).toBeGreaterThan(1);
  });

  it('bans nothing for a seat whose clock ran out: only the bans made count, and the extra categories stay out of the deal', async () => {
    const pack = await deal();
    const pool = pack.draft!.pool;
    // The rival's record would have named a "best" category for the old clock to ban: nothing of the kind happens.
    pack.draft!.stats[1] = { [pool[9]]: [10, 9] };
    let s = banAt(toBan(pack), pack, 1, 0, 3000).state;
    s = step(s, pack);
    expect(draftOf(s).step).toBe('banReveal');
    expect(draftOf(s).bans).toEqual({ player: [], opponent: [pool[0]] });
    s = step(s, pack);
    const dealt = dealtIds(s);
    expect(new Set(dealt).size).toBe(2 * CATEGORY_COUNT);
    expect(dealt).not.toContain(pool[0]);
    expect(draftAvailable(draftOf(s)).filter((id) => !dealt.includes(id))).toHaveLength(3);
  });

  it('skips the reveal when nobody banned anything', async () => {
    const pack = await deal();
    const s = step(toBan(pack), pack);
    expect(draftOf(s).step).toBe('deal');
    expect(dealtIds(s)).toHaveLength(2 * CATEGORY_COUNT);
  });

  it('removes one category when both ban the same', async () => {
    const pack = await deal();
    const pool = pack.draft!.pool;
    let s = allBans(pack, [0, 5], [5, 2]);
    expect(draftOf(s).step).toBe('banReveal');
    expect(draftAvailable(draftOf(s))).toHaveLength(11);
    s = step(s, pack);
    for (const id of [pool[0], pool[5], pool[2]]) expect(dealtIds(s)).not.toContain(id);
  });

  it('takes no pick: the command of a tab from before the ban-only draft is stale', async () => {
    const pack = await deal();
    const s = toBan(pack);
    const res = applyCommand(s, pack, 0, { type: 'draftPick', turn: 0, categoryId: pack.draft!.pool[0] }, s.deadline - 5000);
    expect(res.error).toBe('stale');
    expect(res.state).toBe(s);
  });

  it('starts a match dealt for the turn-by-turn draft (version 4) without a draft: its tabs cannot draw the bans and the deal', async () => {
    const pack = await deal();
    expect(pack.draft).toBeDefined();
    let s = zoneMatchPickDraftV4Engine.start(2, pack, 0);
    expect(s.match.draft ?? null).toBeNull();
    s = zoneMatchPickDraftV4Engine.tick(s, pack, s.deadline);
    expect(s.match.stage).toBe('categories');
    expect(s.match.categories.player).toHaveLength(CATEGORY_COUNT);
    // The same pack under the current version drafts.
    expect(zoneMatchRoomEngine.start(2, pack, 0).match.draft).toMatchObject({ step: 'ban' });
  });

  it('finishes a match stored mid-way through the turn-by-turn draft: a random deal that keeps its bans out', async () => {
    const pack = await deal();
    const pool = pack.draft!.pool;
    const s = toBan(pack);
    const stored = { ...s, match: { ...s.match, draft: { ...draftOf(s), step: 'pick', bans: { player: pool[0], opponent: pool[1] }, picks: { player: [pool[2]], opponent: [] }, firstPick: 'player', turn: 1, auto: { player: [], opponent: [] } } } } as unknown as ZoneMatchState;
    const reloaded = JSON.parse(JSON.stringify(stored)) as ZoneMatchState;
    // Its views still build (a tab mid-draft keeps getting snapshots), and the next boundary deals the hands.
    for (const seat of [0, 1]) expect(() => viewOf(reloaded, pack, seat, 'en')).not.toThrow();
    const next = step(reloaded, pack);
    expect(next.match.stage).toBe('categories');
    const dealt = [...next.match.categories.player, ...next.match.categories.opponent].map((c) => c.id);
    expect(new Set(dealt).size).toBe(2 * CATEGORY_COUNT);
    expect(dealt).not.toContain(pool[0]);
    expect(dealt).not.toContain(pool[1]);
  });

  it('replays the same draft from the same commands (seeded chance)', async () => {
    const pack = await deal();
    const run = () => {
      let s = allBans(pack);
      while (s.match.stage === 'draft') s = step(s, pack);
      return s.match;
    };
    expect(run().categories).toEqual(run().categories);
  });

  it('never idles anyone out in the draft, and restarts both idle clocks when it ends', async () => {
    const pack = await deal();
    let s = toBan(pack);
    expect(viewOf(s, pack, 0, 'en').idleForfeitAt).toBeNull();
    // A whole draft with nobody acting, then more time than the idle limit: still on (nothing banned, the hands dealt).
    s = { ...s, lastMoveAt: [-IDLE_FORFEIT_MS * 2, -IDLE_FORFEIT_MS * 2] };
    while (s.match.stage === 'draft') {
      s = step(s, pack);
      expect(s.phase).toBe('match');
    }
    expect(s.lastMoveAt).toEqual([s.lastMoveAt[0], s.lastMoveAt[0]]);
    expect(s.lastMoveAt[0]).toBeGreaterThan(0);
    expect(viewOf(s, pack, 0, 'en').idleForfeitAt).toBe(s.lastMoveAt[0] + IDLE_FORFEIT_MS);
  });

  it('keeps the old random deal for a pack without a draft (showdown → categories)', async () => {
    catalog.ids = [];
    const pack = await deal();
    const s = step(startMatch(2, pack, 0), pack);
    expect(s.match.stage).toBe('categories');
    expect(s.match.draft).toBeNull();
    expect(s.match.categories.player).toHaveLength(5);
  });

  it('gives a stored state from before the draft (no draft field) its old path', async () => {
    catalog.ids = [];
    const pack = await deal();
    const s = startMatch(2, pack, 0);
    const legacy = { ...s, match: { ...s.match } };
    delete (legacy.match as { draft?: unknown }).draft;
    expect(step(legacy, pack).match.stage).toBe('categories');
  });

  it('takes no ban in the lead-in before the clock (a late double tap), and hides who kicks off', async () => {
    const pack = await deal();
    const s = toBan(pack);
    const opens = s.deadline - DRAFT_BAN_MS;
    expect(applyCommand(s, pack, 0, { type: 'ban', categoryId: pack.draft!.pool[1] }, opens - 1).error).toBe('rejected');
    for (const seat of [0, 1]) expect(viewOf(s, pack, seat, 'en').match.kickoff).toBe('player');
    expect(applyCommand(s, pack, 0, { type: 'ban', categoryId: pack.draft!.pool[1] }, opens).error).toBeUndefined();
  });

  it('gives the open bans their whole window back after an outage, keeping what is locked in; the reveal and the deal only move on', async () => {
    const pack = await deal();
    let s = toBan(pack);
    s = banAt(s, pack, 0, 2).state;
    const late = s.deadline + 20_000;
    const back = afterOutage(s, late);
    expect(back.deadline).toBe(late + DRAFT_LEAD_MS + DRAFT_BAN_MS);
    expect(draftOf(back).bans.player).toEqual([pack.draft!.pool[2]]);
    expect(draftOf(back).step).toBe('ban');
    // The deal is not replayed from its start: it ends as far ahead as any other running step after an outage.
    const dealing = step(allBans(pack), pack);
    const after = afterOutage(dealing, dealing.deadline + 9_000);
    expect(draftOf(after).hands).toEqual(draftOf(dealing).hands);
    expect(after.deadline).toBeGreaterThan(dealing.deadline + 9_000);
    expect(after.deadline).toBeLessThan(dealing.deadline + 9_000 + DRAFT_LEAD_MS + DRAFT_BAN_MS);
  });

  it("shows the rival's record only where the card shows it (5+ answers)", async () => {
    const pack = await deal();
    const pool = pack.draft!.pool;
    pack.draft!.stats = [{ [pool[0]]: [3, 1] }, { [pool[0]]: [3, 1], [pool[1]]: [6, 3] }];
    const v = viewOf(toBan(pack), pack, 0, 'en').match.draft!;
    expect(v.stats.player).toEqual({ [pool[0]]: [3, 1] });
    expect(v.stats.opponent).toEqual({ [pool[1]]: [6, 3] });
  });

  it('a banned category gives no stand-in questions while others are left', async () => {
    const pack = await deal();
    let s = allBans(pack, [4, 5], [4, 6]);
    const banned = [pack.draft!.pool[4], pack.draft!.pool[5], pack.draft!.pool[6]];
    while (s.match.stage !== 'play') s = step(s, pack);
    // Empty the attacker's whole hand of questions: every question then comes from the stand-ins.
    const hand = new Set([...s.match.categories.player, ...s.match.categories.opponent].map((c) => c.id));
    for (const id of banned) expect(hand.has(id)).toBe(false);
    const left = pack.mcqs.filter((q) => !hand.has(q.categoryId));
    // Stand-ins: every banned category's questions and one other question.
    const fallback = [...left.filter((q) => banned.includes(q.categoryId)), left.find((q) => !banned.includes(q.categoryId))!].map((q) => q.id);
    const thin = { ...pack, mcqs: left, fallback };
    const m = viewOf(s, pack, 0, 'en').match;
    const seat = m.possession.attacker === 'player' ? 0 : 1;
    const own = viewOf(s, pack, seat, 'en').match.categories.player[0].id;
    s = applyCommand(s, thin, seat, { type: 'category', round: s.match.round, categoryId: own }, s.deadline - 4000).state;
    // The pick is shown first; the question opens after it.
    expect(s.match.battleStep).toBe('categoryShown');
    s = step(s, thin);
    expect(banned).not.toContain(s.match.mcq!.question.categoryId);
  });

  it("a bot makes its two bans one after the other — the rival's best categories by their record, never one twice — and nothing else", async () => {
    const pack = await deal([HUMAN, BOT]);
    const pool = pack.draft!.pool;
    // The human's record: two clear bests.
    pack.draft!.stats[0] = { [pool[9]]: [20, 19], [pool[2]]: [20, 17], [pool[5]]: [20, 4] };
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.3);
    try {
      let s = toBan(pack);
      const driver = { planned: new Map<string, number>() } as never;
      let now = s.deadline - DRAFT_BAN_MS;
      const sent: Array<{ type: string; categoryId?: string }> = [];
      for (let i = 0; i < 28; i += 1) {
        now += 500;
        const cmd = zoneBotInternals.decide(viewOf(s, pack, 1, 'en'), pack, driver, now);
        if (!cmd) continue;
        sent.push(cmd as { type: string; categoryId?: string });
        const res = applyCommand(s, pack, 1, cmd, now);
        expect(res.error).toBeUndefined();
        s = res.state;
      }
      expect(sent.map((c) => c.type)).toEqual(['ban', 'ban']);
      expect(sent.map((c) => c.categoryId)).toEqual([pool[9], pool[2]]);
      expect(draftOf(s).bans.opponent).toEqual([pool[9], pool[2]]);
    } finally {
      random.mockRestore();
    }
  });

  it('the ban reveal and the deal last their time', async () => {
    const pack = await deal();
    let s = banAt(toBan(pack), pack, 0, 3).state;
    const t = s.deadline;
    s = step(s, pack);
    expect(s.deadline).toBe(t + DRAFT_BAN_REVEAL_MS);
    s = step(s, pack);
    expect(s.deadline).toBe(t + DRAFT_BAN_REVEAL_MS + DRAFT_DEAL_MS);
    expect(step(s, pack).match.stage).toBe('lineup');
    expect(DRAFT_BANS).toBe(2);
  });
});
