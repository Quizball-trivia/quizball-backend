import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (a schema clone with the items, unlock and Top Fan / Old Guard migrations applied):
 *   BADGES_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_badges_test_items
 * The Top Fan monthly writer (field, bar, cap, ties, first full month, freeze, resume, shadow, the stadium, excluded
 * accounts, recorded modes, the month marker, concurrent runs) and the Old Guard cutover snapshot. Invented games and
 * players only (game keys `tf_<random>`). A month freezes once per database: each test that freezes takes its own month.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  const sql = pg(process.env.BADGES_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined });
  return { sql };
});
vi.mock('../../src/db/index.js', () => ({
  get sql() {
    return db.sql;
  },
  withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql),
}));

const url = process.env.BADGES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_badges_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local badges test database required');

const { config } = await import('../../src/core/config.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');
const { setUnlocksEnabledForTests } = await import('../../src/modules/unlocks/unlocks.record.js');
const { resetEarnCachesForTests } = await import('../../src/modules/items/items.grants.js');
const { earnedRecords, ownedTitles } = await import('../../src/modules/badges/badges.compose.js');
const { runTopFanMonth, recordActivation, TopFanRefused } = await import('../../src/modules/top-fan/top-fan.service.js');
const { runOldGuardSnapshot, xpToReachLevel } = await import('../../src/modules/top-fan/old-guard.js');
const { monthWindow } = await import('../../src/modules/top-fan/top-fan.rules.js');

type Kind = { ai?: boolean; seed?: boolean; guest?: boolean; partner?: boolean; staff?: boolean; banned?: boolean; deleted?: boolean; pendingDeletion?: boolean; xp?: number };

const users = async (n: number, k: Kind = {}): Promise<string[]> => {
  const ids = Array.from({ length: n }, () => randomUUID());
  await db.sql`
    INSERT INTO users (id, nickname, is_ai, ai_kind, is_seed, is_guest, partner_slug, role, is_banned, is_deleted, deleted_at, pending_deletion_at, total_xp, created_at)
    SELECT id, 'tf-' || left(id::text, 13), ${k.ai ?? false}, ${k.ai ? 'persistent' : null}, ${k.seed ?? false}, ${k.guest ?? false},
           ${k.partner ? 'tf-partner' : null}, ${k.staff ? 'partner_staff' : 'user'}, ${k.banned ?? false}, ${k.deleted ?? false},
           ${k.deleted ? new Date('2026-11-20T00:00:00Z') : null}, ${k.pendingDeletion ? new Date('2026-12-20T00:00:00Z') : null}, ${k.xp ?? 0},
           '2026-01-01T00:00:00Z'::timestamptz
    FROM unnest(${ids}::uuid[]) AS t(id)`;
  return ids;
};

interface Finish { user: string; game: string; day: string; kind?: 'game' | 'daily' | 'ranked'; source?: string; good?: boolean; outcome?: string; n?: number; recordedAt?: Date; ref?: string }
const finish = async (rows: Finish[]) => {
  const flat = rows.flatMap((r) => Array.from({ length: r.n ?? 1 }, () => r));
  for (let i = 0; i < flat.length; i += 2000) {
    const part = flat.slice(i, i + 2000);
    await db.sql`
      INSERT INTO reward_finishes (source, ref, user_id, game_key, kind, finished_at, good, outcome, local_day, utc_day, created_at)
      SELECT t.source, COALESCE(NULLIF(t.ref, ''), gen_random_uuid()::text), t.user_id, t.game, t.kind, t.day::date + interval '12 hours', t.good::boolean, t.outcome, t.day::date, t.day::date,
             COALESCE(NULLIF(t.recorded, '')::timestamptz, t.day::date + interval '12 hours')
      FROM unnest(${part.map((r) => r.source ?? 'tf_test')}::text[], ${part.map((r) => r.user)}::uuid[], ${part.map((r) => r.game)}::text[],
                  ${part.map((r) => r.kind ?? 'game')}::text[], ${part.map((r) => String(r.good ?? false))}::text[], ${part.map((r) => r.outcome ?? 'counted')}::text[],
                  ${part.map((r) => r.day)}::text[], ${part.map((r) => r.recordedAt?.toISOString() ?? '')}::text[],
                  ${part.map((r) => r.ref ?? '')}::text[])
           AS t(source, user_id, game, kind, good, outcome, day, recorded, ref)`;
  }
};

const dayOf = (month: string, d: number) => `${month}-${String(d).padStart(2, '0')}`;
/** n players with one finish on the month's first day: the field (and the game was live from the 1st). */
const field = async (game: string, month: string, n: number, k: Kind = {}) => {
  const ids = await users(n, k);
  await finish(ids.map((user) => ({ user, game, day: dayOf(month, 1) })));
  return ids;
};
/** A fan of a replayable game: `days` days with `perDay` finishes each, from day `from`. */
const fan = async (game: string, month: string, days: number, perDay = 3, from = 2, k: Kind = {}) => {
  const [id] = await users(1, k);
  await finish(Array.from({ length: days }, (_, i) => ({ user: id!, game, day: dayOf(month, from + i), n: perDay })));
  return id!;
};
/** An invented game; activated (top_fan_games) from `from` with `mode` unless from is null. */
const newGame = async (from: string | null = '2020-01-01', mode: 'replayable' | 'once_a_day' | 'both' = 'replayable') => {
  const game = `tf_${randomUUID().slice(0, 8)}`;
  if (from) await db.sql`INSERT INTO top_fan_games (game_key, eligible_from, mode) VALUES (${game}, ${from}, ${mode})`;
  return game;
};
/** A finished month of its own (2024-01, 2024-02, …): a month freezes once, so every freezing test takes a new one. */
let monthSeq = 0;
const newMonth = () => {
  const m = monthSeq++;
  return `${2024 + Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, '0')}`;
};

