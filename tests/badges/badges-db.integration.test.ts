import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (a schema clone with every migration applied, including badges_core):
 *   BADGES_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_badges_test
 * Grants, facts and counters under retries and concurrency, derived badges, the loadout (frames, stamps, titles, pins),
 * the old-client avatar save, purchases, the flair reader and the gates. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  const sql = pg(process.env.BADGES_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined });
  return { sql, queries: 0, counting: false };
});
vi.mock('../../src/db/index.js', () => ({
  get sql() {
    if (!db.counting) return db.sql;
    return new Proxy(db.sql, {
      apply(target, self, args) {
        // (Statements only: a fragment inside one is a call of the same tag.)
        if (/^\s*(SELECT|WITH)\b/i.test((args[0] as TemplateStringsArray)[0] ?? '')) db.queries += 1;
        return Reflect.apply(target as never, self, args);
      },
    });
  },
  withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql),
}));

const url = process.env.BADGES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_badges_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local badges test database required');

const { config } = await import('../../src/core/config.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');
const { recordRoomBadgeFacts } = await import('../../src/modules/badges/badges.facts.js');
const { refreshDerived } = await import('../../src/modules/badges/badges.derived.js');
const { profileFlairService, botFrame, activeStoreFrames } = await import('../../src/modules/badges/badges.flair.js');
const { cabinetFor, earnedRecords, ownedTitles } = await import('../../src/modules/badges/badges.compose.js');
const { setRoadEnabledForTests } = await import('../../src/modules/season-road/season-road.flags.js');
const { getIdentityLoadout, setIdentityLoadout } = await import('../../src/modules/profile-items/profile-items.loadout.js');
const { usersRepo } = await import('../../src/modules/users/users.repo.js');
const { storeService } = await import('../../src/modules/store/store.service.js');

const newUser = async (opts: { ai?: boolean; guest?: boolean; coins?: number; frame?: string } = {}) => {
  const id = randomUUID();
  await db.sql`
    INSERT INTO users (id, nickname, is_ai, ai_kind, is_guest, coins, avatar_customization)
    VALUES (${id}, ${`bd-${id.slice(0, 8)}`}, ${opts.ai ?? false}, ${opts.ai ? 'persistent' : null}, ${opts.guest ?? false}, ${opts.coins ?? 0},
            ${db.sql.json(opts.frame ? { skin: 'skin_male_white', frame: opts.frame } : { skin: 'skin_male_white' })})`;
  return id;
};

/** A completed queue zone match between these seats, ending at `endedAt`. */
const newMatch = async (seats: Array<{ userId: string; ai?: boolean; guest?: boolean }>, endedAt = new Date(), origin: 'queue' | null = 'queue') => {
  const id = randomUUID();
  await db.sql`
    INSERT INTO room_matches (id, game, engine_version, status, state, result, origin, started_at, ended_at)
    VALUES (${id}, 'zone_match', 5, 'completed', '{}'::jsonb, '{}'::jsonb, ${origin}, ${endedAt}, ${endedAt})`;
  for (const [seat, s] of seats.entries()) {
    await db.sql`INSERT INTO room_seats (match_id, user_id, slot, seat, admitted, is_guest, active) VALUES (${id}, ${s.userId}, ${seat}, ${seat}, true, ${s.guest ?? false}, false)`;
  }
  return { id, seats: seats.map((s, seat) => ({ user_id: s.userId, seat, admitted: true, is_guest: s.guest ?? false, is_ai: s.ai ?? false })) };
};

type Facts = Parameters<typeof recordRoomBadgeFacts>[3];
const facts = (perfect: [boolean, boolean], comeback: [boolean, boolean] = [false, false], specialist: Array<{ categoryId: string; faced: number; correct: number }> = []): Facts =>
  [0, 1].map((seat) => ({ seat, perfect: perfect[seat]!, comeback: comeback[seat]!, specialist }));

