import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (an isolated clone with every migration applied):
 *   ONLINE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_online
 * The ranked queue's seating, the rated outcome of a room match, its settlement, the guest claim, the table and the
 * bot reservation, on the real runtime. Invented content only; a stand-in socket server.
 */
const db = await vi.hoisted(async () => {
  process.env.SEASON3_RANKED_GAMES = 'tenable';
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.ONLINE_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

const url = process.env.ONLINE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { onlineQueueService } = await import('../../src/realtime/services/online-queue.service.js');
const { onlineQueueRepo } = await import('../../src/modules/online/online-queue.repo.js');
const { dealFor, seatTable } = await import('../../src/modules/online/online-formation.js');
const { reconcileRoomReservation } = await import('../../src/modules/online/online-bots.js');
const { onlineGame } = await import('../../src/modules/online/online.registry.js');
const { roomService } = await import('../../src/modules/room/room.service.js');
const { rankSettleService } = await import('../../src/modules/rank/rank.settle.js');
const { rankService } = await import('../../src/modules/rank/rank.service.js');
const { rankRepo } = await import('../../src/modules/rank/rank.repo.js');
const { claimGuestRankTx } = await import('../../src/modules/rank/rank.claim.js');
const { PLACEMENT_GAMES } = await import('../../src/modules/rank/rank.formula.js');
const { setRankLayerKnownForTests } = await import('../../src/modules/rank/rank.db.js');
setRankLayerKnownForTests(true);
const { GLOBAL_BOARD } = await import('../../src/modules/leaderboards/board-filter.js');

const cfg = onlineGame('tenable')!;
const bucket = { game: 'tenable', queue: 'ranked', engineVersion: cfg.engine.version, optionsKey: cfg.optionsKey };
const GAMES = ['tenable'];

/** Sockets "online" per user (the pass ends searches whose player left the screen). */
const online = new Set<string>();
const emitted: Array<{ to: string; event: string; payload: { state?: string; matchId?: string; reason?: string } }> = [];
const io = {
  in: (room: string) => ({ fetchSockets: async () => (online.has(room.replace('user:', '')) ? [{ data: { games: GAMES } }] : []) }),
  to: (room: string) => ({ emit: (event: string, payload: never) => { emitted.push({ to: room, event, payload }); }, except: () => ({ emit: (event: string, payload: never) => { emitted.push({ to: room, event, payload }); } }) }),
  except: () => io,
} as never;

// Invented clubs only: the repository is public.
const RELEASE = 'it-online-release';
const CLUBS = Array.from({ length: 40 }, (_, i) => ({ eid: `oc-${String(i).padStart(2, '0')}`, name: `${['Ma', 'Jo', 'Da', 'Al', 'Ro', 'Lu'][i % 6]}rshgate Wanderers ${String.fromCharCode(65 + (i % 26))}${i}` }));
const list = (tier: string, from: number) => ({
  id: `it-online-${tier}`, kind: 'club', release: RELEASE, matcher: 1, tier, topicKey: `it-online-topic-${tier}`,
  title: { en: tier, es: tier, ka: tier, tr: tier }, note: null, asOf: null,
  slots: CLUBS.slice(from, from + 10).map((c, i) => ({ eid: c.eid, figure: { value: 100 - i, unit: 'titles' } })),
});

describe.skipIf(!url)('ranked queue, rated outcome and settlement on real Postgres', { timeout: 20_000 }, () => {
  let seasonId = 0;

  beforeAll(async () => {
    await db.sql`DELETE FROM room_pool WHERE game = 'tenable'`;
    await db.sql`DELETE FROM tenable_entity_releases WHERE id = ${RELEASE}`;
    await db.sql`INSERT INTO tenable_entity_releases (id, fingerprint, matcher_version, counts) VALUES (${RELEASE}, 'fp-online', 1, ${db.sql.json({ club: CLUBS.length })})`;
    for (const [i, c] of CLUBS.entries()) {
      await db.sql`INSERT INTO tenable_entities (release_id, kind, eid, name, known, fame, aliases, qualifier) VALUES (${RELEASE}, 'club', ${c.eid}, ${c.name}, ${c.name}, ${90 - i}, '{}', null)`;
    }
    for (const [i, tier] of ['easy', 'medium', 'hard'].entries()) {
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('tenable', ${`it-online-${tier}`}, ${tier}, ${`fp-online-${tier}`}, ${db.sql.json(list(tier, i * 10))}, ${['club']})`;
    }
  });
  afterAll(async () => {
    await db.sql`DELETE FROM room_pool WHERE game = 'tenable'`;
    await db.sql`DELETE FROM tenable_entity_releases WHERE id = ${RELEASE}`;
    await db.sql.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`TRUNCATE rating_changes, rated_outcomes, rated_admissions, game_ratings, rank_claims, rank_gate_leaves, ranked_coin_days, game_bot_governor, seasons RESTART IDENTITY CASCADE`;
    await db.sql`TRUNCATE room_commands, room_seats, room_match_content, room_matches CASCADE`;
    await db.sql`DELETE FROM room_searches`;
    await db.sql`DELETE FROM synthetic_bot_reservations`;
    await db.sql`DELETE FROM users WHERE nickname LIKE 'oq-%' OR nickname LIKE 'Oqx %' OR nickname = 'Deleted Player'`;
    [{ id: seasonId }] = await db.sql<Array<{ id: number }>>`INSERT INTO seasons (number, status) VALUES (3, 'open') RETURNING id`;
    online.clear();
    emitted.length = 0;
  });

  const user = async (opts: { guest?: boolean } = {}) => {
    const [row] = await db.sql<Array<{ id: string }>>`INSERT INTO users (id, nickname, is_guest) VALUES (${randomUUID()}, ${`oq-${randomUUID().slice(0, 8)}`}, ${opts.guest === true}) RETURNING id`;
    online.add(row.id);
    return row.id;
  };
  const bot = async (baseSkill = 0.42) => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, is_ai, ai_kind, onboarding_complete) VALUES (${randomUUID()}, ${`Oqx ${randomUUID().replace(/[^a-f]/g, '').slice(0, 7)}`}, true, 'persistent', true) RETURNING id`;
    await db.sql`INSERT INTO synthetic_player_profiles (user_id, base_skill, personality_seed) VALUES (${row.id}, ${baseSkill}, 1)`;
    return row.id;
  };
  /** A search whose human-only window and bot wait are `botInMs` from now (negative: already over). */
  const search = async (userId: string, botInMs = 60_000, isGuest = false) => {
    const row = (await onlineQueueRepo.insert({ id: randomUUID(), userId, bucket, isGuest, locale: 'en', humanOnlyMs: 0, botJoinMs: 0, ttlMs: 180_000 }))!;
    await db.sql`UPDATE room_searches SET bot_join_at = created_at + make_interval(secs => ${Math.max(0, botInMs) / 1000}), human_only_until = created_at WHERE id = ${row.id}`;
    if (botInMs < 0) await db.sql`UPDATE room_searches SET created_at = created_at - interval '60 seconds', human_only_until = created_at - interval '50 seconds', bot_join_at = created_at - interval '1 second' WHERE id = ${row.id}`;
    return (await onlineQueueRepo.byId(row.id))!;
  };
  const row = async (id: string) => (await db.sql`SELECT status, match_id, reason, bot_join_at FROM room_searches WHERE id = ${id}`)[0] as { status: string; match_id: string | null; reason: string | null; bot_join_at: Date };
  const pass = () => onlineQueueService.formGame(io, cfg, bucket);
  const seat = async (searches: Awaited<ReturnType<typeof search>>[], withBot: boolean) => {
    const dealt = await dealFor(cfg, searches.map((s) => ({ userId: s.user_id, isGuest: s.is_guest, locale: s.locale })), 2);
    return seatTable({ cfg, bucket, searches, withBot, dealt, engineVersion: dealt.engineVersion });
  };
  /** Both seats ready, then `leaver` walks out: the table ends (Tenable ends a 1v1 when one seat is left). */
  const playToForfeit = async (matchId: string, humans: string[], leaver: string) => {
    for (const id of humans) await roomService.ready(matchId, id, 'en', GAMES);
    const [m] = await db.sql<Array<{ status: string }>>`SELECT status FROM room_matches WHERE id = ${matchId}`;
    expect(m.status).toBe('active');
    await roomService.leave(matchId, leaver);
  };

  it('two people searching are paired with each other: one match, no lobby, an admission, no bot', async () => {
    const [a, b] = [await user(), await user()];
    await bot();
    const [sa, sb] = [await search(a), await search(b)];
    await pass();
    const [ra, rb] = [await row(sa.id), await row(sb.id)];
    expect(ra.status).toBe('seated');
    expect(rb.match_id).toBe(ra.match_id);
    const [match] = await db.sql<Array<{ lobby_id: string | null; origin: string; engine_version: number }>>`SELECT lobby_id, origin, engine_version FROM room_matches WHERE id = ${ra.match_id}`;
    expect(match).toMatchObject({ lobby_id: null, origin: 'queue', engine_version: 2 });
    const admission = await rankRepo.admission(undefined, 'room', ra.match_id!);
    expect(admission?.seats.map((s) => s.kind)).toEqual(['user', 'user']);
    expect(admission?.season_id).toBe(seasonId);
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations`).toHaveLength(0);
    expect(emitted.filter((e) => e.event === 'room:search_state' && e.payload.state === 'found')).toHaveLength(2);
  });

  it('a lone search gets no bot before its bot time, and a roster bot once it has passed', async () => {
    const a = await user();
    const botId = await bot();
    const early = await search(a, 60_000);
    await pass();
    expect((await row(early.id)).status).toBe('searching');
    await db.sql`UPDATE room_searches SET created_at = created_at - interval '60 seconds', human_only_until = created_at - interval '50 seconds', bot_join_at = clock_timestamp() - interval '1 second' WHERE id = ${early.id}`;
    await pass();
    const seated = await row(early.id);
    expect(seated.status).toBe('seated');
    const seats = await db.sql<Array<{ user_id: string; ready: boolean; connected: boolean }>>`SELECT user_id, ready_at IS NOT NULL AS ready, connected FROM room_seats WHERE match_id = ${seated.match_id} ORDER BY slot`;
    expect(seats.map((s) => s.user_id)).toEqual([a, botId]);
    expect(seats[1]).toMatchObject({ ready: true, connected: true });
    // The first snapshot does not show the computer seat as ready yet (it would give it away); a little later it does.
    const first = await roomService.snapshot(seated.match_id!, a);
    expect(first?.seats.map((s) => s.ready)).toEqual([false, false]);
    // The player readies before the opponent's moment: the match does not start on its own (as it would not with a person).
    await db.sql`UPDATE room_seats SET ready_at = clock_timestamp() + interval '30 seconds' WHERE match_id = ${seated.match_id} AND user_id = ${botId}`;
    await roomService.ready(seated.match_id!, a, 'en', GAMES);
    expect((await db.sql<Array<{ status: string }>>`SELECT status FROM room_matches WHERE id = ${seated.match_id}`)[0].status).toBe('ready');
    await db.sql`UPDATE room_seats SET ready_at = clock_timestamp() - interval '1 second' WHERE match_id = ${seated.match_id} AND user_id = ${botId}`;
    expect((await roomService.snapshot(seated.match_id!, a))?.seats.map((s) => s.ready)).toEqual([true, true]);
    expect((await roomService.recheckGate(seated.match_id!))?.status).toBe('active');
    expect(JSON.stringify(first)).not.toMatch(/"is_ai"|"isBot"|botSkill/);
    const [reservation] = await db.sql<Array<{ holder: string; match_id: string; long: boolean }>>`
      SELECT holder, match_id, expires_at > clock_timestamp() + interval '3 hours' AS long FROM synthetic_bot_reservations WHERE bot_user_id = ${botId}`;
    expect(reservation.holder.startsWith('room:')).toBe(true);
    expect(reservation.match_id).toBe(seated.match_id);
    expect(reservation.long).toBe(true);
    const admission = await rankRepo.admission(undefined, 'room', seated.match_id!);
    expect(admission?.seats[1]).toMatchObject({ kind: 'bot', botModel: 'tenable-bot-v1' });
    expect(admission?.seats[1].botSkill).toBeGreaterThan(0);
    // The found event says nothing about what the opponent is.
    const found = emitted.find((e) => e.event === 'room:search_state' && e.payload.state === 'found')!;
    expect(JSON.stringify(found.payload)).not.toMatch(/bot|is_ai|skill/i);
  });

  it('a bot never takes the seat while another person is waiting in the queue', async () => {
    const [a, b] = [await user(), await user()];
    await bot();
    const [sa] = [await search(a, -1), await search(b)];
    expect(await seat([sa], true)).toEqual({ refused: 'human_waiting' });
    expect((await row(sa.id)).status).toBe('searching');
  });

  it('a cancelled search is never seated, and the same search is seated at most once by two seatings at once', async () => {
    const [a, b, c] = [await user(), await user(), await user()];
    await bot();
    const sa = await search(a, -1);
    expect(await onlineQueueRepo.cancel(a, sa.id)).toBe(1);
    expect(await seat([sa], true)).toEqual({ refused: 'search_gone', id: sa.id });

    const [sb, sc] = [await search(b), await search(c)];
    const results = await Promise.all([seat([sb, sc], false), seat([sb, sc], false)]);
    expect(results.filter((r) => 'effects' in r)).toHaveLength(1);
    expect(results.filter((r) => 'refused' in r && r.refused === 'search_gone')).toHaveLength(1);
    expect((await db.sql`SELECT 1 FROM room_matches`)).toHaveLength(1);
  });

  it('no free roster bot: the search stays open for people, waits a little longer for a bot, and ends at its time limit', async () => {
    const a = await user();
    const sa = await search(a, -1);
    expect(await seat([sa], true)).toEqual({ refused: 'no_bot' });
    await pass();
    const waiting = await row(sa.id);
    expect(waiting.status).toBe('searching');
    expect(waiting.bot_join_at.getTime()).toBeGreaterThan(Date.now() + 1_000);
    await db.sql`UPDATE room_searches SET expires_at = clock_timestamp() - interval '1 second' WHERE id = ${sa.id}`;
    await pass();
    expect(await row(sa.id)).toMatchObject({ status: 'expired', reason: 'no_opponent' });
  });

  it('a search whose player left the screen for more than the grace ends; one that is back within it stays', async () => {
    const [a, b] = [await user(), await user()];
    const [sa, sb] = [await search(a), await search(b)];
    online.delete(a);
    online.delete(b);
    await db.sql`UPDATE room_searches SET seen_at = clock_timestamp() - interval '25 seconds' WHERE id = ${sa.id}`;
    await pass();
    expect(await row(sa.id)).toMatchObject({ status: 'expired', reason: 'offline' });
    expect((await row(sb.id)).status).toBe('searching');
  });

  it('with ranked admission closed (no open season) nothing is seated and waiting searches end', async () => {
    const [a, b] = [await user(), await user()];
    const [sa, sb] = [await search(a), await search(b)];
    await db.sql`UPDATE seasons SET status = 'closed', ends_at = now()`;
    expect(await seat([sa, sb], false)).toEqual({ refused: 'closed' });
    await pass();
    expect((await row(sa.id)).status).toBe('searching'); // fresh: left to a replica that may still serve it
    await db.sql`UPDATE room_searches SET created_at = created_at - interval '100 seconds', human_only_until = human_only_until - interval '100 seconds' WHERE id = ${sa.id}`;
    await pass();
    expect(await row(sa.id)).toMatchObject({ status: 'expired', reason: 'unavailable' });
    expect(await db.sql`SELECT 1 FROM room_matches`).toHaveLength(0);
  });

  it('a person who walks out forfeits: the outcome is written with the match\'s end and settled once', async () => {
    const [a, b] = [await user(), await user()];
    const [sa, sb] = [await search(a), await search(b)];
    const seated = await seat([sa, sb], false);
    if (!('effects' in seated)) throw new Error('not seated');
    const matchId = seated.effects.matchId;
    await playToForfeit(matchId, [a, b], b);
    const outcome = await rankRepo.outcomeState('room', matchId);
    expect(outcome).toMatchObject({ settled: false, outcome: { kind: 'result', cause: 'forfeit' } });
    expect(await rankService.resultFor(a, 'room', matchId)).toMatchObject({ state: 'pending' });

    const coinsBefore = await db.sql<Array<{ id: string; coins: number }>>`SELECT id, coins FROM users WHERE id IN (${a}, ${b})`;
    expect(await rankSettleService.settle('room', matchId)).toMatchObject({ noContest: false });
    expect(await rankSettleService.settle('room', matchId)).toBeNull(); // settled: a replay does nothing
    const changes = await db.sql<Array<{ seat_user_id: string; result: string; forfeit: boolean; coins: number; placement_game_no: number; new_mmr: number }>>`
      SELECT seat_user_id, result, forfeit, coins, placement_game_no, new_mmr FROM rating_changes WHERE match_id = ${matchId}`;
    // Nobody played for it (the opponent left in the first minute): the win counts, it pays no coins.
    expect(changes.find((c) => c.seat_user_id === a)).toMatchObject({ result: 'win', forfeit: false, coins: 0, placement_game_no: 1 });
    expect(changes.find((c) => c.seat_user_id === b)).toMatchObject({ result: 'loss', forfeit: true, coins: 0 });
    const coinsAfter = await db.sql<Array<{ id: string; coins: number }>>`SELECT id, coins FROM users WHERE id IN (${a}, ${b})`;
    const gained = (id: string) => Number(coinsAfter.find((u) => u.id === id)!.coins) - Number(coinsBefore.find((u) => u.id === id)!.coins);
    expect(gained(a)).toBe(0);
    expect(gained(b)).toBe(0);
    // Placement: no Elo or tier yet, only what the match moved it by (as shown before it), and nothing about the opponent.
    const mine = await rankService.resultFor(a, 'room', matchId);
    expect(mine).toMatchObject({ state: 'settled', result: 'win', placed: false, placement: { played: 1, needed: PLACEMENT_GAMES }, coins: 0, deltaRp: expect.any(Number) });
    expect(mine.deltaRp).toBeGreaterThan(0);
    expect(mine.rp).toBeUndefined();
    expect(mine.tier).toBeUndefined();
    expect(JSON.stringify(mine)).not.toMatch(/opponent|skill|bot/i);
    expect(await rankService.resultFor(await user(), 'room', matchId)).toMatchObject({ state: 'unrated' });
  });

  it('coins: a played match pays the account that stayed, a walk-out after a real match too, the leaver never', async () => {
    const [a, b] = [await user(), await user()];
    const seated = await seat([await search(a), await search(b)], false);
    if (!('effects' in seated)) throw new Error('not seated');
    const matchId = seated.effects.matchId;
    const [before] = await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${a}`;
    for (const id of [a, b]) await roomService.ready(matchId, id, 'en', GAMES);
    // The match has been going for two minutes when b walks out.
    await db.sql`UPDATE room_matches SET started_at = clock_timestamp() - interval '2 minutes' WHERE id = ${matchId}`;
    await roomService.leave(matchId, b);
    await rankSettleService.settle('room', matchId);
    const changes = await db.sql<Array<{ seat_user_id: string; coins: number }>>`SELECT seat_user_id, coins FROM rating_changes WHERE match_id = ${matchId}`;
    // 300 for the win and 100 for the day's first ranked result.
    expect(changes.find((c) => c.seat_user_id === a)?.coins).toBe(400);
    expect(changes.find((c) => c.seat_user_id === b)?.coins).toBe(0);
    const [wallet] = await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${a}`;
    expect(Number(wallet.coins) - Number(before.coins)).toBe(400);
  });

  it('a hint left behind by a seated search does not keep the player "in a queue"', async () => {
    const a = await user();
    const sa = await search(a);
    expect(await onlineQueueRepo.isOpen(sa.id)).toBe(true);
    await onlineQueueRepo.cancel(a, sa.id);
    expect(await onlineQueueRepo.isOpen(sa.id)).toBe(false);
    // And a search nobody ended (its queue has no worker) is ended by the safety net once long overdue.
    const sb = await search(await user());
    await db.sql`UPDATE room_searches SET created_at = created_at - interval '10 minutes', human_only_until = human_only_until - interval '10 minutes', bot_join_at = bot_join_at - interval '10 minutes', expires_at = clock_timestamp() - interval '2 minutes' WHERE id = ${sb.id}`;
    expect((await onlineQueueRepo.expireOverdue()).map((e) => e.id)).toEqual([sb.id]);
  });

  it('a no-show at the ready gate is no contest: nobody\'s rank moves and both are free', async () => {
    const [a, b] = [await user(), await user()];
    const seated = await seat([await search(a), await search(b)], false);
    if (!('effects' in seated)) throw new Error('not seated');
    const matchId = seated.effects.matchId;
    await roomService.ready(matchId, a, 'en', GAMES);
    await db.sql`UPDATE room_matches SET phase_deadline_at = clock_timestamp() - interval '1 second' WHERE id = ${matchId}`;
    await roomService.expire(matchId, null);
    expect(await rankRepo.outcomeState('room', matchId)).toMatchObject({ outcome: { kind: 'no_contest', cause: 'no_show' } });
    expect(await rankSettleService.settle('room', matchId)).toMatchObject({ noContest: true });
    expect(await db.sql`SELECT 1 FROM rating_changes`).toHaveLength(0);
    expect(await rankService.resultFor(a, 'room', matchId)).toMatchObject({ state: 'no_contest', cause: 'no_show' });
    expect(await roomService.liveMatchFor(a)).toBeNull();
  });

  it('against a roster bot: the bot counts fully, its booking ends with the table, and the sweeper never frees it mid-match', async () => {
    const a = await user();
    const botId = await bot(0.42);
    const seated = await seat([await search(a, -1)], true);
    if (!('effects' in seated)) throw new Error('not seated');
    const matchId = seated.effects.matchId;
    const [reservation] = await db.sql<Array<{ bot_user_id: string; match_id: string; fence: number }>>`SELECT bot_user_id, match_id, fence FROM synthetic_bot_reservations WHERE bot_user_id = ${botId}`;
    expect(await reconcileRoomReservation(reservation)).toBe('extended');
    // The opponent's ready moment has come.
    await db.sql`UPDATE room_seats SET ready_at = clock_timestamp() - interval '1 second' WHERE match_id = ${matchId} AND user_id = ${botId}`;
    await roomService.ready(matchId, a, 'en', GAMES);
    const [m] = await db.sql<Array<{ status: string; state: { bots: { isBot: boolean[]; skill: Array<number | null> } } }>>`SELECT status, state FROM room_matches WHERE id = ${matchId}`;
    expect(m.status).toBe('active');
    expect(m.state.bots.isBot).toEqual([false, true]);
    expect(m.state.bots.skill[1]).toBeGreaterThan(0);
    await roomService.leave(matchId, a);
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations WHERE bot_user_id = ${botId}`).toHaveLength(0);
    await rankSettleService.settle('room', matchId);
    const changes = await db.sql<Array<{ seat_user_id: string; subject_kind: string; result: string; opponent_kind: string; coins: number }>>`SELECT seat_user_id, subject_kind, result, opponent_kind, coins FROM rating_changes WHERE match_id = ${matchId}`;
    expect(changes.find((c) => c.seat_user_id === botId)).toMatchObject({ subject_kind: 'bot', result: 'win', coins: 0 });
    expect(changes.find((c) => c.seat_user_id === a)).toMatchObject({ subject_kind: 'user', result: 'loss', opponent_kind: 'bot', coins: 0 });
    // The bot is free for the next table, and (someone new first) not offered to the same person among their last opponents.
    const fresh = await bot(0.42);
    const again = await seat([await search(a, -1)], true);
    expect(again).toMatchObject({ botUserId: fresh });
    const other = await user();
    expect(await seat([await search(other, -1)], true)).toMatchObject({ botUserId: botId });
  });

  it('a guest plays for a provisional rank; signing up moves the whole record to the account, once, and a late result follows it', async () => {
    const [guest, member] = [await user({ guest: true }), await user()];
    const first = await seat([await search(guest, 60_000, true), await search(member)], false);
    if (!('effects' in first)) throw new Error('not seated');
    await playToForfeit(first.effects.matchId, [guest, member], member);
    await rankSettleService.settle('room', first.effects.matchId);
    const [g] = await db.sql<Array<{ subject_kind: string; placement_played: number; wins: number }>>`SELECT subject_kind, placement_played, wins FROM game_ratings WHERE subject_id = ${guest}`;
    expect(g).toMatchObject({ subject_kind: 'guest', placement_played: 1, wins: 1 });
    expect(await rankService.resultFor(guest, 'room', first.effects.matchId)).toMatchObject({ state: 'settled', provisional: true, coins: 0 });

    // A second match ends before the sign-up, and is settled after it.
    const late = await seat([await search(guest, 60_000, true), await search(member)], false);
    if (!('effects' in late)) throw new Error('not seated');
    await playToForfeit(late.effects.matchId, [guest, member], member);
    const account = await user();
    expect(await db.sql.begin((tx) => claimGuestRankTx(tx as never, guest, account, 'signup'))).toBe(true);
    expect(await db.sql.begin((tx) => claimGuestRankTx(tx as never, guest, account, 'signup'))).toBe(false);
    expect(await db.sql`SELECT 1 FROM game_ratings WHERE subject_id = ${guest}`).toHaveLength(0);
    await rankSettleService.settle('room', late.effects.matchId);
    const [moved] = await db.sql<Array<{ subject_kind: string; placement_played: number; wins: number }>>`SELECT subject_kind, placement_played, wins FROM game_ratings WHERE subject_id = ${account}`;
    expect(moved).toMatchObject({ subject_kind: 'user', placement_played: 2, wins: 2 });
    expect(await db.sql`SELECT 1 FROM game_ratings WHERE subject_id = ${guest}`).toHaveLength(0);
    // Admitted as a guest: no coins for that match even though an account owns the rank now.
    const [receipt] = await db.sql<Array<{ rated_user_id: string; coins: number }>>`SELECT rated_user_id, coins FROM rating_changes WHERE match_id = ${late.effects.matchId} AND seat_user_id = ${guest}`;
    expect(receipt).toMatchObject({ rated_user_id: account, coins: 0 });
    expect(await rankService.resultFor(account, 'room', late.effects.matchId)).toMatchObject({ state: 'settled', result: 'win', provisional: false });
    // The guest's first receipt, read by the account: the account's progress (two of three), the rank still hidden.
    const firstNow = await rankService.resultFor(account, 'room', first.effects.matchId);
    expect(firstNow).toMatchObject({ state: 'settled', result: 'win', placed: false, placement: { played: 2, needed: 3 } });
    expect(firstNow).not.toHaveProperty('rp');
    // The guest's old session still sees the result only, never the account's rank.
    expect(await rankService.resultFor(guest, 'room', first.effects.matchId)).not.toHaveProperty('placement');
    // The third placement game as the account: that first receipt now says placed, with the account's rank.
    const third = await seat([await search(account), await search(member)], false);
    if (!('effects' in third)) throw new Error('not seated');
    await playToForfeit(third.effects.matchId, [account, member], member);
    await rankSettleService.settle('room', third.effects.matchId);
    const [placedRating] = await db.sql<Array<{ rp: number }>>`SELECT rp FROM game_ratings WHERE subject_id = ${account}`;
    expect(await rankService.resultFor(account, 'room', first.effects.matchId)).toMatchObject({ placed: true, rp: placedRating.rp, placement: { played: 3, needed: 3 } });
    // The claimed guest is not seated again.
    const stale = await search(guest, -1, true);
    await bot();
    expect(await seat([stale], true)).toEqual({ refused: 'search_gone', id: stale.id });
  });

  it('a guest\'s coins are held and paid once at sign-up, up to the cap; a late result is paid inside the same cap', async () => {
    const [guest, member] = [await user({ guest: true }), await user()];
    const play = async () => {
      const seated = await seat([await search(guest, 60_000, true), await search(member)], false);
      if (!('effects' in seated)) throw new Error('not seated');
      for (const id of [guest, member]) await roomService.ready(seated.effects.matchId, id, 'en', GAMES);
      await db.sql`UPDATE room_matches SET started_at = clock_timestamp() - interval '2 minutes' WHERE id = ${seated.effects.matchId}`;
      await roomService.leave(seated.effects.matchId, member);
      return seated.effects.matchId;
    };
    const first = await play();
    await rankSettleService.settle('room', first);
    // The same pair again: the third meeting on is worth half, so the amounts differ; what matters is held vs paid.
    const [held] = await db.sql<Array<{ coins: number; held_coins: number }>>`SELECT coins, held_coins FROM rating_changes WHERE match_id = ${first} AND seat_user_id = ${guest}`;
    expect(held).toMatchObject({ coins: 0, held_coins: 400 });
    expect(await rankService.resultFor(guest, 'room', first)).toMatchObject({ provisional: true, guestCoins: 400 });
    // What the sign-up screen shows for this guest session: its rank so far and the coins held.
    const session = randomUUID();
    await db.sql`INSERT INTO user_identities (id, user_id, provider, subject) VALUES (gen_random_uuid(), ${guest}, 'guest', ${session})`;
    expect(await rankService.guestProgress(session)).toEqual({ games: [{ game: 'tenable', placed: false, placement: { played: 1, needed: 3 } }], coins: 400 });
    expect(await rankService.guestProgress(randomUUID())).toBeNull();
    // "Not mine — skip" on another guest record closes it for good: nothing to add, and no account can ever claim it.
    const stranger = await user({ guest: true });
    const strangerSession = randomUUID();
    await db.sql`INSERT INTO user_identities (id, user_id, provider, subject) VALUES (gen_random_uuid(), ${stranger}, 'guest', ${strangerSession})`;
    await db.sql`INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, placement_played, games) VALUES ('guest', ${stranger}, 'tenable', ${seasonId}, 2, 2)`;
    expect(await rankService.guestProgress(strangerSession)).toMatchObject({ games: [{ game: 'tenable', placed: false }] });
    await rankService.declineGuestProgress(strangerSession);
    expect(await rankService.guestProgress(strangerSession)).toBeNull();
    const someone = await user();
    expect(await db.sql.begin((tx) => claimGuestRankTx(tx as never, stranger, someone, 'signup'))).toBe(false);
    expect(await rankRepo.claimedBy(undefined, stranger)).toBeNull();
    expect(await rankRepo.claimState(undefined, stranger)).toBe('declined');
    // A record worth more than the cap.
    await db.sql`UPDATE rating_changes SET held_coins = 2900 WHERE match_id = ${first} AND seat_user_id = ${guest}`;
    const late = await play();
    const account = await user();
    const [before] = await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${account}`;
    await db.sql.begin((tx) => claimGuestRankTx(tx as never, guest, account, 'signup'));
    await db.sql.begin((tx) => claimGuestRankTx(tx as never, guest, account, 'signup'));
    const paidAtSignup = Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${account}`)[0].coins) - Number(before.coins);
    expect(paidAtSignup).toBe(2900);
    await rankSettleService.settle('room', late);
    const total = Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${account}`)[0].coins) - Number(before.coins);
    expect(total).toBe(3000); // the late win's 300 fits only as far as the cap allows
    const [claim] = await db.sql<Array<{ coins_paid: number }>>`SELECT coins_paid FROM rank_claims WHERE guest_user_id = ${guest}`;
    expect(claim.coins_paid).toBe(3000);
    expect(await db.sql`SELECT 1 FROM rating_changes WHERE held_coins > 0`).toHaveLength(0);
    expect(await rankService.guestProgress(session)).toBeNull(); // claimed: nothing left to add
    // Each receipt shows what it paid, and the guest's day counts are the account's now.
    expect((await db.sql<Array<{ coins: number }>>`SELECT coins FROM rating_changes WHERE seat_user_id = ${guest} ORDER BY event_at`).map((r) => r.coins)).toEqual([2900, 100]);
    expect(await db.sql`SELECT 1 FROM ranked_coin_days WHERE user_id = ${guest}`).toHaveLength(0);
    expect((await db.sql<Array<{ matches: number }>>`SELECT sum(matches)::int AS matches FROM ranked_coin_days WHERE user_id = ${account}`)[0].matches).toBe(2);
  });

  it('one guest record per account, ever: a second guest brings neither its rank nor its coins', async () => {
    const [g1, g2, account] = [await user({ guest: true }), await user({ guest: true }), await user()];
    const rate = (id: string, rp: number) => db.sql`
      INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played, games) VALUES ('guest', ${id}, 'tenable', ${seasonId}, 1000, ${rp}, 3, 3)`;
    await rate(g1, 620);
    await rate(g2, 900);
    const receipt = (guest: string) => db.sql`
      INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids) VALUES ('room', gen_random_uuid(), 'tenable', ${seasonId}, 'r', 1, '[]', ${[guest]}::uuid[])
      RETURNING match_id`.then(([row]) => db.sql`
      INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, old_mmr, new_mmr, old_rp, new_rp, delta_rp, opponent_kind, opponent_mmr, coins, held_coins, formula_version, event_at)
      VALUES ('room', ${row.match_id}, ${guest}, ${guest}, 'guest', 'tenable', ${seasonId}, 'win', 1000, 1010, 600, 620, 20, 'bot', 1000, 0, 3000, 1, now())`);
    await receipt(g1);
    await receipt(g2);
    const [before] = await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${account}`;
    expect(await db.sql.begin((tx) => claimGuestRankTx(tx as never, g1, account, 'signup'))).toBe(true);
    expect(await db.sql.begin((tx) => claimGuestRankTx(tx as never, g2, account, 'signup'))).toBe(false);
    const [after] = await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${account}`;
    expect(Number(after.coins) - Number(before.coins)).toBe(3000);
    expect((await db.sql<Array<{ rp: number }>>`SELECT rp FROM game_ratings WHERE subject_id = ${account}`)[0].rp).toBe(620);
    // An empty guest record never uses up an account's one claim.
    const [empty, later] = [await user({ guest: true }), await user()];
    expect(await db.sql.begin((tx) => claimGuestRankTx(tx as never, empty, later, 'signup'))).toBe(false);
    expect(await db.sql`SELECT 1 FROM rank_claims WHERE member_user_id = ${later}`).toHaveLength(0);
    // The second guest keeps its own provisional record; it is simply not this account's.
    expect(await db.sql`SELECT 1 FROM game_ratings WHERE subject_id = ${g2}`).toHaveLength(1);
    expect(await db.sql`SELECT guest_user_id FROM rank_claims`).toEqual([{ guest_user_id: g1 }]);
  });

  it('one payout per finish: retries, a late settlement across midnight and a guest conversion leave the same balances', async () => {
    const [a, b] = [await user(), await user()];
    const balance = async (id: string) => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0].coins);
    const start = { a: await balance(a), b: await balance(b) };
    const seated = await seat([await search(a), await search(b)], false);
    if (!('effects' in seated)) throw new Error('not seated');
    const matchId = seated.effects.matchId;
    for (const id of [a, b]) await roomService.ready(matchId, id, 'en', GAMES);
    await db.sql`UPDATE room_matches SET started_at = clock_timestamp() - interval '5 minutes' WHERE id = ${matchId}`;
    await roomService.leave(matchId, b);
    // The match ended yesterday, a minute before midnight UTC; it is settled today (a retry after an outage).
    await db.sql`UPDATE rated_outcomes SET finished_at = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 minute' WHERE match_id = ${matchId}`;
    // Settled from two places at once (a second tab's finish, the reconciler), then again and again.
    await Promise.all([rankSettleService.settle('room', matchId), rankSettleService.settle('room', matchId), rankSettleService.reconcile()]);
    await rankSettleService.settle('room', matchId);
    await rankSettleService.reconcile();
    expect(await balance(a) - start.a).toBe(400);
    expect(await balance(b) - start.b).toBe(0);
    expect(await db.sql`SELECT seat_user_id FROM rating_changes WHERE match_id = ${matchId}`).toHaveLength(2);
    // Counted on the day the match ended, whenever it was settled.
    const days = await db.sql<Array<{ matches: number; coins: number; yesterday: boolean }>>`
      SELECT matches, coins, utc_day = ((now() AT TIME ZONE 'UTC')::date - 1) AS yesterday FROM ranked_coin_days WHERE user_id = ${a}`;
    expect(days).toEqual([{ matches: 1, coins: 400, yesterday: true }]);
  });

  it('two people seated from the same address are noted for review, and nothing else changes', async () => {
    const [a, b, c, d] = [await user(), await user(), await user(), await user()];
    const [sa, sb] = [await search(a), await search(b)];
    await db.sql`UPDATE room_searches SET ip_hash = 'same-bucket' WHERE id IN (${sa.id}, ${sb.id})`;
    const together = await seat([(await onlineQueueRepo.byId(sa.id))!, (await onlineQueueRepo.byId(sb.id))!], false);
    if (!('effects' in together)) throw new Error('not seated');
    expect((await db.sql<Array<{ signals: unknown }>>`SELECT signals FROM rated_admissions WHERE match_id = ${together.effects.matchId}`)[0].signals).toEqual({ sameAddress: true });
    const apart = await seat([await search(c), await search(d)], false);
    if (!('effects' in apart)) throw new Error('not seated');
    expect((await db.sql<Array<{ signals: unknown }>>`SELECT signals FROM rated_admissions WHERE match_id = ${apart.effects.matchId}`)[0].signals).toBeNull();
  });

  it('Quiz Match adapter: its queue match is admitted with the match, settled through the same path, pays 300/100, and its per-match bot gets no rank', { timeout: 30_000 }, async () => {
    process.env.SEASON3_RANKED_GAMES = 'tenable,zone_match';
    const { config } = await import('../../src/core/config.js');
    (config as { SEASON3_RANKED_GAMES: string[] }).SEASON3_RANKED_GAMES = ['tenable', 'zone_match'];
    const { admitZoneMatchTx } = await import('../../src/modules/room/games/zone-match/zone-match.rank.js');
    const { recordRoomOutcomeTx } = await import('../../src/modules/rank/rank.outcome.js');
    const human = await user();
    const [botUser] = await db.sql<Array<{ id: string }>>`INSERT INTO users (id, nickname, is_ai, ai_kind, onboarding_complete) VALUES (${randomUUID()}, ${`oq-${randomUUID().slice(0, 8)}`}, true, 'ephemeral', true) RETURNING id`;
    const players = [{ userId: human, isGuest: false }, { userId: botUser.id, isGuest: false, isBot: true }];
    const balance = async () => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${human}`)[0].coins);
    const before = await balance();
    /** A stored Quiz Match as its runtime leaves it: seats, then the end the engine reached. */
    const play = async (end: { reason: string; loser: number | null }, score: { player: number; opponent: number }, status: string[], extra: Record<string, unknown> = {}) => {
      const matchId = randomUUID();
      await db.sql.begin(async (tx) => {
        await tx`INSERT INTO room_matches (id, game, engine_version, status, phase_token, phase_deadline_at, origin, started_at) VALUES (${matchId}, 'zone_match', 5, 'ready', 1, now() + interval '1 minute', 'queue', now() - interval '6 minutes')`;
        await tx`INSERT INTO room_seats (match_id, user_id, slot, seat, admitted, is_guest) VALUES (${matchId}, ${human}, 0, 0, true, false), (${matchId}, ${botUser.id}, 1, 1, true, false)`;
        expect(await admitZoneMatchTx(tx as never, matchId, players)).toBe(true);
      });
      const state = { phase: 'over', status, deadline: 0, end, match: { score, shootout: null }, ...extra };
      const { zoneMatchItemsEngine } = await import('../../src/modules/room/games/zone-match/zone-match.room.js');
      const standings = zoneMatchItemsEngine.standings(state as never).map((r) => ({ ...r, userId: r.seat === 0 ? human : botUser.id, withdrawn: status[r.seat] === 'withdrawn' }));
      await db.sql.begin(async (tx) => {
        await tx`UPDATE room_matches SET status = 'completed', state = ${db.sql.json(state as never)}, result = ${db.sql.json({ reason: 'score', standings } as never)}, phase_deadline_at = NULL, ended_at = now() WHERE id = ${matchId}`;
        await tx`UPDATE room_seats SET active = false WHERE match_id = ${matchId}`;
        expect(await recordRoomOutcomeTx(tx as never, matchId, { status: 'completed', state, result: { reason: 'score', standings } })).toBe(true);
      });
      await rankSettleService.settle('room', matchId);
      return matchId;
    };
    const won = await play({ reason: 'score', loser: null }, { player: 3, opponent: 1 }, ['in', 'in']);
    expect(await db.sql`SELECT seat_user_id, result, forfeit, coins, opponent_kind FROM rating_changes WHERE match_id = ${won}`).toEqual([
      { seat_user_id: human, result: 'win', forfeit: false, coins: 400, opponent_kind: 'bot' },
    ]);
    // Going silent: the engine names the loser; it is a forfeit and pays nothing.
    const idled = await play({ reason: 'idle', loser: 0 }, { player: 1, opponent: 0 }, ['in', 'in']);
    expect(await db.sql`SELECT result, forfeit, coins FROM rating_changes WHERE match_id = ${idled}`).toEqual([{ result: 'loss', forfeit: true, coins: 0 }]);
    const lost = await play({ reason: 'score', loser: null }, { player: 1, opponent: 2 }, ['in', 'in']);
    // A loss without a single goal or right answer pays nothing (the participation rule).
    const blank = await play({ reason: 'score', loser: null }, { player: 0, opponent: 2 }, ['in', 'in']);
    expect(await db.sql`SELECT coins, coin_rule FROM rating_changes WHERE match_id = ${blank}`).toEqual([{ coins: 0, coin_rule: 'participation' }]);
    expect(await db.sql`SELECT result, forfeit, coins FROM rating_changes WHERE match_id = ${lost}`).toEqual([{ result: 'loss', forfeit: false, coins: 100 }]);
    // ...unless every question put to the player was answered (five faced, five answered, none right).
    const tried = await play({ reason: 'score', loser: null }, { player: 0, opponent: 2 }, ['in', 'in'], { faced: 5, tally: { c1: [5, 0, 5, 3] } });
    expect(await db.sql`SELECT coins, coin_rule FROM rating_changes WHERE match_id = ${tried}`).toEqual([{ coins: 100, coin_rule: 'paid' }]);
    // Fewer than half answered: nothing, win or not.
    const absent = await play({ reason: 'score', loser: null }, { player: 2, opponent: 1 }, ['in', 'in'], { faced: 10, tally: { c1: [3, 3, 10, 1] } });
    expect(await db.sql`SELECT coins, coin_rule FROM rating_changes WHERE match_id = ${absent}`).toEqual([{ coins: 0, coin_rule: 'participation' }]);
    expect(await balance() - before).toBe(600);
    expect(await db.sql`SELECT 1 FROM game_ratings WHERE subject_id = ${botUser.id}`).toHaveLength(0);
    expect((await db.sql<Array<{ game_key: string; games: number }>>`SELECT game_key, games FROM game_ratings WHERE subject_id = ${human}`)).toEqual([{ game_key: 'zone_match', games: 6 }]);
    expect(await rankService.resultFor(human, 'room', lost)).toMatchObject({ state: 'settled', game: 'zone_match', placed: true, coins: 100 });
    // Switched off: the same seating writes no admission (today's unrated queue match).
    (config as { SEASON3_RANKED_GAMES: string[] }).SEASON3_RANKED_GAMES = ['tenable'];
    expect(await db.sql.begin((tx) => admitZoneMatchTx(tx as never, randomUUID(), players))).toBe(false);
  });

  it('Tic Tac Toe adapter: a queue series is one rated contest, paid once through the ranked path; a side Grid\'s own check held is rated and paid nothing', { timeout: 30_000 }, async () => {
    const { config } = await import('../../src/core/config.js');
    const games = config.SEASON3_RANKED_GAMES;
    const { gridRatedSeason, recordGridContestTx, GRID_RANK_KEY } = await import('../../src/modules/football-grid/football-grid.rank.js');
    const [a, b, g] = [await user(), await user(), await user({ guest: true })];
    const balance = async (id: string) => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0].coins);
    const before = [await balance(a), await balance(b)];
    const facts = (id: string, claims: number, guest = false) => ({ user_id: id, is_bot: false, is_guest: guest, claim_count: claims, answer_turn_count: claims + 1 });
    const contest = async (ps: ReturnType<typeof facts>[], winner: string | null, withheld: string[] = [], forfeit = false, held: string[] = []) => {
      const matchId = randomUUID();
      const write = () => db.sql.begin(async (tx) => {
        const season = await gridRatedSeason(tx as never, 'random', matchId);
        return season === null ? null : recordGridContestTx(tx as never, { seasonId: season, matchId, participants: ps, winnerUserId: winner, forfeit, durationMs: 120_000, endedAt: new Date().toISOString(), withheld: new Set(withheld), held: new Set(held) });
      });
      const id = await write();
      // A replayed settlement writes nothing new.
      if (id) expect(await write()).toBeNull();
      if (id) { await rankSettleService.settle('grid', id); await rankSettleService.settle('grid', id); }
      return id;
    };
    try {
      // The switch is per game: off, Grid settles exactly as today.
      (config as { SEASON3_RANKED_GAMES: string[] }).SEASON3_RANKED_GAMES = ['tenable'];
      expect(await contest([facts(a, 3), facts(b, 1)], a)).toBeNull();
      expect(await db.sql`SELECT 1 FROM rated_admissions WHERE source = 'grid'`).toHaveLength(0);
      (config as { SEASON3_RANKED_GAMES: string[] }).SEASON3_RANKED_GAMES = ['tenable', GRID_RANK_KEY];
      // A friend match is never rated.
      expect(await db.sql.begin(async (tx) => gridRatedSeason(tx as never, 'friend', randomUUID()))).toBeNull();

      const first = await contest([facts(a, 3), facts(b, 1)], a);
      expect(await db.sql`SELECT seat_user_id, result, coins, coin_rule FROM rating_changes WHERE match_id = ${first!} ORDER BY result DESC`).toEqual([
        { seat_user_id: a, result: 'win', coins: 400, coin_rule: 'paid' },
        { seat_user_id: b, result: 'loss', coins: 200, coin_rule: 'paid' },
      ]);
      // Refused by Grid's own risk check: the rank moves, no coins.
      // (A fresh opponent each time: the third meeting of a pair in a day would halve the coins.)
      const refused = await contest([facts(a, 3), facts(await user(), 2)], a, [a]);
      expect(await db.sql`SELECT coins, coin_rule, pending_coins FROM rating_changes WHERE match_id = ${refused!} AND seat_user_id = ${a}`).toEqual([{ coins: 0, coin_rule: 'refused', pending_coins: 0 }]);
      // Held by that check: the amount and its place in the day are decided now, the wallet waits.
      const { releaseHeldRankedCoins, voidHeldRankedCoins } = await import('../../src/modules/rank/rank.payout.js');
      const day = async () => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM ranked_coin_days WHERE user_id = ${a}`)[0].coins);
      const h1 = await contest([facts(a, 3), facts(await user(), 2)], a, [], false, [a]);
      expect(await db.sql`SELECT coins, coin_rule, pending_coins FROM rating_changes WHERE match_id = ${h1!} AND seat_user_id = ${a}`).toEqual([{ coins: 0, coin_rule: 'held', pending_coins: 300 }]);
      expect(await rankService.resultFor(a, 'grid', h1!)).toMatchObject({ coins: 0, coinsNote: 'held', pendingCoins: 300 });
      expect([await balance(a) - before[0], await day()]).toEqual([400, 700]);
      // Released once, however often it is asked.
      expect(await db.sql.begin(async (tx) => releaseHeldRankedCoins(tx as never, 'grid', h1!, a))).toBe(300);
      expect(await db.sql.begin(async (tx) => releaseHeldRankedCoins(tx as never, 'grid', h1!, a))).toBe(0);
      expect(await db.sql`SELECT coins, coin_rule, pending_coins FROM rating_changes WHERE match_id = ${h1!} AND seat_user_id = ${a}`).toEqual([{ coins: 300, coin_rule: 'paid', pending_coins: 0 }]);
      expect([await balance(a) - before[0], await day()]).toEqual([700, 700]);
      // Refused after a hold: nothing paid, and the day gets its room back (once).
      const h2 = await contest([facts(a, 3), facts(await user(), 2)], a, [], false, [a]);
      expect(await day()).toBe(1_000);
      expect(await db.sql.begin(async (tx) => voidHeldRankedCoins(tx as never, 'grid', h2!, a))).toBe(300);
      expect(await db.sql.begin(async (tx) => voidHeldRankedCoins(tx as never, 'grid', h2!, a))).toBe(0);
      expect(await db.sql.begin(async (tx) => releaseHeldRankedCoins(tx as never, 'grid', h2!, a))).toBe(0);
      expect(await db.sql`SELECT coins, coin_rule, pending_coins FROM rating_changes WHERE match_id = ${h2!} AND seat_user_id = ${a}`).toEqual([{ coins: 0, coin_rule: 'voided', pending_coins: 0 }]);
      expect([await balance(a) - before[0], await day()]).toEqual([700, 700]);
      // A walk-out earns nothing; a guest is played against but keeps no record (nothing to claim at sign-up).
      const left = await contest([facts(b, 0), facts(g, 2, true)], g, [], true);
      expect(await db.sql`SELECT coins, coin_rule FROM rating_changes WHERE match_id = ${left!} AND seat_user_id = ${b}`).toEqual([{ coins: 0, coin_rule: 'forfeit' }]);
      expect(await db.sql`SELECT 1 FROM game_ratings WHERE subject_id = ${g}`).toHaveLength(0);
      expect(await db.sql`SELECT 1 FROM rating_changes WHERE match_id = ${left!} AND seat_user_id = ${g}`).toHaveLength(0);
      expect(await db.sql.begin(async (tx) => rankRepo.hasGuestRecord(tx as never, g))).toBe(false);
      expect([await balance(a) - before[0], await balance(b) - before[1]]).toEqual([700, 200]);
      // A verdict that arrives before the settlement is kept on the stored outcome: released pays at settlement,
      // refused pays nothing; neither leaves anything held.
      const { resolveRankedHold } = await import('../../src/modules/rank/rank.payout.js');
      const early = async (verdict: 'released' | 'refused') => {
        const matchId = randomUUID();
        const [x, y] = [await user(), await user()];
        const xBefore = await balance(x);
        await db.sql.begin(async (tx) => recordGridContestTx(tx as never, { seasonId, matchId, participants: [facts(x, 3), facts(y, 1)], winnerUserId: x, forfeit: false, durationMs: 120_000, endedAt: new Date().toISOString(), withheld: new Set(), held: new Set([x]) }));
        expect(await db.sql.begin(async (tx) => resolveRankedHold(tx as never, 'grid', matchId, x, verdict))).toBe(0);
        await rankSettleService.settle('grid', matchId);
        const [row] = await db.sql<Array<{ coins: number; coin_rule: string; pending_coins: number }>>`SELECT coins, coin_rule, pending_coins FROM rating_changes WHERE match_id = ${matchId} AND seat_user_id = ${x}`;
        return { ...row, paid: await balance(x) - xBefore };
      };
      expect(await early('released')).toEqual({ coins: 400, coin_rule: 'paid', pending_coins: 0, paid: 400 });
      expect(await early('refused')).toEqual({ coins: 0, coin_rule: 'refused', pending_coins: 0, paid: 0 });
      // Against Grid's bot: a series from before its seats were pinned: rated against at the start, the bot keeps no rank.
      const c = await user();
      const gridBot = await bot();
      const vsBot = await contest([facts(c, 3), { ...facts(gridBot, 1), is_bot: true }], c);
      expect((await db.sql<Array<{ seats: Array<{ kind: string; mmr: number; ephemeral?: boolean }> }>>`SELECT seats FROM rated_admissions WHERE match_id = ${vsBot!}`)[0].seats[1]).toMatchObject({ kind: 'bot', mmr: 1000, ephemeral: true });
      expect(await db.sql`SELECT 1 FROM game_ratings WHERE subject_id = ${gridBot}`).toHaveLength(0);
      expect(await db.sql`SELECT result, coins FROM rating_changes WHERE match_id = ${vsBot!}`).toEqual([{ result: 'win', coins: 400 }]);
      expect(await db.sql`SELECT games FROM game_ratings WHERE subject_id = ${a} AND game_key = ${GRID_RANK_KEY}`).toEqual([{ games: 4 }]);
    } finally {
      (config as { SEASON3_RANKED_GAMES: string[] }).SEASON3_RANKED_GAMES = games;
    }
  });

  it('the daily allowance: results pay in full while the day\'s ranked coins are under 1,500 (the crossing one too), then nothing, and the rank still moves', async () => {
    const a = await user();
    const rivals: string[] = [];
    const balance = async () => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${a}`)[0].coins);
    const start = await balance();
    const win = async () => {
      // A new rival each time: the third meeting with the same one would count half.
      const b = await user();
      rivals.push(b);
      const seated = await seat([await search(a), await search(b)], false);
      if (!('effects' in seated)) throw new Error('not seated');
      for (const id of [a, b]) await roomService.ready(seated.effects.matchId, id, 'en', GAMES);
      await db.sql`UPDATE room_matches SET started_at = clock_timestamp() - interval '3 minutes' WHERE id = ${seated.effects.matchId}`;
      await roomService.leave(seated.effects.matchId, b);
      await rankSettleService.settle('room', seated.effects.matchId);
      return seated.effects.matchId;
    };
    const paid: number[] = [];
    let last = '';
    for (let i = 0; i < 6; i += 1) { const before = await balance(); last = await win(); paid.push(await balance() - before); }
    // 400 (with the day's first-result bonus), then 300s; the fifth starts under 1,500 (1,300) and pays in full; the sixth pays nothing.
    expect(paid).toEqual([400, 300, 300, 300, 300, 0]);
    expect(await balance() - start).toBe(1_600);
    expect(await rankService.resultFor(a, 'room', last)).toMatchObject({ state: 'settled', result: 'win', coins: 0, coinsNote: 'daily_limit' });
    const [rating] = await db.sql<Array<{ wins: number; games: number }>>`SELECT wins, games FROM game_ratings WHERE subject_id = ${a}`;
    expect(rating).toMatchObject({ wins: 6, games: 6 });
    // The side that walked out earned nothing, every time.
    expect((await db.sql<Array<{ rule: string }>>`SELECT DISTINCT coin_rule AS rule FROM rating_changes WHERE seat_user_id = ANY(${rivals}::uuid[])`).map((r) => r.rule)).toEqual(['forfeit']);
  });

  it('a walk-out at the ready gate is no contest and is counted for that player', async () => {
    const [a, b] = [await user(), await user()];
    const seated = await seat([await search(a), await search(b)], false);
    if (!('effects' in seated)) throw new Error('not seated');
    await roomService.ready(seated.effects.matchId, a, 'en', GAMES);
    await roomService.leave(seated.effects.matchId, b);
    expect(await rankRepo.outcomeState('room', seated.effects.matchId)).toMatchObject({ outcome: { kind: 'no_contest', cause: 'left_before_start' } });
    expect(await db.sql`SELECT user_id, leaves FROM rank_gate_leaves`).toEqual([{ user_id: b, leaves: 1 }]);
  });

  it('a result settled after the account was deleted gives the deleted player nothing back; the opponent is still rated', async () => {
    const [a, b] = [await user(), await user()];
    const seated = await seat([await search(a), await search(b)], false);
    if (!('effects' in seated)) throw new Error('not seated');
    await playToForfeit(seated.effects.matchId, [a, b], b);
    const [before] = await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${b}`;
    await db.sql`UPDATE users SET is_deleted = true, deleted_at = now(), nickname = 'Deleted Player' WHERE id = ${b}`;
    expect(await rankSettleService.settle('room', seated.effects.matchId)).toMatchObject({ noContest: false });
    expect(await db.sql`SELECT 1 FROM game_ratings WHERE subject_id = ${b}`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM rating_changes WHERE seat_user_id = ${b}`).toHaveLength(0);
    expect(Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${b}`)[0].coins)).toBe(Number(before.coins));
    expect(await db.sql`SELECT result FROM rating_changes WHERE seat_user_id = ${a}`).toEqual([{ result: 'win' }]);
  });

  it('a guest session cannot read the receipts of the account that claimed it', async () => {
    const [guest, account, other] = [await user({ guest: true }), await user(), await user()];
    await db.sql`INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, placement_played, games) VALUES ('guest', ${guest}, 'tenable', ${seasonId}, 1, 1)`;
    expect(await db.sql.begin((tx) => claimGuestRankTx(tx as never, guest, account, 'signup'))).toBe(true);
    const seated = await seat([await search(account), await search(other)], false);
    if (!('effects' in seated)) throw new Error('not seated');
    await playToForfeit(seated.effects.matchId, [account, other], other);
    await rankSettleService.settle('room', seated.effects.matchId);
    expect(await rankService.resultFor(account, 'room', seated.effects.matchId)).toMatchObject({ state: 'settled' });
    expect(await rankService.resultFor(guest, 'room', seated.effects.matchId)).toMatchObject({ state: 'unrated' });
  });

  it('a finalized account deletion takes the ranks with it; receipts stay', async () => {
    const [a, b] = [await user(), await user()];
    const seated = await seat([await search(a), await search(b)], false);
    if (!('effects' in seated)) throw new Error('not seated');
    await playToForfeit(seated.effects.matchId, [a, b], b);
    await rankSettleService.settle('room', seated.effects.matchId);
    await search(a);
    await db.sql`UPDATE users SET is_deleted = true, deleted_at = now(), nickname = 'Deleted Player' WHERE id = ${a}`;
    expect(await db.sql`SELECT 1 FROM game_ratings WHERE subject_id = ${a}`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM game_ratings WHERE subject_id = ${b}`).toHaveLength(1);
    expect(await db.sql`SELECT 1 FROM rating_changes WHERE match_id = ${seated.effects.matchId}`).toHaveLength(2);
  });

  it('a player\'s results are settled in the order their matches ended', async () => {
    const [a, b, c] = [await user(), await user(), await user()];
    const one = await seat([await search(a), await search(b)], false);
    if (!('effects' in one)) throw new Error('not seated');
    await playToForfeit(one.effects.matchId, [a, b], b);
    const two = await seat([await search(a), await search(c)], false);
    if (!('effects' in two)) throw new Error('not seated');
    await playToForfeit(two.effects.matchId, [a, c], c);
    expect(await rankSettleService.settle('room', two.effects.matchId)).toBeNull(); // the earlier one is still waiting
    expect(await rankSettleService.reconcile()).toBe(2);
    const order = await db.sql<Array<{ match_id: string; placement_game_no: number }>>`SELECT match_id, placement_game_no FROM rating_changes WHERE seat_user_id = ${a} ORDER BY placement_game_no`;
    expect(order.map((o) => o.match_id)).toEqual([one.effects.matchId, two.effects.matchId]);
  });

  it('the table: placed accounts only; a bot is listed only below the tenth person, a guest never', async () => {
    const rate = async (id: string, kind: string, rp: number, played = PLACEMENT_GAMES) => db.sql`
      INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played, games) VALUES (${kind}, ${id}, 'tenable', ${seasonId}, 1000, ${rp}, ${played}, 5)`;
    const people: string[] = [];
    for (let i = 0; i < 9; i += 1) { const id = await user(); people.push(id); await rate(id, 'user', 500 + i * 10); }
    const [strongBot, weakBot, guest, unplaced] = [await bot(), await bot(), await user({ guest: true }), await user()];
    await rate(strongBot, 'bot', 900);
    await rate(weakBot, 'bot', 100);
    await rate(guest, 'guest', 2_000);
    await rate(unplaced, 'user', 1000, 1);
    let board = await rankService.board('tenable', GLOBAL_BOARD, 50, 0);
    expect(board.entries.map((e) => e.userId).sort()).toEqual([...people].sort()); // nine people: no bot at all

    const tenth = await user();
    await rate(tenth, 'user', 400);
    board = await rankService.board('tenable', GLOBAL_BOARD, 50, 0);
    const ids = board.entries.map((e) => e.userId);
    expect(ids.slice(0, 10).sort()).toEqual([...people, tenth].sort());
    expect(ids).toContain(weakBot);
    expect(ids).not.toContain(strongBot); // more RP than the tenth person: not shown until it is below
    expect(ids).not.toContain(guest);
    expect(ids).not.toContain(unplaced);
    expect(board.entries.map((e) => e.rank)).toEqual(board.entries.map((_, i) => i + 1));
    expect((await rankService.board('tenable', GLOBAL_BOARD, 5, 5)).entries.map((e) => e.rank)).toEqual([6, 7, 8, 9, 10]);
    expect(await rankService.me(tenth, 'tenable')).toMatchObject({ placed: true, rank: 10, tier: 'Academy' });
    // A country's table follows the same rule with its own tenth person: comparing tables tells nothing about bots.
    // Whoever is on the world's table is on their country's too (people first there, as on today's ranked tables).
    await db.sql`UPDATE users SET country = 'GE' WHERE id = ANY(${[...people.slice(0, 3), weakBot, strongBot]}::uuid[])`;
    const georgia = await rankService.board('tenable', { kind: 'country', country: 'GE' }, 50, 0);
    expect(georgia.entries.map((e) => e.userId).slice(0, 3).sort()).toEqual(people.slice(0, 3).sort());
    expect(georgia.entries.map((e) => e.userId).slice(3)).toEqual([weakBot]);
    expect(await rankService.me(unplaced, 'tenable')).toMatchObject({ placed: false, placement: { played: 1, needed: PLACEMENT_GAMES } });
  });
});