const awards = (game: string, month: string) =>
  db.sql<Array<{ user_id: string; position: number; granted_at: Date | null; grant_id: string | null }>>`
    SELECT user_id::text AS user_id, position, granted_at, grant_id::text AS grant_id FROM top_fan_awards WHERE game_key = ${game} AND month = ${month} ORDER BY position, user_id`;
const topFanGrants = (userIds: string[]) =>
  db.sql<Array<{ user_id: string; scope_key: string; valid_from: Date | null; valid_until: Date | null }>>`
    SELECT user_id::text AS user_id, scope_key, valid_from, valid_until FROM badge_grants WHERE badge_key = 'top_fan' AND user_id = ANY(${userIds}::uuid[])`;

/** Everything the writer can touch, for these games and members (zero-write checks). */
const snapshot = async (games: string[], userIds: string[]) => {
  const [r] = await db.sql<Array<{ s: string }>>`
    SELECT concat_ws('|',
      (SELECT string_agg(concat_ws(',', month, game_key, status, players, places, qualifiers, frozen_at), ';' ORDER BY month, game_key) FROM top_fan_groups WHERE game_key = ANY(${games}::text[])),
      (SELECT string_agg(concat_ws(',', month, game_key, user_id, granted_at, grant_id), ';' ORDER BY month, game_key, user_id) FROM top_fan_awards WHERE game_key = ANY(${games}::text[])),
      (SELECT string_agg(concat_ws(',', id, grade, graded_at, valid_until), ';' ORDER BY id) FROM badge_grants WHERE user_id = ANY(${userIds}::uuid[])),
      (SELECT count(*) FROM item_grant_receipts WHERE user_id = ANY(${userIds}::uuid[])),
      (SELECT count(*) FROM user_inventory WHERE user_id = ANY(${userIds}::uuid[])),
      (SELECT count(*) FROM unlock_events WHERE user_id = ANY(${userIds}::uuid[])),
      (SELECT string_agg(concat_ws(',', user_id, title_ref, updated_at), ';') FROM user_profile_loadouts WHERE user_id = ANY(${userIds}::uuid[])),
      (SELECT count(*) FROM old_guard_receipts WHERE user_id = ANY(${userIds}::uuid[]))) AS s`;
  return r!.s;
};

let rioId: string;
const OCT = '2026-10';
const NOV = '2026-11';
let M = '';

