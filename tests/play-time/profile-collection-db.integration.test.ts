import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (a schema clone with every migration applied, plus the store catalogue and seasons):
 *   PROFILE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_profile_test
 * The Season 3 profile reads (changelog 4b27): the earn-only Collection and its visibility, play time from the
 * game tables (back-fill, caps, walk-outs, draws, purge-proof history, fencing). Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.PROFILE_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.PROFILE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_profile_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local profile test database required');

const { config } = await import('../../src/core/config.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');
const { resetOwnedSharesForTests } = await import('../../src/modules/items/items.ownership.js');
const { setRoadEnabledForTests } = await import('../../src/modules/season-road/season-road.flags.js');
const { collectionFor, playStatsResponse, setProfileSettings, getProfileSettings, resetCollectionCacheForTests } = await import('../../src/modules/profile-items/profile-collection.service.js');
const { rebuildPlayTime, playStatsFor, resetPlayStatsCacheForTests } = await import('../../src/modules/play-time/play-time.service.js');
const { playTimeRepo } = await import('../../src/modules/play-time/play-time.repo.js');
const { rollup } = await import('../../src/modules/play-time/play-time.rules.js');

const MIN = 60_000;
const DAY = 86_400_000;

const newUser = async (opts: { ai?: boolean; guest?: boolean } = {}) => {
  const id = randomUUID();
  await db.sql`
    INSERT INTO users (id, nickname, is_ai, ai_kind, is_guest, avatar_customization)
    VALUES (${id}, ${`pf-${id.slice(0, 8)}`}, ${opts.ai ?? false}, ${opts.ai ? 'persistent' : null}, ${opts.guest ?? false}, ${db.sql.json({ skin: 'skin_male_white' })})`;
  return id;
};
const give = async (userId: string, ...slugs: string[]) => {
  for (const slug of slugs) {
    await db.sql`INSERT INTO user_inventory (user_id, product_id) SELECT ${userId}, id FROM store_products WHERE slug = ${slug} ON CONFLICT DO NOTHING`;
  }
};
const befriend = async (a: string, b: string) => {
  const [low, high] = [a, b].sort();
  await db.sql`INSERT INTO friendships (user_low_id, user_high_id) VALUES (${low}, ${high})`;
};

/** A completed room match; `seats` in seat order with their place, leave time and the standings' withdrawn flag. */
const roomMatch = async (game: string, start: Date, end: Date, seats: Array<{ userId: string; place: number | null; leftAt?: Date; withdrawn?: boolean }>, opts: { standings?: boolean; status?: string } = {}) => {
  const id = randomUUID();
  const standings = seats.map((s, seat) => ({ seat, place: s.place, points: 0, userId: s.userId, roundWins: 0, withdrawn: s.withdrawn ?? false }));
  await db.sql`
    INSERT INTO room_matches (id, game, engine_version, status, state, result, started_at, ended_at)
    VALUES (${id}, ${game}, 1, ${opts.status ?? 'completed'}, '{}'::jsonb, ${db.sql.json(opts.standings === false ? {} : { reason: 'score', standings })}, ${start}, ${end})`;
  for (const [seat, s] of seats.entries()) {
    await db.sql`
      INSERT INTO room_seats (match_id, user_id, slot, seat, admitted, is_guest, active, place, left_at)
      VALUES (${id}, ${s.userId}, ${seat}, ${seat}, true, false, false, ${s.place}, ${s.leftAt ?? null})`;
  }
  return id;
};
const tenableRun = async (userId: string, start: Date, end: Date | null) => {
  await db.sql`
    INSERT INTO tenable_runs (id, user_id, day, ranked, content_version, state, done, score, lives, completed_at, closes_at, created_at)
    VALUES (${randomUUID()}, ${userId}, ${start.toISOString().slice(0, 10)}, false, 1, '{}'::jsonb, ${end !== null}, ${end === null ? null : 5}, ${end === null ? null : 1}, ${end}, ${new Date(start.getTime() + DAY)}, ${start})`;
};
const duel = async (game: string, start: Date, end: Date, a: { userId: string; outcome: string }, b: { userId: string; outcome: string }, leftSeat?: number) => {
  const id = randomUUID();
  await db.sql`
    INSERT INTO duel_matches (id, game, engine_version, status, state, result, started_at, ended_at)
    VALUES (${id}, ${game}, 1, 'completed', '{}'::jsonb, ${db.sql.json(leftSeat === undefined ? { reason: 'score' } : { reason: 'forfeit', leftSeat })}, ${start}, ${end})`;
  await db.sql`INSERT INTO duel_participants (match_id, seat, user_id, outcome, active) VALUES (${id}, 0, ${a.userId}, ${a.outcome}, false), (${id}, 1, ${b.userId}, ${b.outcome}, false)`;
};
const legacyMatch = async (mode: string, variant: string, start: Date, end: Date, players: string[], winner: string | null) => {
  const id = randomUUID();
  await db.sql`
    INSERT INTO matches (id, mode, status, game_variant, started_at, ended_at, winner_user_id, is_dev)
    VALUES (${id}, ${mode}, 'completed', ${variant}, ${start}, ${end}, ${winner}, false)`;
  for (const [seat, userId] of players.entries()) await db.sql`INSERT INTO match_players (match_id, user_id, seat) VALUES (${id}, ${userId}, ${seat + 1})`;
};

