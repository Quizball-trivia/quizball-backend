import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DRAFT_BAN_REVEAL_MS, DRAFT_DONE_MS, DRAFT_LEAD_MS, DRAFT_ORDER, DRAFT_TURN_MS, draftAvailable, draftTurnSide, type DraftState,
} from '../../src/modules/room/games/zone-match/engine/zoneMatch.machine.js';
import { HIDDEN_BAN } from '../../src/modules/room/games/zone-match/engine/zoneMatch.view.js';
import {
  IDLE_FORFEIT_MS, afterOutage, applyCommand, startMatch, tick, viewOf, zoneMatchPackSchema, type ZoneMatchContent, type ZoneMatchState,
} from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { ZONE_MATCH_DRAFT_VERSION, zoneMatchRoomEngine } from '../../src/modules/room/games/zone-match/zone-match.room.js';
import { clientCanPlay, roomEngineFor } from '../../src/modules/room/room.registry.js';
import { roomOptionsToken, roomOptionsVersion } from '../../src/realtime/client-games.js';
import type { RoomPoolItem } from '../../src/modules/room/room.repo.js';

// The catalog and the stats store are the database's; here they are invented stand-ins.
const { catalog, stats } = vi.hoisted(() => ({ catalog: { ids: [] as string[] }, stats: vi.fn() }));
vi.mock('../../src/modules/room/games/zone-match/zone-match.categories.js', () => ({
  zoneCategoryCatalog: { get: async () => ({ categories: catalog.ids.map((id) => ({ id })), ready: true, choosable: catalog.ids.length >= 12 }) },
}));
vi.mock('../../src/modules/room/room.category-stats.js', () => ({ getCategoryStats: (...args: unknown[]) => stats(...args) }));

// Invented content only (the repo is public): made-up categories, questions and numbers.
const text = (t: string) => ({ en: t });
const CATS = Array.from({ length: 20 }, (_, i) => ({ id: `cat${i}`, name: text(`Category ${i}`), imageUrl: null, icon: null }));
const DIFFS = ['easy', 'medium', 'hard'] as const;
type Row = RoomPoolItem & { tag: 'mcq' | 'numeric'; cat?: string };
const mcqRows = (cats: typeof CATS, n = 30): Row[] => cats.flatMap((c) =>
  Array.from({ length: n }, (_, q) => ({
    item_id: `${c.id}-q${q}`, difficulty: DIFFS[q % 3], tag: 'mcq' as const, cat: c.id, seen_at: q < 3 ? '2026-11-20T00:00:00Z' : null,
    payload: { category: c, prompt: text(`Made-up question ${q} of ${c.id}`), options: [text('a'), text('b'), text('c'), text('d')], correctIndex: q % 4 },
  })));
const NUMS: Row[] = Array.from({ length: 30 }, (_, n) => ({
  item_id: `num${n}`, difficulty: DIFFS[n % 3], tag: 'numeric' as const, seen_at: null,
  payload: { prompt: text(`Invented number ${n}?`), unit: text('units'), value: n * 3, precision: 0 },
}));
const POOL = [...mcqRows(CATS), ...NUMS];

/** The repo's contract: per difficulty (per category and difficulty when categories are given), of one tag, unseen first. */
const pickFrom = (pool: Row[]) => async (wanted: Record<string, number>, tag?: string, opts?: { categories?: string[] | null }) => {
  const rows = pool.filter((r) => r.tag === tag && (!opts?.categories || (r.cat && opts.categories.includes(r.cat))));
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
  const dealt = await zoneMatchRoomEngine.deal(pickFrom(pool), null, 2, { locales: ['en'], unknownLocale: false, players, maxVersion: 4 });
  expect(dealt).not.toBeNull();
  return zoneMatchPackSchema.parse(dealt!.content);
}