describe.skipIf(!url)('Top Fan writer and Old Guard on real Postgres', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    const [rio] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_products WHERE slug = 'profile_stadium_rio'`;
    if (!rio) throw new Error('profile_stadium_rio missing: apply 20261202160000_profile_stadium_products.sql to the test database');
    rioId = rio.id;
    // This isolated test database starts each run with no activation and no frozen month.
    await db.sql`DELETE FROM top_fan_awards`;
    await db.sql`DELETE FROM top_fan_groups`;
    await db.sql`DELETE FROM top_fan_months`;
    await db.sql`DELETE FROM top_fan_games`;
  });
  beforeEach(() => {
    M = newMonth();
    setBadgesModeForTests('on');
    setUnlocksEnabledForTests(true);
    config.SEASON3_ITEMS_ENABLED = true;
    resetEarnCachesForTests();
  });
  afterAll(async () => {
    setBadgesModeForTests(null);
    setUnlocksEnabledForTests(null);
    await db.sql.end({ timeout: 5 });
  });

  describe('field and cap', () => {
    it('below the 200-player minimum nobody is Top Fan; the group is frozen as small_field', async () => {
      const game = await newGame();
      await field(game, M, 198);
      const star = await fan(game, M, 20);
      const r = await runTopFanMonth({ month: M, apply: true, games: [game] });
      expect(r.groups).toMatchObject([{ game, status: 'small_field', players: 199, places: 2, qualifiers: [] }]);
      expect(await awards(game, M)).toEqual([]);
      expect(await topFanGrants([star])).toEqual([]);
    });

    it('exactly 200 players: the top 1 % (2 places) with 10+ fan days, the third is out', async () => {
      const game = await newGame();
      await field(game, M, 197);
      const [a, b, c] = [await fan(game, M, 15), await fan(game, M, 12), await fan(game, M, 11)];
      const r = await runTopFanMonth({ month: M, apply: true, games: [game] });
      expect(r.groups[0]).toMatchObject({ status: 'awarded', players: 200, places: 2, cutDays: 12 });
      expect((await awards(game, M)).map((x) => [x.user_id, x.position])).toEqual([[a, 1], [b, 2]]);
      const grants = await topFanGrants([a, b, c]);
      expect(grants.map((g) => g.user_id).sort()).toEqual([a, b].sort());
      expect(grants[0]!.scope_key).toBe(`topfan:${game}:${M}`);
      expect(grants[0]!.valid_from?.toISOString()).toBe(monthWindow(M)!.validFrom.toISOString());
      expect(grants[0]!.valid_until?.toISOString()).toBe(monthWindow(M)!.validUntil.toISOString());
      expect(r.granted).toBe(2);
    });

    it('the 10-fan-day floor: first place with 9 fan days (and days of 2 finishes) gets nothing', async () => {
      const game = await newGame();
      await field(game, M, 198);
      const nine = await fan(game, M, 9, 5);
      const [twos] = await users(1);
      await finish(Array.from({ length: 20 }, (_, i) => ({ user: twos!, game, day: dayOf(M, i + 2), n: 2 })));
      const r = await runTopFanMonth({ month: M, apply: true, games: [game] });
      expect(r.groups[0]).toMatchObject({ status: 'no_qualifier', players: 200, qualifiers: [] });
      expect(await topFanGrants([nine, twos!])).toEqual([]);
    });

    it('ties at the cap: broken by finishes (≤ 20 a day); a tie that remains is included', async () => {
      const game = await newGame();
      await field(game, M, 196);
      const top = await fan(game, M, 20);
      const more = await fan(game, M, 12, 4);
      const fewer = await fan(game, M, 12, 3);
      const capped = await fan(game, M, 12, 30); // 30 a day counts as 20: beats `more` on the tie-break
      let r = await runTopFanMonth({ month: M, apply: false, games: [game] });
      expect(r.groups[0]!.qualifiers.map((q) => [q.userId, q.position, q.finishes])).toEqual([[top, 1, 60], [capped, 2, 240]]);
      expect(r.groups[0]!.qualifiers.some((q) => q.userId === more || q.userId === fewer)).toBe(false);

      const game2 = await newGame();
      await field(game2, M, 197);
      const t1 = await fan(game2, M, 20);
      const [t2, t3] = [await fan(game2, M, 12), await fan(game2, M, 12)];
      r = await runTopFanMonth({ month: M, apply: true, games: [game2] });
      expect(r.groups[0]).toMatchObject({ players: 200, places: 2 });
      expect((await awards(game2, M)).map((x) => [x.user_id, x.position])).toEqual([[t1, 1], ...[t2, t3].sort().map((u) => [u, 2])]);
    });

    it('once-a-day games: ties break on perfect days', async () => {
      const game = await newGame('2020-01-01', 'once_a_day');
      const ids = await users(197);
      await finish(ids.map((user) => ({ user, game, day: dayOf(M, 1), kind: 'daily' })));
      const mk = async (good: number) => {
        const [u] = await users(1);
        await finish(Array.from({ length: 15 }, (_, i) => ({ user: u!, game, day: dayOf(M, i + 2), kind: 'daily', good: i < good })));
        return u!;
      };
      const [g10, g5, g3] = [await mk(10), await mk(5), await mk(3)];
      const r = await runTopFanMonth({ month: M, apply: false, games: [game] });
      expect(r.groups[0]!.qualifiers.map((q) => [q.userId, q.position, q.goodDays])).toEqual([[g10, 1, 10], [g5, 2, 5]]);
      expect(r.groups[0]!.qualifiers.some((q) => q.userId === g3)).toBe(false);
    });

    it('finishes recorded after the late-result cut-off, and not_eligible ones, never count', async () => {
      const game = await newGame();
      await field(game, M, 198);
      const [late] = await users(1);
      await finish(Array.from({ length: 12 }, (_, i) => ({ user: late!, game, day: dayOf(M, i + 2), n: 3, recordedAt: new Date('2026-11-02T06:00:01Z') })));
      const [ineligible] = await users(1);
      await finish(Array.from({ length: 12 }, (_, i) => ({ user: ineligible!, game, day: dayOf(M, i + 2), n: 3, outcome: 'not_eligible' })));
      const r = await runTopFanMonth({ month: M, apply: false, games: [game] });
      expect(r.groups[0]).toMatchObject({ players: 198, status: 'small_field' });
    });
    it('ranked results reduced by the repeat-pair rule do not count toward the 3 finishes', async () => {
      const game = await newGame();
      await field(game, M, 198);
      const [season] = await db.sql<Array<{ id: number }>>`SELECT id FROM seasons ORDER BY id LIMIT 1`;
      const ranked = async (user: string, day: string, reduced: boolean) => {
        const matchId = randomUUID();
        await finish([{ user, game: `ranked:${game}`, day, kind: 'ranked', source: 'rank:tf_queue', ref: matchId }]);
        await db.sql`
          INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, old_mmr, new_mmr,
                                      old_rp, new_rp, delta_rp, repeat_factor, opponent_kind, opponent_mmr, formula_version, event_at)
          VALUES ('tf_queue', ${matchId}, ${user}, ${user}, 'user', ${game}, ${season!.id}, 'win', 1000, 1010, 0, 10, 10, ${reduced ? 0.5 : 1},
                  'user', 1000, 1, ${`${day}T12:00:00Z`})`;
      };
      const [clean, farmed] = await users(2);
      for (let d = 2; d < 14; d += 1) {
        for (let i = 0; i < 3; i += 1) {
          await ranked(clean!, dayOf(M, d), false);
          await ranked(farmed!, dayOf(M, d), d < 5 && i === 0);
        }
      }
      const r = await runTopFanMonth({ month: M, apply: false, games: [game] });
      const by = new Map(r.groups[0]!.qualifiers.map((q) => [q.userId, q.fanDays]));
      expect(r.groups[0]!.players).toBe(200);
      expect(by.get(clean!)).toBe(12);
      expect(by.has(farmed!)).toBe(false);
      expect(r.groups[0]!.nextBest).toMatchObject({ fanDays: 9 });
    });
  });

  describe('months', () => {
    it('refuses a month that is not over (the 2nd 06:00 UTC of the next month)', async () => {
      await expect(runTopFanMonth({ month: NOV, apply: false, now: new Date('2026-12-02T05:59:59Z') })).rejects.toMatchObject({ reason: 'month_not_over' });
      await expect(runTopFanMonth({ month: '2026-12', apply: true })).rejects.toBeInstanceOf(TopFanRefused);
      await expect(runTopFanMonth({ month: 'december', apply: false })).rejects.toMatchObject({ reason: 'bad_month' });
    });

    it('first full month comes from the recorded activation, not from the first finish', async () => {
      const [OCT, NOV] = [M, newMonth()];
      // Live all month, first finish on the 2nd: the month counts.
      const quiet = await newGame(dayOf(OCT, 1));
      const ids = await users(199);
      await finish(ids.map((user) => ({ user, game: quiet, day: dayOf(OCT, 2) })));
      const quietFan = await fan(quiet, OCT, 12, 3, 3);
      // Activated on the 5th, with an ineligible test finish on the 1st: the month does not count; November does.
      const partial = await newGame(dayOf(OCT, 5));
      const pIds = await users(199);
      await finish([{ user: pIds[0]!, game: partial, day: dayOf(OCT, 1), outcome: 'not_eligible' }, ...pIds.map((user) => ({ user, game: partial, day: dayOf(OCT, 6) }))]);
      const partialFan = await fan(partial, OCT, 12, 3, 7);
      const oct = await runTopFanMonth({ month: OCT, apply: true, games: [quiet, partial] });
      expect(oct.groups.map((g) => [g.game, g.status, g.eligibleFrom])).toEqual([[quiet, 'awarded', dayOf(OCT, 1)], [partial, 'partial_month', dayOf(OCT, 5)]].sort());
      expect((await topFanGrants([quietFan, partialFan])).map((g) => g.user_id)).toEqual([quietFan]);

      await finish(pIds.map((user) => ({ user, game: partial, day: dayOf(NOV, 3) })));
      await finish(Array.from({ length: 12 }, (_, i) => ({ user: partialFan, game: partial, day: dayOf(NOV, i + 4), n: 3 })));
      const nov = await runTopFanMonth({ month: NOV, apply: true, games: [partial] });
      expect(nov.groups[0]).toMatchObject({ status: 'awarded', players: 200 });
      expect((await topFanGrants([partialFan])).map((g) => g.scope_key)).toEqual([`topfan:${partial}:${NOV}`]);
    });

    it('a game with finishes but no activation is reported as not activated and never frozen', async () => {
      const game = await newGame(null);
      await field(game, M, 250);
      const a = await fan(game, M, 15);
      const r = await runTopFanMonth({ month: M, apply: true, games: [game] });
      expect(r.groups).toMatchObject([{ game, status: 'not_activated', players: 251, frozenBefore: false }]);
      expect(await db.sql`SELECT 1 FROM top_fan_groups WHERE game_key = ${game}`).toHaveLength(0);
      expect(await topFanGrants([a])).toEqual([]);
    });

    it('activations (date and mode) are recorded by hand, dry run by default, and never change once a month was frozen', async () => {
      const game = await newGame(null);
      await expect(recordActivation(game, '2020-01-01', 'replayable', false)).resolves.toMatchObject({ previous: null, outcome: 'would_record' });
      expect(await db.sql`SELECT 1 FROM top_fan_games WHERE game_key = ${game}`).toHaveLength(0);
      await expect(recordActivation(game, '2020-01-03', 'replayable', true, 'test')).resolves.toMatchObject({ outcome: 'recorded' });
      await expect(recordActivation(game, '2020-01-01', 'both', true)).resolves.toMatchObject({ previous: { eligibleFrom: '2020-01-03', mode: 'replayable' }, outcome: 'recorded' });
      await field(game, M, 10);
      const r = await runTopFanMonth({ month: M, apply: true, games: [game] });
      expect(r.groups).toMatchObject([{ game, status: 'small_field', mode: 'both' }]);
      await expect(recordActivation(game, '2020-01-01', 'both', true)).resolves.toMatchObject({ outcome: 'unchanged' });
      await expect(recordActivation(game, '2019-09-01', 'both', true)).rejects.toMatchObject({ reason: 'activation_frozen' });
      await expect(recordActivation(game, '2020-01-01', 'once_a_day', true)).rejects.toMatchObject({ reason: 'activation_frozen' });
      await expect(recordActivation(game, '2019-09-01', 'both', false)).rejects.toMatchObject({ reason: 'activation_frozen' });
      await expect(recordActivation('tic_tac_toe', '2020-01-01', 'both', false)).rejects.toMatchObject({ reason: 'bad_game' });
      await expect(recordActivation('ranked:tenable', '2020-01-01', 'both', false)).rejects.toMatchObject({ reason: 'bad_game' });
      await expect(recordActivation(game, '2026-02-30', 'both', false)).rejects.toMatchObject({ reason: 'bad_date' });
      await expect(recordActivation(game, '2020-01-01', 'mixed', false)).rejects.toMatchObject({ reason: 'bad_mode' });
      const [row] = await db.sql<Array<{ d: string; mode: string }>>`SELECT eligible_from::text AS d, mode FROM top_fan_games WHERE game_key = ${game}`;
      expect(row).toEqual({ d: '2020-01-01', mode: 'both' });
    });

    it('a game with both modes and no free-play finish this month still ranks on fan days, then capped finishes', async () => {
      // The same month twice: a "both" game (Draft-like) and a once-a-day game, daily finishes only.
      const play = async (game: string) => {
        const ids = await users(197);
        await finish(ids.map((user) => ({ user, game, day: dayOf(M, 1), kind: 'daily' as const })));
        const [top, solver, grinder] = await users(3);
        await finish(Array.from({ length: 20 }, (_, i) => ({ user: top!, game, day: dayOf(M, i + 2), kind: 'daily' as const, good: true })));
        // Both: 12 fan days. The solver solved all 12; the grinder solved none but finished a second daily on one day.
        await finish(Array.from({ length: 12 }, (_, i) => ({ user: solver!, game, day: dayOf(M, i + 2), kind: 'daily' as const, good: true })));
        await finish(Array.from({ length: 12 }, (_, i) => ({ user: grinder!, game, day: dayOf(M, i + 2), kind: 'daily' as const, n: i === 0 ? 2 : 1 })));
        return { solver: solver!, grinder: grinder! };
      };
      const both = await newGame('2020-01-01', 'both');
      const once = await newGame('2020-01-01', 'once_a_day');
      const b = await play(both);
      const o = await play(once);
      const r = await runTopFanMonth({ month: M, apply: true, games: [both, once] });
      const byGame = new Map(r.groups.map((g) => [g.game, g]));
      expect(byGame.get(both)).toMatchObject({ status: 'awarded', mode: 'both', players: 200, places: 2 });
      expect(byGame.get(both)!.qualifiers.map((q) => q.userId)).toContain(b.grinder);
      expect(byGame.get(both)!.qualifiers.map((q) => q.userId)).not.toContain(b.solver);
      expect(byGame.get(once)).toMatchObject({ status: 'awarded', mode: 'once_a_day' });
      expect(byGame.get(once)!.qualifiers.map((q) => q.userId)).toContain(o.solver);
      expect(byGame.get(once)!.qualifiers.map((q) => q.userId)).not.toContain(o.grinder);
      const [g] = await db.sql<Array<{ detail: { mode: string } }>>`SELECT detail FROM top_fan_groups WHERE month = ${M} AND game_key = ${both}`;
      expect(g!.detail.mode).toBe('both');
    });

    it('the month freezes once with its roster; a game activated afterwards is not frozen for it; later runs never read the month', async () => {
      const early = await newGame();
      await field(early, M, 199);
      const a = await fan(early, M, 14);
      const late = await newGame(null);
      await field(late, M, 250);
      let reads = 0;
      const onMonthRead = () => {
        reads += 1;
      };
      await runTopFanMonth({ month: M, apply: true, onMonthRead });
      expect(reads).toBe(1);
      const [marker] = await db.sql<Array<{ roster: Record<string, { eligibleFrom: string; mode: string }> }>>`SELECT roster FROM top_fan_months WHERE month = ${M}`;
      expect(marker!.roster[early]).toEqual({ eligibleFrom: '2020-01-01', mode: 'replayable' });
      expect(marker!.roster[late]).toBeUndefined();
      // Backdated after the freeze: reported, never frozen for this month.
      await recordActivation(late, '2020-01-01', 'replayable', true);
      const before = await snapshot([early, late], [a]);
      for (const apply of [false, true]) {
        const r = await runTopFanMonth({ month: M, apply, games: [early, late], onMonthRead });
        expect(r.frozenAt).not.toBeNull();
        expect(r.groups.map((g) => [g.game, g.status, g.frozenBefore])).toEqual([[early, 'awarded', true], [late, 'activated_after_freeze', false]].sort());
      }
      expect(reads).toBe(1);
      expect(await snapshot([early, late], [a])).toBe(before);
      expect(await db.sql`SELECT 1 FROM top_fan_groups WHERE game_key = ${late}`).toHaveLength(0);
    });

    it('a second run while the month is freezing is refused cleanly; a serialization failure is retried once', async () => {
      const game = await newGame();
      await field(game, M, 199);
      const a = await fan(game, M, 14);
      let release!: () => void;
      let entered!: () => void;
      const inside = new Promise<void>((r) => (entered = r));
      const first = runTopFanMonth({
        month: M, apply: true, games: [game],
        beforeFreezeWrite: () => {
          entered();
          return new Promise<void>((r) => (release = r));
        },
      });
      await inside;
      await expect(runTopFanMonth({ month: M, apply: true, games: [game] })).rejects.toMatchObject({ reason: 'in_progress' });
      release();
      await expect(first).resolves.toMatchObject({ frozenNow: 1, granted: 1 });

      const M2 = newMonth();
      const g2 = await newGame();
      await field(g2, M2, 199);
      const b = await fan(g2, M2, 14);
      let tries = 0;
      const serialization = () => {
        tries += 1;
        if (tries === 1) throw Object.assign(new Error('could not serialize access'), { code: '40001' });
        return Promise.resolve();
      };
      await expect(runTopFanMonth({ month: M2, apply: true, games: [g2], beforeFreezeWrite: async () => serialization() })).resolves.toMatchObject({ frozenNow: 1, granted: 1 });
      expect(tries).toBe(2);
      expect((await topFanGrants([a, b])).map((x) => x.user_id).sort()).toEqual([a, b].sort());
      const M3 = newMonth();
      await expect(runTopFanMonth({
        month: M3, apply: true,
        beforeFreezeWrite: async () => {
          throw Object.assign(new Error('could not serialize access'), { code: '40001' });
        },
      })).rejects.toMatchObject({ code: '40001' });
      expect(await db.sql`SELECT 1 FROM top_fan_months WHERE month = ${M3}`).toHaveLength(0);
    });
  });

  describe('writes', () => {
    it('dry run writes nothing; rerun after --apply writes nothing', async () => {
      const game = await newGame();
      const f = await field(game, M, 198);
      const [a, b] = [await fan(game, M, 14), await fan(game, M, 13)];
      const everyone = [...f, a, b];
      const before = await snapshot([game], everyone);
      const dry = await runTopFanMonth({ month: M, apply: false, games: [game] });
      expect(dry.groups[0]!.qualifiers.map((q) => q.userId)).toEqual([a, b]);
      expect(await snapshot([game], everyone)).toBe(before);

      await runTopFanMonth({ month: M, apply: true, games: [game] });
      const after = await snapshot([game], everyone);
      expect(after).not.toBe(before);
      const again = await runTopFanMonth({ month: M, apply: true, games: [game] });
      expect(again).toMatchObject({ granted: 0, alreadyGranted: 2, skipped: 0 });
      expect(again.groups[0]!.frozenBefore).toBe(true);
      expect(await snapshot([game], everyone)).toBe(after);
    });

    it('interrupted after the freeze and one grant, then resumed: everyone granted once', async () => {
      const game = await newGame();
      await field(game, M, 297); // 301 players: 4 places
      const fans = [await fan(game, M, 15), await fan(game, M, 14), await fan(game, M, 13), await fan(game, M, 13, 3, 3)];
      let calls = 0;
      await expect(runTopFanMonth({
        month: M, apply: true, games: [game],
        beforeGrant: async () => {
          calls += 1;
          if (calls === 2) throw new Error('process killed');
        },
      })).rejects.toThrow('process killed');
      const mid = await awards(game, M);
      expect(mid).toHaveLength(4);
      expect(mid.filter((x) => x.granted_at)).toHaveLength(1);
      // Freezing again is a no-op: a member who now plays more cannot change the frozen cohort.
      await finish(Array.from({ length: 25 }, (_, i) => ({ user: fans[3]!, game, day: dayOf(M, i + 2), n: 10 })));
      const resumed = await runTopFanMonth({ month: M, apply: true, games: [game] });
      expect(resumed).toMatchObject({ granted: 3, alreadyGranted: 1 });
      expect((await awards(game, M)).every((x) => x.granted_at && x.grant_id)).toBe(true);
      expect(await topFanGrants(fans)).toHaveLength(4);
    });

    it('badges off: --apply is refused and writes nothing; the dry run still reads', async () => {
      setBadgesModeForTests('off');
      const game = await newGame();
      const f = await field(game, M, 198);
      const a = await fan(game, M, 14);
      const before = await snapshot([game], [...f, a]);
      await expect(runTopFanMonth({ month: M, apply: true, games: [game] })).rejects.toMatchObject({ reason: 'badges_off' });
      const dry = await runTopFanMonth({ month: M, apply: false, games: [game] });
      expect(dry.badgesMode).toBe('off');
      expect(await snapshot([game], [...f, a])).toBe(before);
    });

    it('shadow badges: the grant and the stadium are written silently (no unlock event)', async () => {
      setBadgesModeForTests('shadow');
      const game = await newGame();
      await field(game, M, 199);
      const a = await fan(game, M, 14);
      await runTopFanMonth({ month: M, apply: true, games: [game] });
      expect(await topFanGrants([a])).toHaveLength(1);
      expect(await db.sql`SELECT 1 FROM user_inventory WHERE user_id = ${a} AND product_id = ${rioId}`).toHaveLength(1);
      expect(await db.sql`SELECT 1 FROM unlock_events WHERE user_id = ${a}`).toHaveLength(0);
    });

    it('the dependent stadium is granted once, whatever the number of titles; the title is announced per grant', async () => {
      const [g1, g2] = [await newGame(), await newGame()];
      await field(g1, M, 199);
      await field(g2, M, 199);
      const [a] = await users(1);
      await finish(Array.from({ length: 12 }, (_, i) => [
        { user: a!, game: g1, day: dayOf(M, i + 2), n: 3 },
        { user: a!, game: g2, day: dayOf(M, i + 2), n: 3 },
      ]).flat());
      await runTopFanMonth({ month: M, apply: true, games: [g1, g2] });
      expect((await topFanGrants([a!])).map((g) => g.scope_key).sort()).toEqual([`topfan:${g1}:${M}`, `topfan:${g2}:${M}`].sort());
      expect(await db.sql`SELECT 1 FROM user_inventory WHERE user_id = ${a!} AND product_id = ${rioId}`).toHaveLength(1);
      expect(await db.sql`SELECT 1 FROM item_grant_receipts WHERE user_id = ${a!} AND product_id = ${rioId}`).toHaveLength(2);
      expect(await db.sql`SELECT 1 FROM unlock_events WHERE user_id = ${a!} AND kind = 'item' AND ref = ${rioId}`).toHaveLength(1);
      expect(await db.sql`SELECT 1 FROM unlock_events WHERE user_id = ${a!} AND kind = 'title'`).toHaveLength(2);
    });

    it('a worn Top Fan title of the same game moves to the newer month; expired grants stop showing', async () => {
      const game = await newGame();
      await field(game, OCT, 199);
      await field(game, NOV, 199);
      const [a] = await users(1);
      await finish([OCT, NOV].flatMap((m) => Array.from({ length: 12 }, (_, i) => ({ user: a!, game, day: dayOf(m, i + 2), n: 3 }))));
      await runTopFanMonth({ month: OCT, apply: true, games: [game] });
      const [oct] = await db.sql<Array<{ id: string }>>`SELECT id FROM badge_grants WHERE user_id = ${a!} AND scope_key = ${`topfan:${game}:${OCT}`}`;
      await db.sql`INSERT INTO user_profile_loadouts (user_id, title_id, title_ref) VALUES (${a!}, 'top_fan', ${`grant:${oct!.id}`})`;
      await runTopFanMonth({ month: NOV, apply: true, games: [game] });
      const [nov] = await db.sql<Array<{ id: string }>>`SELECT id FROM badge_grants WHERE user_id = ${a!} AND scope_key = ${`topfan:${game}:${NOV}`}`;
      const [l] = await db.sql<Array<{ title_ref: string }>>`SELECT title_ref FROM user_profile_loadouts WHERE user_id = ${a!}`;
      expect(l!.title_ref).toBe(`grant:${nov!.id}`);
      // Today (2026-12) the October title (valid until 2026-12-02 06:00 UTC) has expired; November's is worn.
      const titles = ownedTitles(await earnedRecords(a!)).filter((t) => t.id === 'top_fan');
      expect(titles.map((t) => t.ref)).toEqual([`grant:${nov!.id}`]);
    });

    it('humans only: bots, seeds, guests, partner accounts and staff, banned and deleted accounts neither win nor count', async () => {
      const game = await newGame();
      await field(game, M, 199);
      const kinds: Kind[] = [{ ai: true }, { seed: true }, { guest: true }, { partner: true }, { staff: true }, { banned: true }, { deleted: true }, { pendingDeletion: true }];
      const excluded: string[] = [];
      for (const k of kinds) excluded.push(await fan(game, M, 25, 5, 2, k));
      const human = await fan(game, M, 10);
      const r = await runTopFanMonth({ month: M, apply: true, games: [game] });
      expect(r.groups[0]).toMatchObject({ players: 200, status: 'awarded' });
      expect(r.groups[0]!.qualifiers.map((q) => q.userId)).toEqual([human]);
      expect(await topFanGrants(excluded)).toEqual([]);
    });

    it('a member banned between the freeze and the grant keeps an owed receipt and gets nothing', async () => {
      const game = await newGame();
      await field(game, M, 198);
      const [a, b] = [await fan(game, M, 14), await fan(game, M, 13)];
      await expect(runTopFanMonth({
        month: M, apply: true, games: [game],
        beforeGrant: async () => {
          await db.sql`UPDATE users SET is_banned = true, banned_at = now() WHERE id = ${b}`;
        },
      })).resolves.toMatchObject({ granted: 1, skipped: 1 });
      expect((await topFanGrants([a, b])).map((g) => g.user_id)).toEqual([a]);
      const before = await snapshot([game], [a, b]);
      await expect(runTopFanMonth({ month: M, apply: true, games: [game] })).resolves.toMatchObject({ granted: 0, skipped: 1 });
      expect(await snapshot([game], [a, b])).toBe(before);
    });
    it('the whole month freezes from one snapshot before any grant; a ban afterwards only stops delivery', async () => {
      const [g1, g2] = [await newGame(), await newGame()];
      const f1 = await field(g1, M, 198);
      const f2 = await field(g2, M, 198);
      const [a1, b1] = [await fan(g1, M, 14), await fan(g1, M, 13)];
      const [a2, b2] = [await fan(g2, M, 14), await fan(g2, M, 13)];
      await expect(runTopFanMonth({
        month: M, apply: true, games: [g1],
        beforeGrant: async () => {
          throw new Error('process killed');
        },
      })).rejects.toThrow('process killed');
      // Both games were frozen by that run, although it only named g1.
      const frozen = async () => db.sql<Array<{ game_key: string; players: number; qualifiers: number; frozen_at: Date }>>`
        SELECT game_key, players, qualifiers, frozen_at FROM top_fan_groups WHERE game_key = ANY(${[g1, g2]}::text[]) ORDER BY game_key`;
      const cohort = async () => (await awards(g1, M)).concat(await awards(g2, M)).map((x) => [x.user_id, x.position]);
      const before = await frozen();
      const beforeCohort = await cohort();
      expect(before.map((g) => g.players)).toEqual([200, 200]);
      expect(beforeCohort).toHaveLength(4);
      await db.sql`UPDATE users SET is_banned = true, banned_at = now() WHERE id = ANY(${[a1, f2[0]!, f1[0]!]}::uuid[])`;
      const r = await runTopFanMonth({ month: M, apply: true, games: [g1, g2] });
      expect(r).toMatchObject({ frozenNow: 0, granted: 3, skipped: 1 });
      expect(await frozen()).toEqual(before);
      expect(await cohort()).toEqual(beforeCohort);
      expect((await topFanGrants([a1, b1, a2, b2])).map((g) => g.user_id).sort()).toEqual([b1, a2, b2].sort());
    });
  });

  describe('Old Guard', () => {
    const L20 = xpToReachLevel(20);
    const ogRows = async () => {
      const [r] = await db.sql<Array<{ n: string }>>`
        SELECT concat_ws('|', (SELECT count(*) FROM old_guard_cutover), (SELECT count(*) FROM old_guard_frozen_xp), (SELECT count(*) FROM old_guard_receipts)) AS n`;
      return r!.n;
    };
    let ids: Record<'l19' | 'l20' | 'raise' | 'lower' | 'bot' | 'bannedLater', string>;
    beforeAll(async () => {
      // One cutover per database: this isolated test database starts each run unfrozen.
      await db.sql`DELETE FROM old_guard_receipts`;
      await db.sql`DELETE FROM old_guard_frozen_xp`;
      await db.sql`DELETE FROM old_guard_cutover`;
      const one = async (xp: number, k: Kind = {}) => (await users(1, { ...k, xp }))[0]!;
      ids = { l19: await one(L20 - 1), l20: await one(L20), raise: await one(L20 - 1), lower: await one(L20), bot: await one(L20 * 3, { ai: true }), bannedLater: await one(L20 + 5) };
    });
    const mine = () => Object.values(ids);

    it('before the freeze: the dry run is a labelled preview of live XP and writes nothing', async () => {
      const dry = await runOldGuardSnapshot({ apply: false, userIds: mine() });
      expect(dry).toMatchObject({ preview: true, cutover: null, qualifying: 3, granted: 0, frozenNow: 0 });
      const planned = await runOldGuardSnapshot({ apply: false, plannedCutover: new Date(Date.now() - 5 * 3_600_000), userIds: mine() });
      expect(planned).toMatchObject({ preview: true, cutover: null });
      expect(await ogRows()).toBe('0|0|0');
    });

    it('the planned instant is only a guard: outside it --apply is refused; badges off refuses; nothing written', async () => {
      await expect(runOldGuardSnapshot({ apply: true, plannedCutover: new Date(Date.now() - 2 * 3_600_000) })).rejects.toMatchObject({ reason: 'outside_guard' });
      await expect(runOldGuardSnapshot({ apply: true, plannedCutover: new Date(Date.now() + 20 * 60_000) })).rejects.toMatchObject({ reason: 'outside_guard' });
      await expect(runOldGuardSnapshot({ apply: true, plannedCutover: new Date(), guardMinutes: 0 })).rejects.toMatchObject({ reason: 'bad_guard' });
      setBadgesModeForTests('off');
      await expect(runOldGuardSnapshot({ apply: true })).rejects.toMatchObject({ reason: 'badges_off' });
      expect(await ogRows()).toBe('0|0|0');
    });

    it('the first --apply pins the database clock and freezes XP with it; admin edits afterwards change nothing', async () => {
      const t0 = Date.now();
      await expect(runOldGuardSnapshot({
        apply: true, plannedCutover: new Date(), userIds: mine(),
        beforeGrant: async () => {
          throw new Error('process killed');
        },
      })).rejects.toThrow('process killed');
      const [pin] = await db.sql<Array<{ cutover_at: Date }>>`SELECT cutover_at FROM old_guard_cutover`;
      expect(Math.abs(pin!.cutover_at.getTime() - t0)).toBeLessThan(60_000);
      const frozen = await db.sql<Array<{ user_id: string; cutover_at: Date }>>`SELECT user_id::text AS user_id, cutover_at FROM old_guard_frozen_xp WHERE user_id = ANY(${mine()}::uuid[])`;
      expect(frozen.map((f) => f.user_id).sort()).toEqual([ids.l20, ids.lower, ids.bannedLater].sort());
      expect(frozen.every((f) => f.cutover_at.getTime() === pin!.cutover_at.getTime())).toBe(true);
      // Admin edits (no XP event) and a ban after the freeze.
      await db.sql`UPDATE users SET total_xp = ${L20 + 100} WHERE id = ${ids.raise}`;
      await db.sql`UPDATE users SET total_xp = ${L20 - 1} WHERE id = ${ids.lower}`;
      await db.sql`UPDATE users SET is_banned = true, banned_at = now() WHERE id = ${ids.bannedLater}`;
      const dry = await runOldGuardSnapshot({ apply: false, userIds: mine() });
      expect(dry).toMatchObject({ preview: false, cutover: pin!.cutover_at.toISOString(), qualifying: 3, granted: 0 });
      // Long after the planned instant: the pin stands, the guard no longer matters.
      const r = await runOldGuardSnapshot({ apply: true, plannedCutover: new Date(Date.now() - 48 * 3_600_000), userIds: mine() });
      expect(r).toMatchObject({ preview: false, cutover: pin!.cutover_at.toISOString(), frozenNow: 0, qualifying: 3, granted: 2, skipped: 1 });
      const granted = await db.sql<Array<{ user_id: string }>>`SELECT user_id::text AS user_id FROM badge_grants WHERE badge_key = 'old_guard' AND user_id = ANY(${mine()}::uuid[])`;
      expect(granted.map((g) => g.user_id).sort()).toEqual([ids.l20, ids.lower].sort());
      const [receipt] = await db.sql<Array<{ legacy_level: number; legacy_xp: string; cutover_at: Date }>>`SELECT legacy_level, legacy_xp::text, cutover_at FROM old_guard_receipts WHERE user_id = ${ids.lower}`;
      expect(receipt).toMatchObject({ legacy_level: 20, legacy_xp: String(L20), cutover_at: pin!.cutover_at });
      expect(ownedTitles(await earnedRecords(ids.l20)).map((t) => t.id)).toContain('old_guard');

      const after = await snapshot([], mine());
      await expect(runOldGuardSnapshot({ apply: true, userIds: mine() })).resolves.toMatchObject({ granted: 0, alreadyGranted: 2, skipped: 1 });
      expect(await snapshot([], mine())).toBe(after);
      const [still] = await db.sql<Array<{ cutover_at: Date }>>`SELECT cutover_at FROM old_guard_cutover`;
      expect(still!.cutover_at.getTime()).toBe(pin!.cutover_at.getTime());
    });
  });
});