const gameOf = (stats: Awaited<ReturnType<typeof playStatsFor>>, game: string) => stats.games.find((g) => g.game === game);

describe.skipIf(!url)('Season 3 profile: collection, play time (real Postgres)', () => {
  beforeAll(() => {
    config.SEASON3_PROFILE_ENABLED = true;
    config.SEASON3_ITEMS_ENABLED = true;
    setBadgesModeForTests('on');
  });
  beforeEach(() => {
    resetCollectionCacheForTests();
    resetPlayStatsCacheForTests();
    resetOwnedSharesForTests();
    config.SEASON3_PROFILE_ENABLED = true;
  });
  afterAll(async () => {
    config.SEASON3_PROFILE_ENABLED = false;
    config.SEASON3_ITEMS_ENABLED = false;
    setBadgesModeForTests(null);
    await db.sql.end();
  });

  describe('collection', () => {
    it('earn-only collectibles only: bought items and consumables never listed; earned marked owned; no purchase data', async () => {
      const owner = await newUser();
      const viewer = await newUser();
      await give(owner, 'avatar_jersey_liverpool', 'zm_ball_aztec86', 'avatar_socks_matchday', 'avatar_socks_red', 'zm_helpline_fifty');
      await give(viewer, 'avatar_socks_matchday');
      const res = await collectionFor(viewer, owner, { filter: 'all', scope: 'owned', offset: 0, limit: 48 });
      expect(res.visible).toBe(true);
      expect(res.items.map((e) => e.key)).toEqual(['p:avatar_socks_matchday']);
      expect(res.items[0]).toMatchObject({ slot: 'kit', part: 'socks', owned: true, earnedOnly: true, rarity: 'epic', price: null, viewerOwns: true });
      expect(res.items[0]!.path).toMatchObject({ source: 'badge', badge: 'on_fire' });
      const kit = await collectionFor(viewer, owner, { filter: 'all', scope: 'all', slot: 'kit', offset: 0, limit: 60 });
      expect(kit.items[0]).toMatchObject({ key: 'p:avatar_socks_matchday', owned: true });
      expect(kit.items.some((e) => e.key === 'p:avatar_socks_ever_present_s3' && !e.owned)).toBe(true);
      const everything = await collectionFor(owner, owner, { filter: 'all', scope: 'all', offset: 0, limit: 60 });
      expect(everything.items.every((e) => e.earnedOnly)).toBe(true);
      expect(everything.items.some((e) => ['p:avatar_jersey_liverpool', 'p:zm_ball_aztec86', 'p:avatar_socks_red'].includes(e.key))).toBe(false);
      expect(everything.summary!.owned).toBe(1);
      expect(everything.summary!.bySlot.jersey?.total ?? 0).toBeLessThan(10);
      const text = JSON.stringify(everything);
      for (const word of ['acquired', 'quantity', 'purchase', 'coins_spent', 'zm_helpline', 'avatar_jersey_liverpool']) expect(text).not.toContain(word);
    }, 20_000); // the first read loads the catalogue and the badge tables cold

    // Owner 12-21: the Season Road and Pass are hidden until finished. Nothing of the Road is offered while it is off.
    it('Road off: its items and titles are not listed unless already held; Road live: they are', async () => {
      const owner = await newUser();
      const holder = await newUser();
      await give(holder, 'zm_ball_season3_road');
      const all = async (userId: string) => {
        resetCollectionCacheForTests();
        return (await collectionFor(userId, userId, { filter: 'all', scope: 'all', offset: 0, limit: 200 })).items;
      };
      const roadTitles = ['tl:season_regular', 'tl:halfway_hero', 'tl:road_finisher'];
      const off = await all(owner);
      expect(off.filter((e) => e.path?.source === 'road')).toEqual([]);
      expect(off.filter((e) => roadTitles.includes(e.key))).toEqual([]);
      expect(JSON.stringify(off)).not.toContain('road_title');
      // A Road item a member already holds is theirs: it stays, and only that one.
      expect((await all(holder)).filter((e) => e.path?.source === 'road').map((e) => [e.key, e.owned])).toEqual([['p:zm_ball_season3_road', true]]);
      setRoadEnabledForTests(true);
      config.SEASON3_REWARDS_ENABLED = true;
      try {
        const on = await all(owner);
        expect(on.some((e) => e.key === 'p:zm_ball_season3_road' && !e.owned && e.path?.source === 'road')).toBe(true);
        expect(on.filter((e) => roadTitles.includes(e.key)).map((e) => e.key).sort()).toEqual([...roadTitles].sort());
      } finally {
        setRoadEnabledForTests(null);
        config.SEASON3_REWARDS_ENABLED = false;
        resetCollectionCacheForTests();
      }
    });

    it('tier frames are listed only for a member who already holds one (frames are not tied to rank)', async () => {
      const holder = await newUser();
      const other = await newUser();
      await give(holder, 'avatar_frame_season_captain');
      const tierFrames = async (id: string) =>
        (await collectionFor(id, id, { filter: 'all', slot: 'frame', scope: 'all', offset: 0, limit: 60 })).items
          .filter((e) => e.path?.source === 'season_tier').map((e) => [e.key, e.owned]);
      expect(await tierFrames(other)).toEqual([]);
      expect(await tierFrames(holder)).toEqual([['p:avatar_frame_season_captain', true]]);
    });

    it('pages a slot and keeps the header read small', async () => {
      const owner = await newUser();
      await give(owner, 'avatar_socks_matchday');
      const first = await collectionFor(owner, owner, { filter: 'all', scope: 'all', offset: 0, limit: 2 });
      expect(first.items).toHaveLength(2);
      expect(first.nextOffset).toBe(2);
      const head = await collectionFor(owner, owner, { filter: 'all', scope: 'all', offset: 0, limit: 0 });
      expect(head.items).toEqual([]);
      expect(head.summary!.owned).toBe(1);
      expect(head.summary!.total).toBeGreaterThan(10);
    });

    it('visibility: everyone / friends / only me, checked on every read (never cached per viewer)', async () => {
      const owner = await newUser();
      const friend = await newUser();
      const stranger = await newUser();
      await befriend(owner, friend);
      await give(owner, 'zm_ball_aztec86');
      const sees = async (viewer: string) => (await collectionFor(viewer, owner, { filter: 'all', scope: 'all', offset: 0, limit: 48 })).visible;
      expect([await sees(stranger), await sees(friend), await sees(owner)]).toEqual([true, true, true]);
      await setProfileSettings(owner, { collectionVisibility: 'friends' });
      expect([await sees(stranger), await sees(friend), await sees(owner)]).toEqual([false, true, true]);
      await setProfileSettings(owner, { collectionVisibility: 'only_me' });
      expect([await sees(stranger), await sees(friend), await sees(owner)]).toEqual([false, false, true]);
      const hidden = await collectionFor(stranger, owner, { filter: 'all', scope: 'all', offset: 0, limit: 48 });
      expect(hidden).toEqual({ visibility: 'only_me', visible: false, summary: null, items: [], nextOffset: null });
      // Stats keep their own setting.
      expect((await playStatsResponse(stranger, owner)).visible).toBe(true);
      await setProfileSettings(owner, { statsVisibility: 'only_me' });
      expect(await playStatsResponse(stranger, owner)).toEqual({ visibility: 'only_me', visible: false });
      expect((await playStatsResponse(owner, owner)).visible).toBe(true);
      expect(await getProfileSettings(owner)).toEqual({ collectionVisibility: 'only_me', statsVisibility: 'only_me' });
    });

    it('bots show what they wear, never an earned item; guests and partners have no public collection', async () => {
      const bot = await newUser({ ai: true });
      const guest = await newUser({ guest: true });
      const viewer = await newUser();
      await give(bot, 'zm_ball_aztec86', 'avatar_socks_matchday');
      const res = await collectionFor(viewer, bot, { filter: 'all', scope: 'owned', offset: 0, limit: 48 });
      expect(res.visible).toBe(true);
      expect(res.items).toEqual([]);
      const kit = await collectionFor(viewer, bot, { filter: 'all', scope: 'all', slot: 'kit', offset: 0, limit: 60 });
      expect(kit.items.find((e) => e.key === 'p:avatar_socks_matchday')).toMatchObject({ owned: false });
      await expect(collectionFor(viewer, guest, { filter: 'all', scope: 'all', offset: 0, limit: 48 })).rejects.toMatchObject({ statusCode: 404 });
    });

    it('Iconic serial: the order members qualified in, "of N" once its season closed', async () => {
      const [a, b, c] = [await newUser(), await newUser(), await newUser()];
      const [product] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_products WHERE slug = 'profile_stadium_rio'`;
      await db.sql`DELETE FROM item_grant_receipts WHERE product_id = ${product!.id}`;
      for (const [i, u] of [b, a, c].entries()) {
        const [grant] = await db.sql<Array<{ id: string }>>`
          INSERT INTO badge_grants (user_id, badge_key, scope_key, grade, rule_version, occurred_at)
          VALUES (${u}, 'top_fan', ${`G:${randomUUID().slice(0, 6)}`}, 1, 1, ${new Date(Date.parse('2026-11-01T00:00:00Z') + i * DAY)}) RETURNING id`;
        // Receipts written in the opposite order: the serial follows the qualifying time, not the receipt.
        await db.sql`INSERT INTO item_grant_receipts (user_id, product_id, source_ref, granted_at) VALUES (${u}, ${product!.id}, ${`grant:${grant!.id}`}, ${new Date(Date.parse('2026-12-01T00:00:00Z') - i * DAY)})`;
        await give(u, 'profile_stadium_rio');
      }
      const serialOf = async (u: string) => (await collectionFor(u, u, { filter: 'all', scope: 'owned', slot: 'stadium', offset: 0, limit: 60 })).items.find((e) => e.key === 'p:profile_stadium_rio')?.serial;
      expect((await serialOf(b))?.no).toBe(1);
      expect((await serialOf(a))?.no).toBe(2);
      expect(await serialOf(c)).toEqual({ no: 3, of: null, season: null });
    });

    it('the public badge cabinet follows the Collection visibility (pins stay public)', async () => {
      const { cabinetHiddenFrom } = await import('../../src/modules/profile-items/profile-collection.service.js');
      const owner = await newUser();
      const friend = await newUser();
      const stranger = await newUser();
      await befriend(owner, friend);
      expect(await cabinetHiddenFrom(stranger, owner)).toBeNull();
      await setProfileSettings(owner, { collectionVisibility: 'friends' });
      expect(await cabinetHiddenFrom(stranger, owner)).toEqual({ pins: ['legacy:debut_match'] });
      expect(await cabinetHiddenFrom(friend, owner)).toBeNull();
      expect(await cabinetHiddenFrom(owner, owner)).toBeNull();
    });

    it('flag off: no endpoint answers', async () => {
      const u = await newUser();
      config.SEASON3_PROFILE_ENABLED = false;
      await expect(collectionFor(u, u, { filter: 'all', scope: 'all', offset: 0, limit: 48 })).rejects.toMatchObject({ statusCode: 403, code: 'feature_disabled' });
      await expect(playStatsResponse(u, u)).rejects.toMatchObject({ statusCode: 403 });
      await expect(setProfileSettings(u, { statsVisibility: 'friends' })).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  describe('play time', () => {
    it('back-fills from the game tables: caps, walk-outs, draws, duels, runs, legacy matches, auction, 2-week window', async () => {
      const me = await newUser();
      const them = await newUser();
      const now = Date.now();
      const at = (daysAgo: number, minute = 0) => new Date(now - daysAgo * DAY + minute * MIN);
      // Quiz Match room, 3 min, a win.
      await roomMatch('zone_match', at(1), at(1, 3), [{ userId: me, place: 1 }, { userId: them, place: 2 }]);
      // Quiz Match room, 30 min → capped at 7:42; a draw (both first).
      await roomMatch('zone_match', at(2), at(2, 30), [{ userId: me, place: 1 }, { userId: them, place: 1 }]);
      // Withdrawn in the standings: a play and a loss, no time.
      await roomMatch('zone_match', at(3), at(3, 4), [{ userId: me, place: 2, withdrawn: true }, { userId: them, place: 1 }]);
      // No standings: left the room a minute before the end → walk-out.
      await roomMatch('tenable', at(20), at(20, 5), [{ userId: me, place: 1, leftAt: at(20, 4) }, { userId: them, place: 2 }], { standings: false });
      // Cancelled: nothing.
      await roomMatch('tenable', at(1), at(1, 5), [{ userId: me, place: 1 }, { userId: them, place: 2 }], { status: 'cancelled' });
      // Duel, 2 min, lost; duel the other side left → my 1 min counts, a win.
      await duel('pistas', at(5), at(5, 2), { userId: me, outcome: 'loss' }, { userId: them, outcome: 'win' });
      await duel('pistas', at(30), at(30, 1), { userId: me, outcome: 'win' }, { userId: them, outcome: 'loss' }, 1);
      // Daily runs: 90 s counted; one left open 3 hours → a play, no time; one unfinished → nothing.
      await tenableRun(me, at(40), at(40, 1.5));
      await tenableRun(me, at(41), at(41, 180));
      await tenableRun(me, at(42), null);
      // Legacy ranked Quiz Match, 4 min, won; Auction played over 3 days → 5-minute estimate.
      await legacyMatch('ranked', 'ranked_sim', at(60), at(60, 4), [me, them], me);
      await legacyMatch('auction', 'auction', at(70), at(67), [me, them], them);

      const stats = await playStatsFor(me);
      expect(stats.pending).toBe(false);
      const qm = gameOf(stats, 'quiz_match')!;
      expect(qm).toMatchObject({ ms: 3 * MIN + 462_000 + 0 + 4 * MIN, recentMs: 3 * MIN + 462_000, plays: 4, wins: 2, decided: 4 });
      expect(gameOf(stats, 'tenable')).toMatchObject({ ms: 0 + 90_000, recentMs: 0, plays: 3, wins: 0, decided: 1 });
      expect(gameOf(stats, 'pistas')).toMatchObject({ ms: 2 * MIN + MIN, plays: 2, wins: 1, decided: 2 });
      expect(gameOf(stats, 'auction')).toMatchObject({ ms: 5 * MIN, plays: 1, wins: 0, decided: 1 });
      expect(stats.mostPlayed).toBe('quiz_match');
      expect(stats.totals.plays).toBe(10);
      expect(stats.totals.ms).toBe(stats.games.reduce((s, g) => s + g.ms, 0));
      expect(stats.since).toBe(new Date(now - 67 * DAY).toISOString().slice(0, 10));
    });

    it('a purge of old game rows never takes counted hours away (days older than 30 are frozen); a rules change rebuilds all', async () => {
      const me = await newUser();
      const now = Date.now();
      await tenableRun(me, new Date(now - 200 * DAY), new Date(now - 200 * DAY + 60_000));
      await tenableRun(me, new Date(now - 2 * DAY), new Date(now - 2 * DAY + 30_000));
      expect(await rebuildPlayTime(me)).toBe(true);
      expect(gameOf(await playStatsFor(me), 'tenable')?.ms).toBe(90_000);
      await db.sql`DELETE FROM tenable_runs WHERE user_id = ${me} AND completed_at < now() - interval '100 days'`;
      await tenableRun(me, new Date(now - DAY), new Date(now - DAY + 10_000));
      expect(await rebuildPlayTime(me)).toBe(true);
      resetPlayStatsCacheForTests();
      expect(gameOf(await playStatsFor(me), 'tenable')).toMatchObject({ ms: 100_000, plays: 3 });
      // A full rebuild (new rules) recounts from what the tables hold now.
      expect(await rebuildPlayTime(me, { full: true })).toBe(true);
      resetPlayStatsCacheForTests();
      expect(gameOf(await playStatsFor(me), 'tenable')).toMatchObject({ ms: 40_000, plays: 2 });
    });

    it('a member not read for over 30 days: the days since the last build are read too', async () => {
      const me = await newUser();
      const now = Date.now();
      await tenableRun(me, new Date(now - 2 * DAY), new Date(now - 2 * DAY + 10_000));
      expect(await rebuildPlayTime(me)).toBe(true);
      await db.sql`UPDATE user_play_time_state SET computed_at = now() - interval '40 days' WHERE user_id = ${me}`;
      await tenableRun(me, new Date(now - 35 * DAY), new Date(now - 35 * DAY + 20_000));
      expect(await rebuildPlayTime(me)).toBe(true);
      resetPlayStatsCacheForTests();
      const stats = await playStatsFor(me);
      expect(gameOf(stats, 'tenable')).toMatchObject({ ms: 30_000, plays: 2 });
      expect(gameOf(stats, 'tenable')?.lastPlayedAt).toBe(new Date(now - 2 * DAY + 10_000).toISOString().slice(0, 10));
    });

    it('fenced: a rebuild whose read started before the last write changes nothing; rebuilding twice is idempotent', async () => {
      const me = await newUser();
      await tenableRun(me, new Date(Date.now() - DAY), new Date(Date.now() - DAY + 20_000));
      const before = await playTimeRepo.clock();
      expect(await rebuildPlayTime(me)).toBe(true);
      const staleRows = rollup(await playTimeRepo.finishedPlays(me, null)).map((r) => ({ ...r, ms: 1 }));
      expect(await playTimeRepo.replace(me, staleRows, 1, null, before)).toBe(false);
      resetPlayStatsCacheForTests();
      expect(gameOf(await playStatsFor(me), 'tenable')?.ms).toBe(20_000);
      expect(await rebuildPlayTime(me, { full: true })).toBe(true);
      const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM user_play_time WHERE user_id = ${me}`;
      expect(n).toBe(1);
    });

    it('legacy matches: the side that forfeited gets a loss and no time', async () => {
      const me = await newUser();
      const them = await newUser();
      const id = randomUUID();
      const start = new Date(Date.now() - DAY);
      await db.sql`
        INSERT INTO matches (id, mode, status, game_variant, started_at, ended_at, winner_user_id, is_dev, state_payload)
        VALUES (${id}, 'ranked', 'completed', 'ranked_sim', ${start}, ${new Date(start.getTime() + 3 * MIN)}, ${them}, false, ${db.sql.json({ winnerDecisionMethod: 'forfeit' })})`;
      await db.sql`INSERT INTO match_players (match_id, user_id, seat) VALUES (${id}, ${me}, 1), (${id}, ${them}, 2)`;
      const stats = await playStatsFor(me);
      expect(gameOf(stats, 'quiz_match')).toMatchObject({ ms: 0, plays: 1, wins: 0, decided: 1 });
      resetPlayStatsCacheForTests();
      expect(gameOf(await playStatsFor(them), 'quiz_match')).toMatchObject({ ms: 3 * MIN, wins: 1 });
    });

    it('an older server never overwrites a rollup built under newer rules', async () => {
      const me = await newUser();
      await tenableRun(me, new Date(Date.now() - DAY), new Date(Date.now() - DAY + 20_000));
      await db.sql`INSERT INTO user_play_time_state (user_id, computed_at, rules_version) VALUES (${me}, now() - interval '1 day', 99)`;
      expect(await playTimeRepo.replace(me, [], 1, null, new Date())).toBe(false);
      const [state] = await db.sql<Array<{ v: number }>>`SELECT rules_version AS v FROM user_play_time_state WHERE user_id = ${me}`;
      expect(state!.v).toBe(99);
      // Reading on the older server answers from the newer rollup, without rebuilding over it.
      expect((await playStatsFor(me)).pending).toBe(false);
      const [after] = await db.sql<Array<{ v: number }>>`SELECT rules_version AS v FROM user_play_time_state WHERE user_id = ${me}`;
      expect(after!.v).toBe(99);
    });

    it('Weekend League: each game answered in counts first question shown → last answer, capped; 1st = won; test events never', async () => {
      const me = await newUser();
      const other = await newUser();
      const now = Date.now();
      const event = async (isTest: boolean) => {
        const [t] = await db.sql<Array<{ id: string }>>`INSERT INTO wl_tournaments (week_key, is_test, status) VALUES (${new Date(Date.UTC(2000 + Math.floor(Math.random() * 900), 0, 1) + Math.floor(Math.random() * 360) * DAY).toISOString().slice(0, 10)}, ${isTest}, 'completed') RETURNING id`;
        await db.sql`INSERT INTO wl_entries (tournament_id, user_id, state) VALUES (${t!.id}, ${me}, 'eliminated'), (${t!.id}, ${other}, 'champion')`;
        return t!.id;
      };
      /** One game: `answers` at these seconds after `start`, each taking 10 s to answer (invented questions). */
      const game = async (tid: string, gi: number, start: number, answers: number[], rank: number | null) => {
        await db.sql`INSERT INTO wl_game_participants (tournament_id, game_index, user_id) VALUES (${tid}, ${gi}, ${me})`;
        if (rank !== null) await db.sql`INSERT INTO wl_game_results (tournament_id, game_index, user_id, score, time_ms_total, rank, advanced) VALUES (${tid}, ${gi}, ${me}, 10, 1000, ${rank}, ${rank === 1})`;
        for (const [qi, sec] of answers.entries()) {
          const [q] = await db.sql<Array<{ question_id: string }>>`
            INSERT INTO wl_questions (tournament_id, game_index, round_index, question_index, kind, payload, evaluation)
            VALUES (${tid}, ${gi}, 0, ${qi}, 'true_false', ${db.sql.json({ text: 'Invented question' })}, '{}'::jsonb) RETURNING question_id`;
          const attempt = randomUUID();
          await db.sql`INSERT INTO wl_question_runs (attempt_id, tournament_id, game_index, round_index, question_index, question_id, status) VALUES (${attempt}, ${tid}, ${gi}, 0, ${qi}, ${q!.question_id}, 'revealed')`;
          await db.sql`
            INSERT INTO wl_answers (attempt_id, user_id, tournament_id, game_index, answer, correct, points, elapsed_ms, time_charge_ms, timing_source, created_at)
            VALUES (${attempt}, ${me}, ${tid}, ${gi}, '{}'::jsonb, true, 1, 10000, 10000, 'server', ${new Date(start + sec * 1000)})`;
        }
      };
      const live = await event(false);
      const start = now - 3 * DAY;
      await game(live, 0, start, [10, 100, 250], 1);         // 0 → 250 s: 250 s, won
      await game(live, 1, start + 3_600_000, [10, 1200], 4); // 0 → 1200 s: capped at 686 s, lost
      const rehearsal = await event(true);
      await game(rehearsal, 0, start, [10, 200], 1);         // a test event: nothing
      const stats = await playStatsFor(me);
      expect(gameOf(stats, 'weekend_league')).toMatchObject({ ms: 250_000 + 686_000, plays: 2, wins: 1, decided: 2 });
    });

    it('titles and badges: held ones per source, the rest listed as not held', async () => {
      const u = await newUser();
      const titles = await collectionFor(u, u, { filter: 'all', scope: 'all', slot: 'title', offset: 0, limit: 60 });
      expect(titles.items.length).toBeGreaterThan(5);
      expect(titles.items.every((e) => !e.owned && e.key.startsWith('tl:') && e.title?.id)).toBe(true);
      expect(titles.items.some((e) => e.title?.id === 'season_1_champion')).toBe(false);
      expect(titles.items.find((e) => e.title?.id === 'never_over')?.path).toMatchObject({ source: 'badge', badge: 'comeback', grade: 2 });
      const badges = await collectionFor(u, u, { filter: 'all', scope: 'all', slot: 'badge', offset: 0, limit: 60 });
      expect(badges.items.some((e) => e.key === 'bl:debut_match' && !e.owned)).toBe(true);
      expect(badges.items.some((e) => e.badge?.badge === 'professor')).toBe(false);
    });

    it('a member with no plays gets empty stats, not an error', async () => {
      const me = await newUser();
      const stats = await playStatsFor(me);
      expect(stats).toMatchObject({ games: [], mostPlayed: null, since: null, totals: { ms: 0, recentMs: 0, plays: 0 }, pending: false });
    });

    it('best tier: the highest placed peak per game; legacy Quiz Match tiers from archived seasons count', async () => {
      const me = await newUser();
      await db.sql`
        INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played, games, wins, draws, losses, peak_rp)
        VALUES ('user', ${me}, 'tenable', 1, 880, 880, 3, 5, 3, 0, 2, 1010), ('user', ${me}, 'pistas', 1, 1250, 1250, 2, 2, 2, 0, 0, 1250)`;
      const [batch] = await db.sql<Array<{ id: string }>>`INSERT INTO ranked_reset_batches (season_number) VALUES (${1000 + Math.floor(Math.random() * 1e6)}) RETURNING id`;
      await db.sql`
        INSERT INTO ranked_profiles_archive (reset_batch_id, user_id, rp, tier, placement_status, placement_required, placement_played, placement_wins,
          placement_perf_sum, placement_points_for_sum, placement_points_against_sum, current_win_streak)
        VALUES (${batch!.id}, ${me}, 4100, 'Captain', 'placed', 3, 3, 2, 0, 0, 0, 0)`;
      await tenableRun(me, new Date(Date.now() - DAY), new Date(Date.now() - DAY + 20_000));
      await legacyMatch('ranked', 'ranked_sim', new Date(Date.now() - DAY), new Date(Date.now() - DAY + MIN), [me], me);
      const stats = await playStatsFor(me);
      expect(gameOf(stats, 'tenable')?.bestTier).toBe('Bench');
      expect(gameOf(stats, 'pistas')).toBeUndefined();
      expect(gameOf(stats, 'quiz_match')?.bestTier).toBe('Captain');
    });
  });
});