const record = (m: Awaited<ReturnType<typeof newMatch>>, f: Facts) => db.sql.begin((tx) => recordRoomBadgeFacts(tx as never, m.id, m.seats, f));
const grant = async (userId: string, key: string, scope = '') =>
  (await db.sql<Array<{ id: string; grade: number }>>`SELECT id, grade FROM badge_grants WHERE user_id = ${userId} AND badge_key = ${key} AND scope_key = ${scope}`)[0] ?? null;

const productId = async (slug: string, type: string, price: number, metadata: Record<string, unknown>, active = true) => {
  const [row] = await db.sql<Array<{ id: string }>>`
    INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
    VALUES (${slug}, ${type}, '{"en":"x"}', '{"en":"x"}', ${price}, 'coins', ${db.sql.json(metadata as never)}, ${active}, 1)
    ON CONFLICT (slug) DO UPDATE SET metadata = EXCLUDED.metadata, is_active = EXCLUDED.is_active, price_cents = EXCLUDED.price_cents, type = EXCLUDED.type
    RETURNING id`;
  return row!.id;
};
const own = (userId: string, product: string) => db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${userId}, ${product}, 1) ON CONFLICT DO NOTHING`;

describe.skipIf(!url)('Season 3 badges on real Postgres', { timeout: 60_000 }, () => {
  let storeFrame: string;
  let wlFrame: string;
  beforeAll(async () => {
    storeFrame = await productId('profile_frame_greece', 'cosmetic', 3000, { game: 'profile', slot: 'frame', itemId: 'frame_greece', rarity: 'rare' });
    wlFrame = await productId('avatar_frame_wl_champion', 'avatar', 100000, { avatarPartId: 'frame_wl_champion', slot: 'frame', assetUrl: '/x.svg', rewardOnly: true }, false);
    await db.sql`INSERT INTO seasons (number, status, starts_at) SELECT 3, 'open', now() WHERE NOT EXISTS (SELECT 1 FROM seasons WHERE status = 'open')`;
  });
  beforeEach(() => {
    setBadgesModeForTests('on');
    config.SEASON3_ITEMS_ENABLED = true;
  });
  afterAll(async () => {
    setBadgesModeForTests(null);
    await db.sql.end({ timeout: 5 });
  });

  describe('room facts', () => {
    it('counts a Perfect Match once per match: a retry adds nothing; the grade rises at 1 and 5', async () => {
      const [a, b] = [await newUser(), await newUser()];
      const m = await newMatch([{ userId: a }, { userId: b }]);
      const changes = await record(m, facts([true, false]));
      expect(changes?.map((c) => c.badgeKey)).toContain('perfect_match');
      expect((await grant(a, 'perfect_match'))?.grade).toBe(1);
      expect(await grant(b, 'perfect_match')).toBeNull();
      expect(await record(m, facts([true, false]))).toEqual([]);
      for (let i = 0; i < 4; i += 1) await record(await newMatch([{ userId: a }, { userId: b }]), facts([true, false]));
      expect((await grant(a, 'perfect_match'))?.grade).toBe(2);
      const [c] = await db.sql<Array<{ count: number }>>`SELECT count FROM badge_counters WHERE user_id = ${a} AND badge_key = 'perfect_match'`;
      expect(c!.count).toBe(5);
    });

    it('two matches crossing the same threshold at once: one grade, one history row', async () => {
      const [a, b, c] = [await newUser(), await newUser(), await newUser()];
      for (let i = 0; i < 3; i += 1) await record(await newMatch([{ userId: a }, { userId: b }]), facts([true, false]));
      const [m1, m2] = [await newMatch([{ userId: a }, { userId: b }]), await newMatch([{ userId: a }, { userId: c }])];
      await Promise.all([record(m1, facts([true, false])), record(m2, facts([true, false]))]);
      const g = await grant(a, 'perfect_match');
      expect(g?.grade).toBe(2);
      const hist = await db.sql`SELECT grade FROM badge_grade_history WHERE grant_id = ${g!.id} ORDER BY grade`;
      expect(hist.map((h) => h.grade)).toEqual([1, 2]);
    });

    it('friends rooms, guests and bots earn nothing; the human seat in a bot match does', async () => {
      const [a, b] = [await newUser(), await newUser()];
      await record(await newMatch([{ userId: a }, { userId: b }], new Date(), null), facts([true, true]));
      expect(await grant(a, 'perfect_match')).toBeNull();
      const guest = await newUser({ guest: true });
      const bot = await newUser({ ai: true });
      await record(await newMatch([{ userId: guest, guest: true }, { userId: bot, ai: true }]), facts([true, true]));
      expect(await grant(guest, 'perfect_match')).toBeNull();
      expect(await grant(bot, 'perfect_match')).toBeNull();
      await record(await newMatch([{ userId: a }, { userId: bot, ai: true }]), facts([true, true]));
      expect((await grant(a, 'perfect_match'))?.grade).toBe(1);
    });

    it('Comeback: the third queue match against the same person within 24 h gives no credit; against a bot it does', async () => {
      const [a, b] = [await newUser(), await newUser()];
      const t0 = Date.now() - 3 * 3600_000;
      for (let i = 0; i < 3; i += 1) await record(await newMatch([{ userId: a }, { userId: b }], new Date(t0 + i * 600_000)), facts([false, false], [true, false]));
      const [c] = await db.sql<Array<{ count: number }>>`SELECT count FROM badge_counters WHERE user_id = ${a} AND badge_key = 'comeback'`;
      expect(c!.count).toBe(2);
      const bot = await newUser({ ai: true });
      for (let i = 0; i < 3; i += 1) await record(await newMatch([{ userId: a }, { userId: bot, ai: true }], new Date(t0 + i * 600_000)), facts([false, false], [true, false]));
      const [d] = await db.sql<Array<{ count: number }>>`SELECT count FROM badge_counters WHERE user_id = ${a} AND badge_key = 'comeback'`;
      expect(d!.count).toBe(5);
      expect((await grant(a, 'comeback'))?.grade).toBe(2);
    });

    it('Specialist: questions faced and right accumulate per category; Bronze at 30 faced and 60 %', async () => {
      const [a, b] = [await newUser(), await newUser()];
      const cat = 'cat-invented-1';
      for (let i = 0; i < 2; i += 1) await record(await newMatch([{ userId: a }, { userId: b }]), facts([false, false], [false, false], [{ categoryId: cat, faced: 12, correct: 8 }]));
      expect(await grant(a, 'specialist', `zone_match:${cat}`)).toBeNull();
      await record(await newMatch([{ userId: a }, { userId: b }]), facts([false, false], [false, false], [{ categoryId: cat, faced: 12, correct: 8 }]));
      expect((await grant(a, 'specialist', `zone_match:${cat}`))?.grade).toBe(1);
      const [counter] = await db.sql<Array<{ answered: number; correct: number }>>`SELECT answered, correct FROM badge_counters WHERE user_id = ${a} AND scope_key = ${`zone_match:${cat}`}`;
      expect(counter).toEqual({ answered: 36, correct: 24 });
    });

    it('the gate off records nothing and writes no receipt (the sweep can record it once on)', async () => {
      setBadgesModeForTests('off');
      const [a, b] = [await newUser(), await newUser()];
      const m = await newMatch([{ userId: a }, { userId: b }]);
      expect(await record(m, facts([true, false]))).toEqual([]);
      const r = await db.sql`SELECT 1 FROM badge_match_receipts WHERE match_id = ${m.id}`;
      expect(r.length).toBe(0);
    });
  });

  describe('derived', () => {
    const matchday = (userId: string, day: string, n: number) => db.sql`
      INSERT INTO reward_matchdays (user_id, local_day, time_zone, number, first_finish_at, ends_at, finish_source, finish_ref)
      VALUES (${userId}, ${day}, 'UTC', ${n}, ${`${day}T12:00:00Z`}, ${`${day}T23:59:59Z`}, 't', ${randomUUID()})`;
    const finish = (userId: string, game: string, day: string) => db.sql`
      INSERT INTO reward_finishes (source, ref, user_id, game_key, kind, finished_at, outcome, local_day, utc_day)
      VALUES ('t', ${randomUUID()}, ${userId}, ${game}, 'game', ${`${day}T12:00:00Z`}, 'counted', ${day}, ${day})`;

    // The daily streak (STREAKS.md): a day with an online win; On Fire reads it, Ever Present still reads Matchdays.
    const streakDay = (userId: string, day: string) => db.sql`
      INSERT INTO streak_days (user_id, local_day, time_zone, first_at, ends_at, rule, finish_source, finish_ref)
      VALUES (${userId}, ${day}, 'UTC', ${`${day}T12:00:00Z`}, ${`${day}T23:59:59Z`}, 'win', 't', ${randomUUID()})`;

    it('On Fire from the best streak run (a freeze joins it, never counts); Ever Present needs a Matchday every day of a month', async () => {
      const a = await newUser();
      for (let d = 1; d <= 30; d += 1) await matchday(a, `2026-06-${String(d).padStart(2, '0')}`, d);
      for (let d = 1; d <= 30; d += 1) await streakDay(a, `2026-06-${String(d).padStart(2, '0')}`);
      for (let d = 1; d <= 6; d += 1) await matchday(a, `2026-08-${String(d).padStart(2, '0')}`, 30 + d);
      for (let d = 1; d <= 6; d += 1) await streakDay(a, `2026-08-${String(d).padStart(2, '0')}`);
      await db.sql`INSERT INTO streak_cover_days (user_id, local_day, kind) VALUES (${a}, '2026-08-07', 'freeze')`;
      await matchday(a, '2026-08-08', 37);
      await streakDay(a, '2026-08-08');
      await refreshDerived(a);
      expect((await grant(a, 'on_fire'))?.grade).toBe(2);
      expect((await grant(a, 'ever_present', 'M:2026-06'))?.grade).toBe(1);
      expect(await grant(a, 'ever_present', 'M:2026-08')).toBeNull();
      const titles = ownedTitles(await earnedRecords(a)).map((t) => t.id);
      expect(titles).toEqual(expect.arrayContaining(['on_fire', 'ever_present']));
      expect(titles).not.toContain('unstoppable');
    });

    it('Mastery and All-Rounder count one game per canonical key (ranked:, _daily and classic dailies fold together; stake games never)', async () => {
      const a = await newUser();
      for (let d = 1; d <= 5; d += 1) await finish(a, d % 2 ? 'ranked:tenable' : 'tenable_daily', `2026-07-0${d}`);
      await finish(a, 'dc:countdown', '2026-07-01');
      await finish(a, 'dc:trueFalse', '2026-07-01');
      await finish(a, 'dc:moneyDrop', '2026-07-02');
      await finish(a, 'squad_spin', '2026-07-03');
      await finish(a, 'pistas', '2026-07-03');
      await refreshDerived(a);
      expect((await grant(a, 'mastery', 'game:tenable'))?.grade).toBe(1);
      expect(await grant(a, 'mastery', 'game:daily_challenges')).toBeNull();
      expect(await grant(a, 'all_rounder')).toBeNull();
      for (const g of ['minuto', 'buscaminas']) await finish(a, g, '2026-07-04');
      await refreshDerived(a);
      expect((await grant(a, 'all_rounder'))?.grade).toBe(1);
    });

    it('cabinet tiers count different badges: legacy Classics and event places count, editions once, meta never', async () => {
      const a = await newUser();
      const ids = ['debut_match', 'hat_trick_hero', 'lightning_counter', 'clean_sheet', 'winning_streak', 'multiplayer_master', 'trophy_collector'];
      for (const id of ids) await db.sql`INSERT INTO user_achievements (user_id, achievement_id, progress, unlocked_at) VALUES (${a}, ${id}, 1, now())`;
      const year = 2100 + Math.floor(Math.random() * 800);
      for (const [i, place] of [1, 1, 2, 3].entries()) {
        await db.sql`INSERT INTO event_awards (event_slug, place, user_id) VALUES (${`weekend-league-${year}-01-0${i + 1}`}, ${place}, ${a})`;
      }
      await refreshDerived(a);
      expect(await grant(a, 'cabinet')).toBeNull();
      await db.sql`INSERT INTO event_awards (event_slug, place, user_id) VALUES (${`lb-s9-club-${randomUUID().slice(0, 8)}`}, 1, ${a})`;
      await refreshDerived(a);
      expect((await grant(a, 'cabinet'))?.grade).toBe(1);
      expect(ownedTitles(await earnedRecords(a)).map((t) => t.id)).toEqual(expect.arrayContaining(['first_xi', 'weekend_champion', 'weekend_podium', 'board_no_1', 'hat_trick_hero', 'party_starter']));
    });
  });

  describe('loadout', () => {
    it('equips an owned store frame (no stamp), refuses one not owned, and "None" removes it', async () => {
      const a = await newUser();
      await expect(setIdentityLoadout(a, { frame: 'frame_greece' })).rejects.toMatchObject({ code: 'not_owned' });
      await own(a, storeFrame);
      const out = await setIdentityLoadout(a, { frame: 'frame_greece' });
      expect(out.frame.equipped).toEqual({ item: 'frame_greece', kind: 'store', stampRef: null });
      const [u] = await db.sql`SELECT avatar_customization FROM users WHERE id = ${a}`;
      expect(u!.avatar_customization).toMatchObject({ skin: 'skin_male_white', frame: 'frame_greece' });
      await expect(setIdentityLoadout(a, { frame: 'frame_greece', frameStamp: `wlreceipt:${randomUUID()}` })).rejects.toMatchObject({ code: 'stamp_mismatch' });
      await setIdentityLoadout(a, { frame: null });
      const [v] = await db.sql`SELECT avatar_customization FROM users WHERE id = ${a}`;
      expect(v!.avatar_customization).not.toHaveProperty('frame');
    });

    it('an old-client avatar save (no frame) keeps a store frame but can still clear a Weekend League frame', async () => {
      const a = await newUser({ frame: 'frame_greece' });
      await usersRepo.update(a, { avatarCustomization: { skin: 'skin_male_dark' }, keepStoredFrame: true });
      const [u] = await db.sql`SELECT avatar_customization FROM users WHERE id = ${a}`;
      expect(u!.avatar_customization).toEqual({ skin: 'skin_male_dark', frame: 'frame_greece' });
      const b = await newUser({ frame: 'frame_wl_champion' });
      await usersRepo.update(b, { avatarCustomization: { skin: 'skin_male_dark' }, keepStoredFrame: true });
      const [v] = await db.sql`SELECT avatar_customization FROM users WHERE id = ${b}`;
      expect(v!.avatar_customization).toEqual({ skin: 'skin_male_dark' });
    });

    it('a Weekend League frame takes its stamp only from a granted receipt that holds it: newest by default, a chosen one, never another’s', async () => {
      const a = await newUser();
      await own(a, wlFrame);
      const receipt = async (week: string, status: string, items: unknown[], grantedAt: string | null) =>
        (await db.sql<Array<{ id: string }>>`
          WITH t AS (INSERT INTO wl_tournaments DEFAULT VALUES RETURNING id)
          INSERT INTO wl_reward_receipts (tournament_id, week_key, user_id, policy_version, band, human_rank, coins, items, status, granted_at)
          SELECT t.id, ${week}, ${a}, 2, 'winner', 1, 0, ${db.sql.json(items as never)}, ${status}, ${grantedAt} FROM t RETURNING id`)[0]!.id;
      const item = [{ slug: 'avatar_frame_wl_champion', avatarPartId: 'frame_wl_champion', slot: 'frame' }];
      const older = await receipt('2026-10-03', 'granted', item, '2026-10-05');
      const newer = await receipt('2026-10-10', 'granted', item, '2026-10-12');
      await receipt('2026-10-17', 'pending', item, null);
      const other = await receipt('2026-10-24', 'granted', [], '2026-10-26');
      const out = await setIdentityLoadout(a, { frame: 'frame_wl_champion' });
      expect(out.frame.equipped?.stampRef).toBe(`wlreceipt:${newer}`);
      expect(out.frame.owned.find((f) => f.item === 'frame_wl_champion')?.stamps.map((s) => s.ref)).toEqual([`wlreceipt:${newer}`, `wlreceipt:${older}`]);
      expect((await setIdentityLoadout(a, { frameStamp: `wlreceipt:${older}` })).frame.equipped?.stampRef).toBe(`wlreceipt:${older}`);
      await expect(setIdentityLoadout(a, { frameStamp: `wlreceipt:${other}` })).rejects.toMatchObject({ code: 'stamp_mismatch' });
      const flair = await profileFlairService.forUser(a);
      expect(flair.frame).toMatchObject({ item: 'frame_wl_champion', kind: 'wl', stamp: { ref: `wlreceipt:${older}`, params: { date: '2026-10-03', place: 1 } } });
    });

    it('titles are earned only and owner-bound; pins are distinct held badges; Debut is pinned until the player chooses', async () => {
      const [a, b] = [await newUser(), await newUser()];
      await db.sql`INSERT INTO user_achievements (user_id, achievement_id, progress, unlocked_at) VALUES (${a}, 'debut_match', 1, now()), (${a}, 'multiplayer_master', 10, now())`;
      expect((await getIdentityLoadout(a)).pins).toEqual(['legacy:debut_match']);
      expect((await profileFlairService.forUser(a)).pins.map((p) => p.ref)).toEqual(['legacy:debut_match']);
      expect((await profileFlairService.forUser(b)).pins).toEqual([]);
      await expect(setIdentityLoadout(a, { title: { id: 'party_starter', ref: 'legacy:hat_trick_hero' } })).rejects.toMatchObject({ code: 'not_owned' });
      const out = await setIdentityLoadout(a, { title: { id: 'party_starter', ref: 'legacy:multiplayer_master' } });
      expect(out.title.equipped).toMatchObject({ id: 'party_starter', seal: 'bronze' });
      await expect(setIdentityLoadout(b, { title: { id: 'party_starter', ref: 'legacy:multiplayer_master' } })).rejects.toMatchObject({ code: 'not_owned' });
      await expect(setIdentityLoadout(a, { pins: ['legacy:debut_match', 'legacy:debut_match'] })).rejects.toMatchObject({ code: 'invalid_pin' });
      await expect(setIdentityLoadout(a, { pins: ['legacy:clean_sheet'] })).rejects.toMatchObject({ code: 'invalid_pin' });
      expect((await setIdentityLoadout(a, { pins: ['legacy:multiplayer_master', 'legacy:debut_match'] })).pins).toEqual(['legacy:multiplayer_master', 'legacy:debut_match']);
      expect((await setIdentityLoadout(a, { pins: [] })).pins).toEqual([]);
      const flair = await profileFlairService.forUser(a);
      expect(flair.title).toMatchObject({ id: 'party_starter' });
      expect((await profileFlairService.forUsers([a], { pins: 1 })).get(a)!.pins).toEqual([]);
    });

    // Owner 12-21: the Season Road and the sticker album are hidden until finished: their titles and badges are not offered.
    it('a switched-off feature offers no titles and no coming badge: the Road\'s titles, the album\'s First Edition', async () => {
      const a = await newUser();
      const roadTitles = ['season_regular', 'halfway_hero', 'road_finisher'];
      const off = await cabinetFor(a);
      expect(off.titles.locked.map((t) => t.id).filter((id) => roadTitles.includes(id))).toEqual([]);
      expect(off.titles.locked.some((t) => t.id === 'perfectionist')).toBe(true);
      expect(off.coming).not.toContain('first_edition');
      setRoadEnabledForTests(true);
      config.SEASON3_STICKERS_ENABLED = true;
      try {
        const on = await cabinetFor(a);
        expect(on.titles.locked.map((t) => t.id).filter((id) => roadTitles.includes(id)).sort()).toEqual([...roadTitles].sort());
        expect(on.coming).toContain('first_edition');
      } finally {
        setRoadEnabledForTests(null);
        config.SEASON3_STICKERS_ENABLED = false;
      }
    });

    it('gates: items off refuses frames (403) and hides store frames; badges shadow refuses titles and pins and the reader drops them', async () => {
      const a = await newUser();
      await own(a, storeFrame);
      await db.sql`INSERT INTO user_achievements (user_id, achievement_id, progress, unlocked_at) VALUES (${a}, 'multiplayer_master', 10, now())`;
      await setIdentityLoadout(a, { frame: 'frame_greece', title: { id: 'party_starter', ref: 'legacy:multiplayer_master' } });
      config.SEASON3_ITEMS_ENABLED = false;
      await expect(setIdentityLoadout(a, { frame: null })).rejects.toMatchObject({ statusCode: 403 });
      expect((await profileFlairService.forUser(a)).frame).toBeNull();
      setBadgesModeForTests('shadow');
      await expect(setIdentityLoadout(a, { pins: [] })).rejects.toMatchObject({ statusCode: 403 });
      expect(await profileFlairService.forUser(a)).toEqual({ frame: null, title: null, pins: [] });
      expect((await getIdentityLoadout(a)).enabled).toBe(false);
      expect((await cabinetFor(a)).enabled).toBe(false);
    });
  });

  describe('flair reader', () => {
    it('costs 2 queries for 100 players; bots wear only a seeded store frame; banned players show nothing', async () => {
      const ids = await Promise.all(Array.from({ length: 98 }, () => newUser()));
      const bot = await newUser({ ai: true });
      const banned = await newUser({ frame: 'frame_greece' });
      await own(banned, storeFrame);
      await db.sql`UPDATE users SET is_banned = true WHERE id = ${banned}`;
      const onSale = await activeStoreFrames();
      expect(onSale).toContain('frame_greece');
      db.queries = 0;
      db.counting = true;
      const out = await profileFlairService.forUsers([...ids, bot, banned], { pins: 1 });
      db.counting = false;
      expect(db.queries).toBe(2);
      expect(out.size).toBe(100);
      expect(out.get(banned)).toEqual({ frame: null, title: null, pins: [] });
      const seeded = botFrame(bot, onSale);
      expect(out.get(bot)).toEqual({ frame: seeded ? { item: seeded, kind: 'store', stamp: null } : null, title: null, pins: [] });
    });

    it('a frame no longer owned is dropped on read', async () => {
      const a = await newUser({ frame: 'frame_greece' });
      expect((await profileFlairService.forUser(a)).frame).toBeNull();
    });
  });

  describe('purchases', () => {
    it('an avatar coin purchase refuses a reward-only item and an item already owned (one charge)', async () => {
      const a = await newUser({ coins: 10_000 });
      await db.sql`UPDATE store_products SET is_active = true WHERE id = ${wlFrame}`;
      await expect(storeService.purchaseWithCoins(a, 'avatar_frame_wl_champion')).rejects.toMatchObject({ statusCode: 404 });
      await db.sql`UPDATE store_products SET is_active = false WHERE id = ${wlFrame}`;
      await productId('avatar_test_jersey_bd', 'avatar', 2000, { avatarPartId: 'jersey_bd_test', slot: 'jersey', assetUrl: '/x.svg' });
      await storeService.purchaseWithCoins(a, 'avatar_test_jersey_bd');
      await expect(storeService.purchaseWithCoins(a, 'avatar_test_jersey_bd')).rejects.toMatchObject({ code: 'already_owned' });
      const [u] = await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${a}`;
      expect(u!.coins).toBe(8_000);
    });
  });
});
