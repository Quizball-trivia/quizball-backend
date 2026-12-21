import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (an isolated clone with every migration applied):
 *   ONLINE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_elo
 * Which Kick Off rooms are a player's matches: ranked by receipt (a claimed guest's too), friend games by the stored result.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.ONLINE_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.ONLINE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { kickOffStatsRepo } = await import('../../src/modules/stats/kick-off.repo.js');

describe.skipIf(!url)('Kick Off matches of a player on real Postgres', { timeout: 30_000 }, () => {
  const seasons: Record<number, number> = {};
  let minute = 0;

  const clean = () => db.sql`DELETE FROM users WHERE nickname LIKE 'kost-%'`;
  const user = async (over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await db.sql`INSERT INTO users ${db.sql({ id, nickname: `kost-${id.slice(0, 8)}`, ...over })}`;
    return id;
  };
  /** A finished room, `a` beating `b` 1–0. */
  const room = async (a: string, b: string, over: { status?: string; reason?: string; game?: string; places?: [number, number] } = {}) => {
    const id = randomUUID();
    minute += 1;
    const standings = [a, b].map((userId, i) => ({ seat: i, userId, points: 1 - i, roundWins: 0, place: over.places?.[i] ?? i + 1, withdrawn: false }));
    await db.sql`INSERT INTO room_matches (id, game, engine_version, status, state, result, started_at, ended_at)
      VALUES (${id}, ${over.game ?? 'zone_match'}, 1, ${over.status ?? 'completed'}, ${db.sql.json({ end: { reason: over.reason ?? 'score', loser: 1 }, match: { shootout: null } })},
        ${db.sql.json({ reason: 'score', standings })}, now(), now() + ${minute} * interval '1 minute')`;
    for (const [i, userId] of [a, b].entries()) {
      await db.sql`INSERT INTO room_seats (match_id, user_id, slot, seat, admitted, active, place, points) VALUES (${id}, ${userId}, ${i}, ${i}, true, false, ${over.places?.[i] ?? i + 1}, ${1 - i})`;
    }
    return id;
  };
  const rate = async (id: string, a: string, b: string, o: { season?: number; receipts?: string[]; settled?: boolean } = {}) => {
    const season = seasons[o.season ?? 4]!;
    await db.sql`INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids) VALUES ('room', ${id}, 'zone_match', ${season}, 'v1', 1, '[]', ${[a, b]})`;
    const sides = [{ userId: a, result: 'win', forfeit: false }, { userId: b, result: 'loss', forfeit: false }];
    await db.sql`INSERT INTO rated_outcomes (source, match_id, game_key, seat_user_ids, outcome, settled_at) VALUES ('room', ${id}, 'zone_match', ${[a, b]}, ${db.sql.json({ kind: 'result', sides })}, ${o.settled === false ? null : new Date()})`;
    for (const seat of o.receipts ?? []) {
      await db.sql`INSERT INTO rating_changes ${db.sql({
        source: 'room', match_id: id, seat_user_id: seat, rated_user_id: seat, subject_kind: 'user', game_key: 'zone_match', season_id: season, result: seat === a ? 'win' : 'loss',
        old_mmr: 1000, new_mmr: 1010, old_rp: 1000, new_rp: 1010, delta_rp: 10, opponent_kind: 'user', opponent_mmr: 1000, formula_version: 1, event_at: new Date(),
      })}`;
    }
  };

  beforeAll(clean);
  afterAll(async () => { await clean(); await db.sql.end({ timeout: 5 }); });
  beforeEach(async () => {
    await db.sql`TRUNCATE rating_changes, rated_outcomes, rated_admissions, game_ratings, rank_claims, seasons RESTART IDENTITY CASCADE`;
    for (const [number, status] of [[3, 'closed'], [4, 'open']] as const) {
      const [row] = await db.sql<Array<{ id: number }>>`INSERT INTO seasons (number, status, ends_at) VALUES (${number}, ${status}, ${status === 'closed' ? new Date() : null}) RETURNING id`;
      seasons[number] = row!.id;
    }
  });

  it('counts each season on the shared calendar and friend games apart', async () => {
    const [me, rival] = [await user(), await user()];
    await rate(await room(me, rival), me, rival, { season: 3, receipts: [me, rival] });
    await rate(await room(rival, me), rival, me, { receipts: [me, rival] });
    await room(me, rival);
    expect(await kickOffStatsRepo.totals(me, 4)).toEqual(expect.arrayContaining([
      { ranked: true, season: 'previous', result: 'win', played: 1 }, { ranked: true, season: 'current', result: 'loss', played: 1 }, { ranked: false, season: 'older', result: 'win', played: 1 },
    ]));
    expect(await kickOffStatsRepo.recent(me, 10)).toHaveLength(3);
    expect((await kickOffStatsRepo.closedSeasons()).map((s) => s.seasonNumber)).toEqual([3]);
  });

  it('gives a member the ranked matches a claimed guest played before signing up, never the guest\'s friend games', async () => {
    const [me, guest, rival] = [await user(), await user({ is_guest: true }), await user()];
    await rate(await room(guest, rival), guest, rival, { receipts: [guest, rival] });
    await room(guest, rival);
    await db.sql`INSERT INTO rank_claims (guest_user_id, member_user_id, link_type) VALUES (${guest}, ${me}, 'signup')`;
    expect(await kickOffStatsRepo.totals(me, 4)).toEqual([{ ranked: true, season: 'current', result: 'win', played: 1 }]);
    expect(await kickOffStatsRepo.recent(me, 10)).toMatchObject([{ mode: 'ranked', winner_user_id: me, ranked_delta_rp: 10 }]);
  });

  it('does not count the account against its own claimed guest record', async () => {
    const [me, guest] = [await user(), await user({ is_guest: true })];
    await rate(await room(me, guest), me, guest, { receipts: [me, guest] });
    await rate(await room(me, guest), me, guest, { settled: false });
    await room(me, guest);
    await db.sql`INSERT INTO rank_claims (guest_user_id, member_user_id, link_type) VALUES (${guest}, ${me}, 'signup')`;
    expect(await kickOffStatsRepo.totals(me, 4)).toEqual([]);
    expect(await kickOffStatsRepo.recent(me, 10)).toEqual([]);
  });

  it('counts the other room games by their final places, and never Kick Off or an unfinished room', async () => {
    const [me, rival] = [await user(), await user()];
    await room(me, rival, { game: 'tenable' });
    await room(rival, me, { game: 'darts501' });
    await room(me, rival, { game: 'tenable', places: [1, 1] });
    await room(me, rival, { game: 'codenames', places: [1, 1] });
    await room(me, rival);
    await room(me, rival, { game: 'tenable', status: 'cancelled' });
    const totals = await kickOffStatsRepo.otherGames(me);
    expect(totals).toHaveLength(3);
    expect(totals).toEqual(expect.arrayContaining([{ result: 'win', played: 2 }, { result: 'loss', played: 1 }, { result: 'draw', played: 1 }]));
  });

  it('leaves out a ranked room settled without a receipt, and shows one still being settled', async () => {
    const [me, rival] = [await user(), await user()];
    await rate(await room(me, rival), me, rival);
    expect(await kickOffStatsRepo.recent(me, 10)).toEqual([]);
    await rate(await room(me, rival), me, rival, { settled: false });
    expect(await kickOffStatsRepo.recent(me, 10)).toMatchObject([{ mode: 'ranked', ranked_delta_rp: null }]);
  });

  it('never shows a switched-off roster bot as a computer, and keeps a friend game whose opponent is gone', async () => {
    const [me, rival] = [await user(), await user()];
    const bot = await user({ is_ai: true, ai_kind: 'staged' });
    await room(me, bot);
    expect(await kickOffStatsRepo.recent(me, 10)).toMatchObject([{ opponent_is_ai: false, opponent_id: null }]);
    await room(me, rival);
    await db.sql`DELETE FROM users WHERE id = ${rival}`;
    expect(await kickOffStatsRepo.totals(me, 4)).toEqual([{ ranked: false, season: 'older', result: 'win', played: 2 }]);
    expect(await kickOffStatsRepo.recent(me, 1)).toMatchObject([{ opponent_id: null, winner_user_id: me }]);
  });
});
