import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (REWARDS_TEST_DATABASE_URL, a local clone with every migration applied): the worker that
 * turns committed rows into player events. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.REWARDS_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

const url = process.env.REWARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_rewards_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local rewards test database required');

const { runPlayerEvents } = await import('../../src/modules/player-events/player-events.worker.js');
const rewards = await import('../../src/modules/rewards/rewards.service.js');
const streaks = await import('../../src/modules/rewards/streak.service.js');
const { gameName } = await import('../../src/modules/player-events/player-events.sources.js');

/** Later than every row and cursor another test left behind; each test reads its own hour. */
let clock = Date.parse('2027-03-01T00:00:00Z');
let T0: Date;
const plus = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

const newUser = async (over: Record<string, unknown> = {}) => {
  const id = randomUUID();
  await db.sql`INSERT INTO users ${db.sql({ id, nickname: `pe-${id.slice(0, 8)}`, is_guest: false, country: 'GE', created_at: new Date('2026-12-22T00:00:00Z'), ...over })}`;
  return id;
};
const finish = (userId: string, at: Date, over: Record<string, unknown> = {}) => db.sql`
  INSERT INTO reward_finishes ${db.sql({
    source: 'tenable_daily', ref: randomUUID(), user_id: userId, game_key: 'tenable_daily', kind: 'daily', finished_at: at, good: true,
    outcome: 'counted', reason: null, local_day: at.toISOString().slice(0, 10), utc_day: at.toISOString().slice(0, 10), created_at: at, ...over,
  })}`;
const streakDay = (userId: string, day: string, createdAt: Date) => db.sql`
  INSERT INTO streak_days (user_id, local_day, time_zone, first_at, ends_at, rule, finish_source, finish_ref, created_at)
  VALUES (${userId}, ${day}, 'America/Argentina/Buenos_Aires', ${new Date(`${day}T12:00:00Z`)}, ${new Date(Date.parse(`${day}T03:00:00Z`) + 86_400_000)}, 'play', 'sky_shot', ${randomUUID()}, ${createdAt})`;
const dayOf = (n: number) => new Date(T0.getTime() + n * 86_400_000).toISOString().slice(0, 10);
/** `h` hours (UTC) into day `n`; the streak day turns at 3. */
const hourOf = (n: number, h: number) => new Date(Date.parse(`${dayOf(n)}T00:00:00Z`) + h * 3_600_000);
const streakProfile = (userId: string, freezes: number, over: Record<string, unknown> = {}) => db.sql`
  INSERT INTO streak_profiles ${db.sql({ user_id: userId, freezes, starter_at: T0, ...over })}`;
const roomMatch = async (at: Date, players: Array<{ id: string; withdrawn?: boolean }>, over: Record<string, unknown> = {}) => {
  const id = randomUUID();
  const standings = players.map((p, i) => ({ seat: i, userId: p.id, points: 3 - i, roundWins: 0, place: i + 1, withdrawn: p.withdrawn ?? false }));
  await db.sql`INSERT INTO room_matches ${db.sql({ id, game: 'zone_match', engine_version: 1, status: 'completed', result: db.sql.json({ standings }), started_at: new Date(at.getTime() - 300_000), ended_at: at, ...over })}`;
  for (const [i, p] of players.entries()) await db.sql`INSERT INTO room_seats ${db.sql({ match_id: id, user_id: p.id, slot: i, seat: i, admitted: true, active: false, place: i + 1 })}`;
  return id;
};
const olderMatch = async (at: Date, winner: string | null, players: string[], over: Record<string, unknown> = {}) => {
  const id = randomUUID();
  await db.sql`INSERT INTO matches ${db.sql({
    id, mode: 'friendly', game_variant: 'friendly_party_quiz', status: 'completed', winner_user_id: winner, started_at: new Date(at.getTime() - 300_000), ended_at: at,
    current_q_index: 0, total_questions: 10, state_payload: db.sql.json({}), ...over,
  })}`;
  for (const [i, p] of players.entries()) await db.sql`INSERT INTO match_players ${db.sql({ match_id: id, user_id: p, seat: i + 1 })}`;
  return id;
};
const gamesOf = async (userId: string) => (await eventsOf(userId)).filter((e) => e.event === 'game_finished');
const eventsOf = async (userId: string) => (await db.sql<Array<{ event: string; props: Record<string, unknown> }>>`
  SELECT event, props FROM analytics.player_events WHERE user_id = ${userId} ORDER BY occurred_at, event`).map((r) => ({ event: r.event, ...r.props }));