beforeEach(() => {
  catalog.ids = CATS.map((c) => c.id);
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
    catalog.ids = CATS.slice(0, 11).map((c) => c.id);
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
    expect(zoneMatchPackSchema.safeParse({ ...pack, draft: { ...d, stats: [{ [d.pool[0]]: [3, 4] }, {}] } }).success).toBe(false);
  });

  it('new matches are version 4, drawn only by a tab declaring zone_match@4; rooms ask only @2 (they draft when everyone can); 1 and 2 still load', () => {
    expect(zoneMatchRoomEngine.version).toBe(4);
    expect(ZONE_MATCH_DRAFT_VERSION).toBe(4);
    // A development tab of the pre-search pick declared @3 and has no draft screen.
    expect(clientCanPlay('zone_match', ['zone_match', 'zone_match@2', 'zone_match@3'], 4)).toBe(false);
    expect(clientCanPlay('zone_match', ['zone_match', 'zone_match@2', 'zone_match@4'], 4)).toBe(true);
    for (const v of [1, 2, 4]) expect(roomEngineFor('zone_match', v)).toBeTruthy();
    expect(roomOptionsVersion({ room_game: 'zone_match', room_options: null })).toBe(2);
    expect(roomOptionsToken({ room_game: 'zone_match', room_options: null })).toBe('zone_match@2');
  });

  it('deals the draft only when every human seat can draw it: else (or unchecked) the random deal, version 2', async () => {
    for (const maxVersion of [2, undefined]) {
      const dealt = await zoneMatchRoomEngine.deal(pickFrom(POOL), null, 2, { locales: ['en'], unknownLocale: false, players: [HUMAN, OTHER], ...(maxVersion ? { maxVersion } : {}) });
      expect(dealt).not.toBeNull();
      const pack = zoneMatchRoomEngine.parseContent(dealt!.content)!;
      expect(pack.draft).toBeUndefined();
      expect(zoneMatchRoomEngine.versionForContent!(pack)).toBe(2);
    }
  });
});

