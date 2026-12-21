import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';

/**
 * Opt-in, real PostgreSQL with the full schema, e.g. a schema-only copy of the local DB:
 *   ZONE_CARDS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_seatcards
 * Matches are written as the runtime leaves them (room_seats places from the engine's standings).
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.ZONE_CARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { loadSeatCards, seatCards, resetSeatCardCache } = await import('../../src/modules/room/games/zone-match/zone-match.seat-cards.js');
const { leaderboardClubs } = await import('../../src/modules/leaderboards/leaderboard-clubs.js');
const { roomService } = await import('../../src/modules/room/room.service.js');

describe.skipIf(!url)('zone match seat cards on real Postgres', () => {
  beforeAll(() => { db.sql = postgres(url!, { max: 4, onnotice: () => undefined }); });
  afterAll(async () => { await db.sql?.end(); });
  beforeEach(async () => {
    await db.sql`DELETE FROM room_matches`;
    await db.sql`DELETE FROM leaderboard_club_aliases WHERE club_id = 'invented-united'`;
    await db.sql`INSERT INTO leaderboard_club_aliases (alias, club_id) VALUES ('invented united', 'invented-united')`;
    leaderboardClubs.resetForTests();
    resetSeatCardCache();
  });

  const user = async (flags: { guest?: boolean; ai?: boolean; club?: string } = {}) => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, is_guest, is_ai, ai_kind, favorite_club)
      VALUES (${randomUUID()}, ${`z-${randomUUID().slice(0, 8)}`}, ${flags.guest ?? false}, ${flags.ai ?? false}, ${flags.ai ? 'ephemeral' : null}, ${flags.club ?? null})
      RETURNING id`;
    return row.id;
  };

  let minutesAgo = 1000;
  /** A zone match `minutesAgo` back (each call newer than the last), from the queue or a friends room. */
  async function match(a: string, b: string, places: [number | null, number | null], opts: { status?: 'completed' | 'cancelled' | 'active' | 'ready'; friends?: boolean; game?: string; origin?: 'queue'; purged?: boolean } = {}) {
    minutesAgo -= 10;
    const friends = opts.friends ?? false;
    const [lobby] = await db.sql<Array<{ id: string }>>`
      INSERT INTO lobbies (mode, host_user_id, status, game_mode, room_game, invite_code)
      VALUES (${friends ? 'friendly' : 'ranked'}, ${a}, 'closed', 'room_game', 'zone_match', ${friends ? randomUUID().slice(0, 8) : null}) RETURNING id`;
    const status = opts.status ?? 'completed';
    const live = status === 'active' || status === 'ready';
    const [m] = await db.sql<Array<{ id: string }>>`
      INSERT INTO room_matches (game, engine_version, lobby_id, status, state, phase_deadline_at, result, created_at, origin)
      VALUES (${opts.game ?? 'zone_match'}, 4, ${lobby.id}, ${status}, ${status === 'active' ? db.sql.json({}) : null}, ${live ? new Date(Date.now() + 60_000) : null},
        ${live ? null : db.sql.json({ reason: status === 'completed' ? 'score' : 'cancelled', standings: [] })},
        now() - make_interval(mins => ${minutesAgo}), ${opts.origin ?? null})
      RETURNING id`;
    await db.sql`
      INSERT INTO room_seats (match_id, user_id, slot, seat, admitted, active, place)
      VALUES (${m.id}, ${a}, 0, 0, true, ${live}, ${places[0]}), (${m.id}, ${b}, 1, 1, true, ${live}, ${places[1]})`;
    // The lobby purge (closed lobbies after 30 days): room_matches.lobby_id goes null.
    if (opts.purged) await db.sql`DELETE FROM lobbies WHERE id = ${lobby.id}`;
    return m.id;
  }

  it('reads the last three queue matches, newest first, from each side', async () => {
    const me = await user({ club: 'Invented United' });
    const rival = await user();
    await match(me, rival, [2, 1]); // oldest: falls off
    await match(me, rival, [1, 2]); // W
    await match(rival, me, [1, 1]); // D (both first)
    await match(rival, me, [1, 2]); // L for me (I'm the second seat)
    const cards = await loadSeatCards([me, rival], null);
    expect(cards.get(me)).toEqual({ form: ['L', 'D', 'W'], clubId: 'invented-united', country: null });
    expect(cards.get(rival)).toEqual({ form: ['W', 'D', 'L'], clubId: null, country: null });
  });

  it('counts a walkover (left / idle: the engine places the leaver second) and skips cancelled, friends and other games', async () => {
    const me = await user();
    const rival = await user();
    await match(me, rival, [2, 1]); // I left: L
    await match(me, rival, [null, null], { status: 'cancelled' });
    await match(me, rival, [1, 2], { friends: true });
    await match(me, rival, [1, 2], { game: 'conexiones' });
    await match(me, rival, [1, 2]); // rival went idle: W
    expect((await loadSeatCards([me], null)).get(me)?.form).toEqual(['W', 'L']);
  });

  it("a match's cards cover only the matches before it, and stay the same once it is over", async () => {
    const me = await user({ club: 'invented united' });
    const bot = await user({ ai: true });
    const rival = await user();
    await match(me, rival, [1, 2]);
    const current = await match(me, bot, [null, null], { status: 'active' });
    const live = await seatCards(current, [{ user_id: me }, { user_id: bot, is_ai: true }]);
    expect(live.get(me)).toEqual({ form: ['W'], clubId: 'invented-united', country: null });
    expect(live.get(bot)?.clubId).toBeTruthy();
    await db.sql`UPDATE room_matches SET status = 'completed', result = ${db.sql.json({ reason: 'score', standings: [] })}, phase_deadline_at = NULL WHERE id = ${current}`;
    await db.sql`UPDATE room_seats SET place = CASE WHEN user_id = ${me} THEN 2 ELSE 1 END, active = false WHERE match_id = ${current}`;
    await match(me, rival, [2, 1]);
    resetSeatCardCache();
    const later = await seatCards(current, [{ user_id: me }, { user_id: bot, is_ai: true }]);
    expect(later.get(me)).toEqual(live.get(me));
    expect(later.get(bot)).toEqual(live.get(bot));
    // The queue screen's own card: everything up to now.
    expect((await loadSeatCards([me], null)).get(me)?.form).toEqual(['L', 'L', 'W']);
  });

  it('a guest has their own form and no club', async () => {
    const guest = await user({ guest: true, club: 'Invented United' });
    const rival = await user();
    await match(guest, rival, [1, 2]);
    expect((await loadSeatCards([guest], null)).get(guest)).toEqual({ form: ['W'], clubId: null, country: null });
  });

  it('the room snapshot carries each seat card for a zone match, and nothing for other games', async () => {
    const me = await user({ club: 'Invented United' });
    const rival = await user();
    await match(me, rival, [1, 2]);
    const current = await match(me, rival, [null, null], { status: 'ready' });
    const snap = await roomService.snapshot(current, me);
    const seats = (snap?.seats ?? []) as Array<{ userId: string; form?: string[]; clubId?: string | null }>;
    expect(seats.find((x) => x.userId === me)).toMatchObject({ form: ['W'], clubId: 'invented-united' });
    expect(seats.find((x) => x.userId === rival)).toMatchObject({ form: ['L'], clubId: null });
    await db.sql`UPDATE room_seats SET active = false WHERE match_id = ${current}`;
    const other = await match(me, rival, [null, null], { status: 'ready', game: 'conexiones' });
    const plain = (await roomService.snapshot(other, me))?.seats as Array<Record<string, unknown>>;
    expect(plain.every((x) => !('form' in x) && !('clubId' in x))).toBe(true);
  });

  it('a queue match still counts once its synthetic lobby is purged (origin kept on the match); a purged friends match never did', async () => {
    const me = await user();
    const rival = await user();
    await match(me, rival, [1, 2], { origin: 'queue', purged: true }); // W
    await match(me, rival, [2, 1], { friends: true, purged: true }); // not a queue match
    await match(me, rival, [2, 1], { purged: true }); // an old queue match (no origin) whose lobby went: no longer known
    expect((await loadSeatCards([me], null)).get(me)?.form).toEqual(['W']);
  });
});