describe('game names', () => {
  it.each([
    ['ranked:zone_match', 'quiz_match'], ['ranked:football_grid', 'tic_tac_toe'], ['tic_tac_toe', 'tic_tac_toe'],
    ['tenable_daily', 'tenable'], ['ranked:tenable', 'tenable'], ['dc:missingXi', 'missing_xi'], ['grid_daily', 'grid_daily'], ['sky_shot', 'sky_shot'],
  ])('%s is %s', (key, name) => expect(gameName(key)).toBe(name));
});

describe.skipIf(!url)('player events on real Postgres', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    rewards.setRewardsEnabledForTests(true);
    await db.sql`INSERT INTO reward_activation (activated_at, heartbeat_at) VALUES ('2026-12-21T18:00:00Z', now()) ON CONFLICT (id) DO UPDATE SET activated_at = EXCLUDED.activated_at`;
  });
  afterAll(async () => { rewards.setRewardsEnabledForTests(null); await db.sql.end({ timeout: 5 }); });
  beforeEach(async () => {
    clock += 30 * 86_400_000;
    T0 = new Date(clock);
    await db.sql`DELETE FROM analytics.player_event_cursors`;
    await runPlayerEvents(T0);
  });

  it('starts from now: earlier rows are not news', async () => {
    const u = await newUser({ created_at: plus(-600) });
    await finish(u, plus(-300));
    await runPlayerEvents(plus(5));
    expect(await eventsOf(u)).toEqual([]);
  });

  it('the very first run reads nothing back', async () => {
    const u = await newUser();
    await db.sql`DELETE FROM analytics.player_event_cursors`;
    await finish(u, plus(18));
    await runPlayerEvents(plus(20));
    await runPlayerEvents(plus(22));
    expect(await eventsOf(u)).toEqual([]);
  });

  it('knows who played as a guest before signing up', async () => {
    const u = await newUser({ created_at: plus(1) });
    await db.sql`INSERT INTO guest_journeys ${db.sql({ guest_id: randomUUID(), created_at: plus(0), linked_user_id: u, linked_at: plus(1), link_type: 'signup', first_play_at: plus(0) })}`;
    await runPlayerEvents(plus(5));
    expect(await eventsOf(u)).toEqual([{ event: 'account_created', played_as_guest: true }]);
  });

  it('a repaired streak is one piece of news, whatever freezes the repair took', async () => {
    const u = await newUser();
    await streakProfile(u, 0);
    for (const n of [1, 2, 3, 5]) await streakDay(u, dayOf(n), plus(-100_000));
    await db.sql`INSERT INTO streak_ledger (key, user_id, kind, coins, local_day, detail, created_at) VALUES (${`repair:${u}`}, ${u}, 'repair', 1000, ${dayOf(5)}, ${db.sql.json({ days: 3 })}, ${hourOf(5, 5)})`;
    await db.sql`INSERT INTO streak_cover_days (user_id, local_day, kind, created_at) VALUES (${u}, ${dayOf(4)}, 'freeze', ${hourOf(5, 5)})`;
    await db.sql`UPDATE analytics.player_event_cursors SET read_through = ${hourOf(5, 4.9)}`;
    await runPlayerEvents(hourOf(5, 5.5));
    expect(await eventsOf(u)).toEqual([{ event: 'streak_repaired', days: 3 }]);
  });

  it('a new member: the account, then the first game once', async () => {
    const u = await newUser({ created_at: plus(1) });
    await finish(u, plus(4));
    await finish(u, plus(8), { source: 'ggt', game_key: 'guess_the_goal', kind: 'game', good: false });
    await runPlayerEvents(plus(10));
    expect(await eventsOf(u)).toEqual([
      { event: 'account_created', played_as_guest: false },
      { event: 'first_game_completed', game: 'tenable', mode: 'daily', good_result: true, minutes_since_signup: 3 },
      { event: 'game_finished', game: 'tenable', mode: 'daily', good_result: true },
      { event: 'game_finished', game: 'guess_the_goal', mode: 'solo', good_result: false },
    ]);
    // The windows overlap, so the same rows are read again.
    await runPlayerEvents(plus(12));
    await finish(u, plus(13));
    await runPlayerEvents(plus(15));
    const names = (await eventsOf(u)).map((e) => e.event);
    expect(names.filter((n) => n === 'first_game_completed')).toHaveLength(1);
    expect(names.filter((n) => n === 'game_finished')).toHaveLength(3);
  });

  it('a member from before the worker has no first game to report', async () => {
    const u = await newUser({ created_at: new Date('2026-05-01T00:00:00Z') });
    await finish(u, plus(1));
    await runPlayerEvents(plus(5));
    expect((await eventsOf(u)).map((e) => e.event)).toEqual(['game_finished']);
  });

  it('one match recorded by its game and by its rank is one event; walk-outs are none; friend rooms count', async () => {
    const [ranked, quitter, friend] = [await newUser(), await newUser(), await newUser()];
    const ref = randomUUID();
    await finish(ranked, plus(1), { source: 'auction', ref, game_key: 'auction', kind: 'game', outcome: 'capped', reason: 'ranked_limit', good: false });
    await finish(ranked, new Date(plus(1).getTime() + 8_000), { source: 'rank:auction', ref, game_key: 'ranked:auction', kind: 'ranked', outcome: 'replay', good: true });
    await finish(quitter, plus(1), { source: 'rank:room', game_key: 'ranked:tenable', kind: 'ranked', outcome: 'not_eligible', reason: 'forfeit' });
    await finish(friend, plus(1), { source: 'auction', game_key: 'auction', kind: 'game', outcome: 'not_eligible', reason: 'friend_room', good: false });
    await runPlayerEvents(plus(5));
    expect((await eventsOf(ranked)).filter((e) => e.event === 'game_finished')).toEqual([{ event: 'game_finished', game: 'auction', mode: 'ranked', good_result: true }]);
    expect(await eventsOf(quitter)).toEqual([]);
    expect(await eventsOf(friend)).toContainEqual({ event: 'game_finished', game: 'auction', mode: 'friends' });
  });

  it('reads both rows of a match even when a window ends between them', async () => {
    const u = await newUser();
    const ref = randomUUID();
    await finish(u, new Date(plus(5).getTime() - 34_000), { source: 'auction', ref, game_key: 'auction', kind: 'game', good: false });
    await finish(u, new Date(plus(5).getTime() - 26_000), { source: 'rank:auction', ref, game_key: 'ranked:auction', kind: 'ranked', good: true });
    await runPlayerEvents(plus(5));
    await runPlayerEvents(plus(7));
    expect(await gamesOf(u)).toEqual([{ event: 'game_finished', game: 'auction', mode: 'ranked', good_result: true }]);
  });

  it('a rated Auction is ranked even before its rank is settled', async () => {
    const u = await newUser();
    const ref = randomUUID();
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`INSERT INTO rated_admissions ${tx({ source: 'auction', match_id: ref, game_key: 'auction', season_id: 1, ruleset: 'x', formula_version: 1, seats: tx.json([]), seat_user_ids: [u] })}`;
    });
    await finish(u, plus(1), { source: 'auction', ref, game_key: 'auction', kind: 'game' });
    await finish(u, plus(2), { source: 'auction', game_key: 'auction', kind: 'game' });
    await runPlayerEvents(plus(5));
    expect((await gamesOf(u)).map((e) => (e as { mode?: string }).mode)).toEqual(['ranked', 'online']);
  });

  it('an unrated queue match is an online game, not a solo one', async () => {
    const u = await newUser();
    await finish(u, plus(1), { source: 'ttt', game_key: 'tic_tac_toe', kind: 'game' });
    await runPlayerEvents(plus(5));
    expect(await gamesOf(u)).toEqual([{ event: 'game_finished', game: 'tic_tac_toe', mode: 'online', good_result: true }]);
  });

  it('games with friends count, also as the first one; a cancelled one does not; walking out is not finishing', async () => {
    const [a, b, left, cancelled] = [await newUser({ created_at: plus(1) }), await newUser(), await newUser(), await newUser()];
    await roomMatch(plus(2), [{ id: a }, { id: b }, { id: left, withdrawn: true }]);
    await roomMatch(plus(2), [{ id: cancelled }], { status: 'cancelled' });
    await finish(a, plus(3));
    await runPlayerEvents(plus(5));
    expect(await eventsOf(a)).toEqual([
      { event: 'account_created', played_as_guest: false },
      { event: 'first_game_completed', game: 'quiz_match', mode: 'friends', minutes_since_signup: 1 },
      { event: 'game_finished', game: 'quiz_match', mode: 'friends' },
      { event: 'game_finished', game: 'tenable', mode: 'daily', good_result: true },
    ]);
    expect(await eventsOf(b)).toEqual([{ event: 'game_finished', game: 'quiz_match', mode: 'friends' }]);
    for (const u of [left, cancelled]) expect(await eventsOf(u)).toEqual([]);
  });

  it('duels, Party Quiz and the old Quiz Match count; whoever dropped out did not finish', async () => {
    const [a, b] = [await newUser(), await newUser()];
    const duel = randomUUID();
    await db.sql`INSERT INTO duel_matches ${db.sql({ id: duel, game: 'pistas', engine_version: 1, status: 'completed', result: db.sql.json({ leftSeat: 1 }), started_at: plus(0), ended_at: plus(1) })}`;
    for (const [seat, u] of [a, b].entries()) await db.sql`INSERT INTO duel_participants ${db.sql({ match_id: duel, seat, user_id: u, active: false })}`;
    await olderMatch(plus(2), a, [a, b], { state_payload: db.sql.json({ droppedUserIds: [b] }) });
    await olderMatch(plus(3), a, [a, b], { mode: 'ranked', game_variant: 'ranked_sim' });
    await olderMatch(plus(4), a, [a, b], { mode: 'ranked', game_variant: 'ranked_sim', state_payload: db.sql.json({ winnerDecisionMethod: 'forfeit' }) });
    await runPlayerEvents(plus(6));
    expect(await gamesOf(a)).toEqual([
      { event: 'game_finished', game: 'pistas', mode: 'friends' }, { event: 'game_finished', game: 'party_quiz', mode: 'friends' },
      { event: 'game_finished', game: 'quiz_match', mode: 'ranked', good_result: true }, { event: 'game_finished', game: 'quiz_match', mode: 'ranked', good_result: true },
    ]);
    expect(await gamesOf(b)).toEqual([{ event: 'game_finished', game: 'quiz_match', mode: 'ranked', good_result: false }]);
  });

  it('an online table without a rating counts too; a rated one is left to its rank', async () => {
    const [unrated, rated] = [await newUser(), await newUser()];
    await roomMatch(plus(2), [{ id: unrated }], { origin: 'queue', game: 'buscaminas' });
    const id = await roomMatch(plus(2), [{ id: rated }], { origin: 'queue' });
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`INSERT INTO rated_admissions ${tx({ source: 'room', match_id: id, game_key: 'zone_match', season_id: 1, ruleset: 'x', formula_version: 1, seats: tx.json([]), seat_user_ids: [rated] })}`;
    });
    await runPlayerEvents(plus(5));
    expect(await gamesOf(unrated)).toEqual([{ event: 'game_finished', game: 'buscaminas', mode: 'online' }]);
    expect(await gamesOf(rated)).toEqual([]);
  });

  it('the game decides who quit: idling out is not finishing, leaving once it is decided is', async () => {
    const [winner, idler, lateLeaver] = [await newUser(), await newUser(), await newUser()];
    await roomMatch(plus(2), [{ id: winner }, { id: idler }], { game: 'conexiones', engine_version: 99, state: db.sql.json({ quit: [false, true] }) });
    await roomMatch(plus(2), [{ id: winner }, { id: lateLeaver, withdrawn: true }], { game: 'conexiones', engine_version: 99, state: db.sql.json({ quit: [false, false] }) });
    await runPlayerEvents(plus(5));
    expect(await gamesOf(winner)).toHaveLength(2);
    expect(await gamesOf(idler)).toEqual([]);
    expect(await gamesOf(lateLeaver)).toHaveLength(1);
  });

  it('leaving a team that then wins is not finishing', async () => {
    const [stayed, left] = [await newUser(), await newUser()];
    await roomMatch(plus(2), [{ id: left, withdrawn: true }, { id: stayed }], { game: 'conexiones', engine_version: 99, state: db.sql.json({}) });
    await db.sql`UPDATE room_seats SET place = 1 WHERE user_id = ${stayed}`;
    await runPlayerEvents(plus(5));
    expect(await gamesOf(stayed)).toHaveLength(1);
    expect(await gamesOf(left)).toEqual([]);
  });

  it('a match someone left in its first seconds is no game', async () => {
    const [a, b] = [await newUser(), await newUser()];
    await roomMatch(plus(2), [{ id: a }, { id: b, withdrawn: true }], { started_at: new Date(plus(2).getTime() - 10_000) });
    await olderMatch(plus(2), a, [a, b], { started_at: new Date(plus(2).getTime() - 10_000) });
    await runPlayerEvents(plus(5));
    for (const u of [a, b]) expect(await eventsOf(u)).toEqual([]);
  });

  it('Tic Tac Toe with friends: a best of three is one game once it is over, its rematch another; the queue is left to the rewards', async () => {
    const [a, b, queued] = [await newUser(), await newUser(), await newUser()];
    const series = randomUUID();
    // The boards' content is not read here.
    const withoutContent = (run: (tx: typeof db.sql) => Promise<unknown>) => db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await run(tx as unknown as typeof db.sql);
    });
    const board = async (minute: number, winner: string, players: string[], over: Record<string, unknown> = {}) => {
      const id = await olderMatch(plus(minute), winner, players, { game_variant: 'football_grid' });
      await withoutContent((tx) => tx`INSERT INTO football_grid_matches ${tx({
        match_id: id, pairing_token: randomUUID(), board_id: randomUUID(), content_release_id: randomUUID(), alias_release_id: randomUUID(), resolver_policy_version: 1,
        board_checksum: 'x', status: 'completed', phase: 'terminal', origin: 'code', opener_user_id: a, series_id: series, ...over,
      })}`);
      return id;
    };
    await withoutContent((tx) => tx`INSERT INTO football_grid_series ${tx({ id: series, origin: 'code', format: 'bo3', next_opener_seat: 1 })}`);
    const advance = (last: string, gameIndex: number, closedAt: Date | null) => withoutContent((tx) => tx`
      UPDATE football_grid_series SET last_advanced_match_id = ${last}, game_index = ${gameIndex}, closed_at = ${closedAt} WHERE id = ${series}`);

    await board(1, queued, [queued], { origin: 'random', series_id: null });
    await advance(await board(1, a, [a, b]), 2, null);
    await runPlayerEvents(plus(2));
    for (const u of [a, b, queued]) expect(await gamesOf(u)).toEqual([]);

    await advance(await board(3, a, [a, b]), 2, plus(3));
    await runPlayerEvents(plus(5));
    for (const u of [a, b]) expect(await gamesOf(u)).toEqual([{ event: 'game_finished', game: 'tic_tac_toe', mode: 'friends' }]);

    // The rematch is a series of its own: b walks out of its first board. In the next one, seconds after it began.
    for (const [minute, seconds] of [[7, 300], [8, 5]] as const) {
      const rematch = randomUUID();
      const id = await board(minute, a, [a, b], { status: 'forfeited', series_id: rematch });
      await db.sql`UPDATE matches SET started_at = ${new Date(plus(minute).getTime() - seconds * 1000)} WHERE id = ${id}`;
      await withoutContent((tx) => tx`INSERT INTO football_grid_series ${tx({ id: rematch, origin: 'code', format: 'bo3', next_opener_seat: 1, last_advanced_match_id: id, game_index: 1, closed_at: plus(minute) })}`);
    }
    await runPlayerEvents(plus(10));
    expect(await gamesOf(a)).toHaveLength(2);
    expect(await gamesOf(b)).toHaveLength(1);
    expect(await gamesOf(queued)).toEqual([]);
  });

  it('a row that only shows up behind the cursor is still read', async () => {
    const u = await newUser();
    await runPlayerEvents(plus(20));
    await finish(u, plus(15));
    await runPlayerEvents(plus(22));
    expect(await gamesOf(u)).toHaveLength(1);
  });

  it('leaves a source alone while another server is on it', async () => {
    const u = await newUser();
    await finish(u, plus(1));
    await db.sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('player-events:games'))`;
      await runPlayerEvents(plus(5));
      expect(await gamesOf(u)).toEqual([]);
    });
    await runPlayerEvents(plus(7));
    expect(await gamesOf(u)).toHaveLength(1);
  });

  it('never waits for a player who is paying', async () => {
    const u = await newUser();
    await finish(u, plus(1));
    await db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM users WHERE id = ${u} FOR UPDATE`;
      await runPlayerEvents(plus(5));
      expect(await gamesOf(u)).toHaveLength(1);
    });
  });

  it('guests, bots, partner players and closed accounts have no events', async () => {
    const outsiders = [
      await newUser({ is_guest: true, created_at: plus(1) }), await newUser({ is_ai: true, ai_kind: 'ephemeral', created_at: plus(1) }), await newUser({ is_seed: true, created_at: plus(1) }),
      await newUser({ is_banned: true, created_at: plus(1) }), await newUser({ pending_deletion_at: plus(1), created_at: plus(1) }), await newUser({ role: 'partner_staff', created_at: plus(1) }),
    ];
    for (const u of outsiders) await finish(u, plus(2));
    await runPlayerEvents(plus(5));
    for (const u of outsiders) expect(await eventsOf(u)).toEqual([]);
  });

  it('a streak grows across a day a freeze kept', async () => {
    const u = await newUser();
    const day = (n: number) => new Date(T0.getTime() + n * 86_400_000).toISOString().slice(0, 10);
    await db.sql`INSERT INTO streak_profiles (user_id, freezes, starter_at) VALUES (${u}, 2, ${T0})`;
    await streakDay(u, day(-3), plus(-4000));
    await streakDay(u, day(-2), plus(-2500));
    await db.sql`INSERT INTO streak_cover_days (user_id, local_day, kind) VALUES (${u}, ${day(-1)}, 'freeze')`;
    await streakDay(u, day(0), plus(2));
    await runPlayerEvents(plus(5));
    expect(await eventsOf(u)).toContainEqual({ event: 'streak_extended', days: 3, milestone: true });
  });

  it('someone who stays away: freeze used, then the warning, then the loss', async () => {
    const u = await newUser();
    await db.sql`INSERT INTO reward_profiles (user_id, time_zone, zone_source) VALUES (${u}, 'Asia/Tbilisi', 'browser')`;
    const day = (n: number) => new Date(T0.getTime() + n * 86_400_000).toISOString().slice(0, 10);
    await db.sql`INSERT INTO streak_profiles (user_id, freezes, starter_at) VALUES (${u}, 1, ${T0})`;
    for (const n of [1, 2, 3]) await streakDay(u, day(n), plus(-100_000));
    const hour = (n: number, h: number) => new Date(Date.parse(`${day(n)}T00:00:00Z`) + h * 3_600_000);

    await runPlayerEvents(hour(4, 16));
    expect(await eventsOf(u)).toEqual([]);
    await runPlayerEvents(hour(5, 4));
    expect(await eventsOf(u)).toEqual([{ event: 'streak_freeze_used', days: 3, freezes_left: 0 }]);
    await runPlayerEvents(hour(5, 16));
    await runPlayerEvents(hour(5, 17));
    expect(await eventsOf(u)).toEqual([
      { event: 'streak_freeze_used', days: 3, freezes_left: 0 }, { event: 'streak_at_risk', days: 3, hours_left: 11 },
    ]);
    await runPlayerEvents(hour(6, 4));
    expect(await eventsOf(u)).toContainEqual({ event: 'streak_lost', days: 3, repair_coins: 1000, repair_until: hour(8, 3).toISOString() });
    // Nothing was settled for the player: that still happens when they come back.
    expect((await db.sql`SELECT freezes, lost_day FROM streak_profiles WHERE user_id = ${u}`)[0]).toMatchObject({ freezes: 1, lost_day: null });
  });

  it('playing right after midnight does not hide what the night before cost', async () => {
    const [saved, lost] = [await newUser(), await newUser()];
    // One freeze kept day 4; the other lost there. Both played day 5 before the worker looked again.
    await streakProfile(saved, 1);
    await streakProfile(lost, 0, { lost_run_end: dayOf(3), lost_day: dayOf(4), lost_length: 3 });
    for (const u of [saved, lost]) for (const n of [1, 2, 3, 5]) await streakDay(u, dayOf(n), plus(-100_000));
    await db.sql`INSERT INTO streak_cover_days (user_id, local_day, kind) VALUES (${saved}, ${dayOf(4)}, 'freeze')`;
    await runPlayerEvents(hourOf(5, 4));
    expect(await eventsOf(saved)).toEqual([{ event: 'streak_freeze_used', days: 3, freezes_left: 1 }]);
    expect(await eventsOf(lost)).toEqual([{ event: 'streak_lost', days: 3, repair_coins: 1000, repair_until: hourOf(6, 3 + 24).toISOString() }]);
  });

  it('a loss from before the worker is not news', async () => {
    const u = await newUser();
    await streakProfile(u, 0);
    for (const n of [-5, -4, -3]) await streakDay(u, dayOf(n), plus(-100_000));
    await runPlayerEvents(hourOf(0, 4));
    expect(await eventsOf(u)).toEqual([]);
  });

  it('says what the game itself says when the player comes back', async () => {
    const cases = [0, 1, 2, 3].flatMap((freezes) => [1, 2, 3, 4, 5].map((away) => ({ freezes, away })));
    for (const { freezes, away } of cases) {
      const u = await newUser();
      await streakProfile(u, freezes);
      for (const n of [1, 2, 3, 4]) await streakDay(u, dayOf(n), plus(-100_000));
      const now = hourOf(4 + away, 5);
      await db.sql`DELETE FROM analytics.player_event_cursors`;
      await db.sql`INSERT INTO analytics.player_event_cursors (source, started_at, read_through, ran_at) VALUES ('standings', ${T0}, ${T0}, 'epoch')`;
      await runPlayerEvents(now);
      const said = await eventsOf(u);
      const state = (await streaks.streakState(u, now))!;
      const expected: unknown[] = [];
      if (state.lost?.canRepair) expected.push({ event: 'streak_lost', days: state.lost.days, repair_coins: state.lost.repairCoins, repair_until: state.lost.repairUntil });
      if (state.saved) expected.push({ event: 'streak_freeze_used', days: state.days, freezes_left: state.saved.freezesLeft });
      expect(said, `${freezes} freezes, ${away} days on`).toEqual(expected);
      // The same once the game has written it down.
      await db.sql`DELETE FROM analytics.player_events WHERE user_id = ${u}`;
      await db.sql`UPDATE analytics.player_event_cursors SET ran_at = 'epoch'`;
      await runPlayerEvents(now);
      expect(await eventsOf(u), `${freezes} freezes, ${away} days on, settled`).toEqual(expected);
    }
  });

  it('short streaks are left alone', async () => {
    const u = await newUser();
    await db.sql`INSERT INTO streak_profiles (user_id, freezes, starter_at) VALUES (${u}, 0, ${T0})`;
    await streakDay(u, new Date(T0.getTime() + 86_400_000).toISOString().slice(0, 10), plus(-100_000));
    await runPlayerEvents(new Date(T0.getTime() + 3.2 * 86_400_000));
    expect(await eventsOf(u)).toEqual([]);
  });

  it('friends: a waiting request for the receiver, a friendship for both, nothing for a bot', async () => {
    const [a, b, bot] = [await newUser(), await newUser(), await newUser({ is_ai: true, ai_kind: 'ephemeral' })];
    await db.sql`INSERT INTO friend_requests (sender_user_id, receiver_user_id, status, created_at) VALUES (${a}, ${b}, 'pending', ${plus(1)}), (${a}, ${bot}, 'pending', ${plus(1)})`;
    await runPlayerEvents(plus(3));
    expect(await eventsOf(b)).toEqual([{ event: 'friend_request_received' }]);
    await db.sql`UPDATE friend_requests SET status = 'accepted' WHERE receiver_user_id = ${b}`;
    const [low, high] = [a, b].sort();
    await db.sql`INSERT INTO friendships (user_low_id, user_high_id, created_at) VALUES (${low!}, ${high!}, ${plus(4)})`;
    await runPlayerEvents(plus(6));
    expect(await eventsOf(a)).toEqual([{ event: 'friend_added', sent_the_request: true }]);
    expect(await eventsOf(b)).toContainEqual({ event: 'friend_added', sent_the_request: false });
    expect(await eventsOf(bot)).toEqual([]);
  });

  it('a request taken back and sent again is told once a day', async () => {
    const [a, b] = [await newUser(), await newUser()];
    for (const minute of [1, 4, 7]) {
      const [r] = await db.sql<Array<{ id: string }>>`INSERT INTO friend_requests (sender_user_id, receiver_user_id, status, created_at) VALUES (${a}, ${b}, 'pending', ${plus(minute)}) RETURNING id`;
      await runPlayerEvents(plus(minute + 2));
      await db.sql`UPDATE friend_requests SET status = 'cancelled' WHERE id = ${r!.id}`;
    }
    expect(await eventsOf(b)).toEqual([{ event: 'friend_request_received' }]);
  });

  it('a request answered before the worker looked is not told', async () => {
    const [a, b] = [await newUser(), await newUser()];
    await db.sql`INSERT INTO friend_requests (sender_user_id, receiver_user_id, status, created_at) VALUES (${a}, ${b}, 'accepted', ${plus(1)})`;
    await runPlayerEvents(plus(5));
    expect(await eventsOf(b)).toEqual([]);
  });

  it('friends again: only this time decides who asked', async () => {
    const [a, b] = [await newUser(), await newUser()];
    await db.sql`INSERT INTO friend_requests (sender_user_id, receiver_user_id, status, created_at) VALUES (${a}, ${b}, 'accepted', ${plus(-9000)}), (${b}, ${a}, 'accepted', ${plus(1)})`;
    const [low, high] = [a, b].sort();
    await db.sql`INSERT INTO friendships (user_low_id, user_high_id, created_at) VALUES (${low!}, ${high!}, ${plus(2)})`;
    await runPlayerEvents(plus(5));
    expect(await eventsOf(a)).toEqual([{ event: 'friend_added', sent_the_request: false }]);
    expect(await eventsOf(b)).toEqual([{ event: 'friend_added', sent_the_request: true }]);
  });

  it('purchases: real money only, never a charge that is refunded', async () => {
    const u = await newUser();
    const [product] = await db.sql<Array<{ id: string }>>`
      INSERT INTO store_products (slug, type, price_cents, is_active, metadata) VALUES (${`pe-${randomUUID()}`}, 'coin_pack', 299, true, '{}') RETURNING id`;
    const buy = (over: Record<string, unknown>) => db.sql`
      INSERT INTO store_purchases ${db.sql({ user_id: u, product_id: product!.id, status: 'completed', amount_cents: 299, currency: 'usd', fulfilled_at: plus(1), created_at: plus(1), ...over })}`;
    await buy({});
    await buy({ currency: 'coins' });
    await buy({ status: 'pending', fulfilled_at: null });
    await buy({ grant_result: db.sql.json({ duplicateOf: randomUUID() }), fulfilled_at: plus(0.5) });
    await buy({ fulfilled_at: plus(2) });
    await runPlayerEvents(plus(5));
    const events = await eventsOf(u);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ event: 'purchase_completed', product_type: 'coin_pack', amount_cents: 299, currency: 'usd', first_purchase: true });
    expect(events[1]).toMatchObject({ first_purchase: false });
  });

  it('ranks: a new division once a season, however often the player crosses the line', async () => {
    const u = await newUser();
    await db.sql`INSERT INTO seasons (id, number, status, ends_at) OVERRIDING SYSTEM VALUE VALUES (9901, 9901, 'closed', now()) ON CONFLICT DO NOTHING`;
    const change = (minute: number, oldRp: number, newRp: number, over: Record<string, unknown> = {}) => db.sql`
      INSERT INTO rating_changes ${db.sql({
        source: 'room', match_id: randomUUID(), seat_user_id: u, rated_user_id: u, subject_kind: 'user', game_key: 'tenable', season_id: 9901, result: newRp > oldRp ? 'win' : 'loss',
        forfeit: false, old_mmr: oldRp, new_mmr: newRp, old_rp: oldRp, new_rp: newRp, delta_rp: newRp - oldRp, placement_game_no: null, repeat_factor: 1, opponent_kind: 'user',
        opponent_mmr: 1000, opponent_skill: null, coins: 0, formula_version: 2, event_at: plus(minute), created_at: plus(minute), ...over,
      })}`;
    await change(1, 1190, 1210);
    await change(2, 1210, 1195);
    await change(3, 1195, 1205);
    await change(4, 1205, 1215);
    await change(5, 1000, 1300, { placement_game_no: 3 });
    await runPlayerEvents(plus(7));
    expect(await eventsOf(u)).toEqual([
      { event: 'rank_promoted', game: 'tenable', division: 'Starting11', previous_division: 'Rotation' },
      { event: 'rank_demoted', game: 'tenable', division: 'Rotation', previous_division: 'Starting11' },
    ]);
  });

  it('two servers at once add nothing twice, and a stop is caught up', async () => {
    const u = await newUser();
    await finish(u, plus(1));
    await finish(u, plus(500));
    // An hour at a time.
    for (let i = 0; i < 12; i += 1) await Promise.all([runPlayerEvents(plus(600 + 2 * i)), runPlayerEvents(plus(600 + 2 * i))]);
    expect((await eventsOf(u)).filter((e) => e.event === 'game_finished')).toHaveLength(2);
  });

  it('an event written while its account was being closed is removed, however late', async () => {
    const u = await newUser({ is_deleted: true });
    await db.sql`INSERT INTO analytics.player_events (id, user_id, event, occurred_at, created_at) VALUES (${randomUUID()}, ${u}, 'game_finished', ${plus(1)}, ${plus(1)})`;
    await runPlayerEvents(plus(600));
    expect(await eventsOf(u)).toEqual([]);
  });

  it('a deleted account keeps none', async () => {
    const u = await newUser();
    await finish(u, plus(1));
    await runPlayerEvents(plus(5));
    expect(await eventsOf(u)).not.toEqual([]);
    await db.sql`UPDATE users SET is_deleted = true WHERE id = ${u}`;
    expect(await eventsOf(u)).toEqual([]);
  });
});