describe('zone match draft: the rules', () => {
  it('opens with a ban after the showdown, each seat with an 8 s clock after the lead-in', async () => {
    const pack = await deal();
    const s = toBan(pack);
    expect(s.match.stage).toBe('draft');
    expect(draftOf(s).step).toBe('ban');
    const showdownEnd = startMatch(2, pack, 0).deadline;
    expect(s.deadline).toBe(showdownEnd + DRAFT_LEAD_MS + DRAFT_TURN_MS);
  });

  it("hides a seat's ban from the other until both are in (views and their serialized form), then shows both", async () => {
    const pack = await deal();
    let s = toBan(pack);
    const [mine, theirs] = [pack.draft!.pool[3], pack.draft!.pool[7]];
    s = applyCommand(s, pack, 0, { type: 'ban', categoryId: mine }, s.deadline - 5000).state;
    const rival = viewOf(s, pack, 1, 'en');
    expect(rival.match.draft!.bans.opponent).toBe(HIDDEN_BAN);
    // Whatever was banned, the rival's whole view is the same (and the same after a save and reload).
    const other = applyCommand(toBan(pack), pack, 0, { type: 'ban', categoryId: pack.draft!.pool[11] }, s.deadline - 5000).state;
    const reloaded = JSON.parse(JSON.stringify(other)) as ZoneMatchState;
    expect(JSON.stringify(viewOf(reloaded, pack, 1, 'en'))).toBe(JSON.stringify(rival));
    // And for the other seat banning first.
    const fromOne = (id: string) => JSON.stringify(viewOf(applyCommand(toBan(pack), pack, 1, { type: 'ban', categoryId: id }, s.deadline - 5000).state, pack, 0, 'en'));
    expect(fromOne(pack.draft!.pool[1])).toBe(fromOne(pack.draft!.pool[9]));
    expect(viewOf(s, pack, 0, 'en').match.draft!.bans.player).toBe(mine);
    // A second ban from the same seat is refused.
    expect(applyCommand(s, pack, 0, { type: 'ban', categoryId: theirs }, s.deadline - 4000).error).toBe('rejected');
    s = applyCommand(s, pack, 1, { type: 'ban', categoryId: theirs }, s.deadline - 4000).state;
    expect(draftOf(s).step).toBe('banReveal');
    for (const seat of [0, 1]) {
      const bans = viewOf(s, pack, seat, 'en').match.draft!.bans;
      expect(bans.player).toBe(seat === 0 ? mine : theirs);
      expect(bans.opponent).toBe(seat === 0 ? theirs : mine);
    }
  });

  it("bans for a seat whose clock ran out: the rival's best category by the rival's record", async () => {
    const pack = await deal();
    const best = pack.draft!.pool[9];
    pack.draft!.stats[1] = { [best]: [10, 9], [pack.draft!.pool[2]]: [10, 5], [pack.draft!.pool[4]]: [3, 3] };
    let s = toBan(pack);
    s = applyCommand(s, pack, 1, { type: 'ban', categoryId: pack.draft!.pool[0] }, s.deadline - 3000).state;
    s = step(s, pack);
    expect(draftOf(s).bans.player).toBe(best);
    expect(draftOf(s).auto.player).toEqual([best]);
  });

  it('removes one category when both ban the same', async () => {
    const pack = await deal();
    let s = toBan(pack);
    const id = pack.draft!.pool[5];
    s = applyCommand(s, pack, 0, { type: 'ban', categoryId: id }, s.deadline - 5000).state;
    s = applyCommand(s, pack, 1, { type: 'ban', categoryId: id }, s.deadline - 5000).state;
    s = step(s, pack);
    expect(draftOf(s).step).toBe('pick');
    expect(draftAvailable(draftOf(s))).toHaveLength(13);
  });

  it('runs the picks in snake order, a taken category gone for the other, stale and out-of-turn picks refused', async () => {
    const pack = await deal();
    let s = toBan(pack);
    s = applyCommand(s, pack, 0, { type: 'ban', categoryId: pack.draft!.pool[0] }, s.deadline - 5000).state;
    s = applyCommand(s, pack, 1, { type: 'ban', categoryId: pack.draft!.pool[1] }, s.deadline - 5000).state;
    s = step(s, pack);
    const d0 = draftOf(s);
    const seatOf = (side: string) => (side === 'player' ? 0 : 1);
    const sides = DRAFT_ORDER.map((slot) => (slot === 0 ? d0.firstPick : d0.firstPick === 'player' ? 'opponent' : 'player'));
    const first = d0.firstPick;
    const second = first === 'player' ? 'opponent' : 'player';
    // Snake: A B B A A B B A A B.
    expect(sides).toEqual([first, second, second, first, first, second, second, first, first, second]);
    let taken: string | null = null;
    for (let turn = 0; turn < DRAFT_ORDER.length; turn += 1) {
      const d = draftOf(s);
      expect(d.turn).toBe(turn);
      expect(draftTurnSide(d)).toBe(sides[turn]);
      const seat = seatOf(sides[turn]);
      const now = s.deadline - 6000;
      expect(applyCommand(s, pack, 1 - seat, { type: 'draftPick', turn, categoryId: draftAvailable(d)[0] }, now).error).toBe('rejected');
      expect(applyCommand(s, pack, seat, { type: 'draftPick', turn: turn + 1, categoryId: draftAvailable(d)[0] }, now).error).toBe('stale');
      if (taken) expect(applyCommand(s, pack, seat, { type: 'draftPick', turn, categoryId: taken }, now).error).toBe('rejected');
      expect(applyCommand(s, pack, seat, { type: 'draftPick', turn, categoryId: pack.draft!.pool[0] }, now).error).toBe('rejected');
      taken = draftAvailable(d)[0];
      s = applyCommand(s, pack, seat, { type: 'draftPick', turn, categoryId: taken }, now).state;
      if (turn < DRAFT_ORDER.length - 1) expect(s.deadline).toBe(now + DRAFT_LEAD_MS + DRAFT_TURN_MS);
    }
    const d = draftOf(s);
    expect(d.step).toBe('done');
    // The last pick was made 6 s before its turn's deadline; it lands, then the reveal.
    expect(s.deadline).toBe(s.lastMoveAt[seatOf(sides[9])] + DRAFT_DONE_MS);
    s = step(s, pack);
    expect(s.match.stage).toBe('categories');
    for (const seat of [0, 1]) {
      const v = viewOf(s, pack, seat, 'en').match;
      const mineSide = seat === 0 ? 'player' : 'opponent';
      expect(v.categories.player.map((c) => c.id)).toEqual(d.picks[mineSide]);
      expect(new Set([...v.categories.player, ...v.categories.opponent].map((c) => c.id)).size).toBe(10);
    }
  });

  it('auto-picks the best remaining category by the side\'s own record (else at random) when its clock runs out', async () => {
    const pack = await deal();
    const pool = pack.draft!.pool;
    pack.draft!.stats = [{ [pool[6]]: [8, 7], [pool[8]]: [12, 6] }, { [pool[6]]: [20, 20], [pool[9]]: [100, 73], [pool[10]]: [15, 11] }];
    let s = toBan(pack);
    s = step(step(s, pack), pack);
    const d = draftOf(s);
    expect(d.step).toBe('pick');
    // Neither banned: each was banned for (the rival's best).
    expect(d.auto.player).toHaveLength(1);
    expect(d.auto.opponent).toHaveLength(1);
    for (let turn = 0; turn < DRAFT_ORDER.length; turn += 1) s = step(s, pack);
    const done = draftOf(s);
    expect(done.step).toBe('done');
    expect(done.picks.player).toHaveLength(5);
    expect(done.picks.opponent).toHaveLength(5);
    expect(done.auto.player.length + done.auto.opponent.length).toBe(12);
    // Both clocks ban from the whole pool: each side's best is pool[6], so one category goes (as two hand bans would).
    expect(done.bans.player).toBe(pool[6]);
    expect(done.bans.opponent).toBe(pool[6]);
    // Each side's first pick is its best left: seat 0 pool[8]; seat 1 pool[10] (11/15 beats 73/100 on the exact share).
    expect(done.picks.player[0]).toBe(pool[8]);
    expect(done.picks.opponent[0]).toBe(pool[10]);
  });

  it('replays the same draft from the same commands (seeded chance)', async () => {
    const pack = await deal();
    const run = () => {
      let s = toBan(pack);
      while (s.match.stage === 'draft') s = step(s, pack);
      return s.match;
    };
    expect(run().categories).toEqual(run().categories);
  });

  it('never idles anyone out in the draft, and restarts both idle clocks when it ends', async () => {
    const pack = await deal();
    let s = toBan(pack);
    expect(viewOf(s, pack, 0, 'en').idleForfeitAt).toBeNull();
    // A whole draft with nobody acting, then more time than the idle limit: still on (auto-bans and auto-picks).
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

  it('takes no ban or pick in the lead-in before its clock (a late double tap), and hides who kicks off', async () => {
    const pack = await deal();
    let s = toBan(pack);
    const opens = s.deadline - DRAFT_TURN_MS;
    expect(applyCommand(s, pack, 0, { type: 'ban', categoryId: pack.draft!.pool[1] }, opens - 1).error).toBe('rejected');
    for (const seat of [0, 1]) expect(viewOf(s, pack, seat, 'en').match.kickoff).toBe('player');
    s = applyCommand(s, pack, 0, { type: 'ban', categoryId: pack.draft!.pool[1] }, opens).state;
    s = applyCommand(s, pack, 1, { type: 'ban', categoryId: pack.draft!.pool[2] }, opens).state;
    s = step(s, pack);
    const side = draftTurnSide(draftOf(s))!;
    const seat = side === 'player' ? 0 : 1;
    const pickOpens = s.deadline - DRAFT_TURN_MS;
    const id = draftAvailable(draftOf(s))[0];
    expect(applyCommand(s, pack, seat, { type: 'draftPick', turn: 0, categoryId: id }, pickOpens - 1).error).toBe('rejected');
    expect(applyCommand(s, pack, seat, { type: 'draftPick', turn: 0, categoryId: id }, pickOpens).error).toBeUndefined();
  });

  it('gives an open pick its whole window back after an outage', async () => {
    const pack = await deal();
    const s = step(step(toBan(pack), pack), pack);
    expect(draftOf(s).step).toBe('pick');
    const late = s.deadline + 9_000;
    const back = afterOutage(s, late);
    expect(back.deadline).toBe(late + DRAFT_LEAD_MS + DRAFT_TURN_MS);
    expect(draftOf(back).turn).toBe(0);
  });

  it('gives an open ban or pick its whole window back after an outage, keeping what is locked in', async () => {
    const pack = await deal();
    let s = toBan(pack);
    s = applyCommand(s, pack, 0, { type: 'ban', categoryId: pack.draft!.pool[2] }, s.deadline - 5000).state;
    const late = s.deadline + 20_000;
    const back = afterOutage(s, late);
    expect(back.deadline).toBe(late + DRAFT_LEAD_MS + DRAFT_TURN_MS);
    expect(draftOf(back).bans.player).toBe(pack.draft!.pool[2]);
    expect(draftOf(back).step).toBe('ban');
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
    let s = toBan(pack);
    const banned = pack.draft!.pool[4];
    s = applyCommand(s, pack, 0, { type: 'ban', categoryId: banned }, s.deadline - 5000).state;
    s = applyCommand(s, pack, 1, { type: 'ban', categoryId: banned }, s.deadline - 5000).state;
    while (s.match.stage !== 'play') s = step(s, pack);
    // Empty the attacker's whole hand of questions: every question then comes from the stand-ins.
    const hand = new Set([...s.match.categories.player, ...s.match.categories.opponent].map((c) => c.id));
    const left = pack.mcqs.filter((q) => !hand.has(q.categoryId));
    // Stand-ins: the banned category's ten and one other question.
    const fallback = [...left.filter((q) => q.categoryId === banned), left.find((q) => q.categoryId !== banned)!].map((q) => q.id);
    const thin = { ...pack, mcqs: left, fallback };
    const m = viewOf(s, pack, 0, 'en').match;
    const seat = m.possession.attacker === 'player' ? 0 : 1;
    const own = viewOf(s, pack, seat, 'en').match.categories.player[0].id;
    s = applyCommand(s, thin, seat, { type: 'category', round: s.match.round, categoryId: own }, s.deadline - 4000).state;
    expect(s.match.mcq!.question.categoryId).not.toBe(banned);
  });

  it('the ban reveal lasts its time, the last pick lands before the reveal', async () => {
    const pack = await deal();
    let s = toBan(pack);
    const t = s.deadline;
    s = step(s, pack);
    expect(s.deadline).toBe(t + DRAFT_BAN_REVEAL_MS);
    let lastTurnEnd = 0;
    while (draftOf(s).step !== 'done') {
      lastTurnEnd = s.deadline;
      s = step(s, pack);
    }
    expect(s.deadline).toBe(lastTurnEnd + DRAFT_DONE_MS);
    expect(step(s, pack).match.stage).toBe('categories');
  });
});
