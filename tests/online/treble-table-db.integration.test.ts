import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (an isolated clone with every migration applied):
 *   ONLINE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_treble
 * It empties the online tables before each test: never run it beside another suite on the same database
 * (--no-file-parallelism, or a database each).
 * Football Treble's unranked online table: seating (people, computer seats), bot bookings, the end of a table and its
 * coins. Invented content only (the repository is public); a stand-in socket server.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.ONLINE_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

/** Bot tuning as an operator would set it (empty: the code's defaults, whatever a local Redis holds). */
const tuned = vi.hoisted(() => ({ now: {} as Record<string, number> }));
vi.mock('../../src/modules/bots/tuning/tuning-config.service.js', async (original) => {
  const real = await original<typeof import('../../src/modules/bots/tuning/tuning-config.service.js')>();
  return { ...real, loadBotTuning: async () => ({ ...real.DEFAULT_RESOLVED_TUNING, ...tuned.now }) };
});

const url = process.env.ONLINE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { onlineQueueService } = await import('../../src/realtime/services/online-queue.service.js');
const { onlineQueueRepo } = await import('../../src/modules/online/online-queue.repo.js');
const { finishOnlineTable, releaseTableBots, seatOnlineTable, tableReservationKey } = await import('../../src/modules/online/online-tables.js');
const { reconcileRoomReservation } = await import('../../src/modules/online/online-bots.js');
const { onlineTable, TABLE_QUEUE, TABLE_DAILY_COINS } = await import('../../src/modules/online/online.registry.js');
const { roomService } = await import('../../src/modules/room/room.service.js');
const { storeRepo } = await import('../../src/modules/store/store.repo.js');
const { setRankLayerKnownForTests } = await import('../../src/modules/rank/rank.db.js');
setRankLayerKnownForTests(true);

const cfg = onlineTable('football_treble')!;
const bucket = { game: 'football_treble', queue: TABLE_QUEUE, engineVersion: 2, optionsKey: cfg.optionsKey };
const GAMES = ['football_treble'];

const online = new Set<string>();
const emitted: Array<{ to: string; event: string; payload: Record<string, unknown> }> = [];
const io = {
  in: (room: string) => ({ fetchSockets: async () => (online.has(room.replace('user:', '')) ? [{ data: { games: GAMES } }] : []) }),
  to: (room: string) => ({ emit: (event: string, payload: never) => { emitted.push({ to: room, event, payload }); }, except: () => ({ emit: (event: string, payload: never) => { emitted.push({ to: room, event, payload }); } }) }),
  except: () => io,
} as never;

// An invented universe: leagues, footballers and questions that exist nowhere.
const LEAGUES = ['ENG', 'ESP', 'ITA', 'GER', 'FRA', 'BRA', 'ARG', 'SAU', 'LEG'];
const ROSTER = {
  leagues: LEAGUES.map((id) => ({ id, name: { en: `League ${id}` }, short: id })),
  players: LEAGUES.flatMap((league) => Array.from({ length: 6 }, (_, i) => ({ id: `${league}-${i}`, name: `Player ${league} ${i}`, club: `Club ${league}${i % 3}`, league, points: 3 + i * 2 }))),
};
const CATEGORY = 'it-treble-invented';
/** A question id outside the practice games' quarter (md5 first digit 0–3), which online play never deals. */
const dealableId = (): string => {
  for (;;) {
    const id = randomUUID();
    if (!'0123'.includes(createHash('md5').update(id).digest('hex')[0])) return id;
  }
};
// Letters that never spell a word the bot-name filter rejects (bot, test, qa, fake…): a seated bot looks like a player.
const SAFE = 'aeilmnorsu';
const letters = (n: number) => Array.from({ length: n }, () => SAFE[Math.floor(Math.random() * SAFE.length)]).join('');

describe.skipIf(!url)('Football Treble online tables on real Postgres', { timeout: 30_000 }, () => {
  const questionIds: string[] = [];

  beforeAll(async () => {
    await db.sql`DELETE FROM room_pool WHERE game = 'football_treble'`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('football_treble', 'it-roster', 'easy', 'fp-it-roster', ${db.sql.json(ROSTER)}, ${['roster']})`;
    const [category] = await db.sql<Array<{ id: string }>>`
      INSERT INTO categories (slug, name, is_active) VALUES (${CATEGORY}, ${db.sql.json({ en: 'Invented' })}, true)
      ON CONFLICT (slug) DO UPDATE SET is_active = true RETURNING id`;
    for (const [difficulty, n] of [['easy', 60], ['medium', 30], ['hard', 14]] as const) {
      for (let i = 0; i < n; i += 1) {
        const id = dealableId();
        questionIds.push(id);
        await db.sql`
          INSERT INTO questions (id, category_id, type, difficulty, prompt, status, visibility, ranked_eligible)
          VALUES (${id}, ${category.id}, 'mcq_single', ${difficulty}, ${db.sql.json({ en: `Invented ${difficulty} question ${i}?` })}, 'published', 'public', true)`;
        await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${db.sql.json({
          type: 'mcq_single',
          options: [0, 1, 2, 3].map((k) => ({ id: `o${k}`, text: { en: `Choice ${difficulty} ${i}-${k}` }, is_correct: k === i % 4 })),
        })})`;
      }
    }
  });
  afterAll(async () => {
    await db.sql`TRUNCATE room_commands, room_seats, room_match_content, room_online_payouts, room_online_tables, room_matches CASCADE`;
    await db.sql`DELETE FROM room_pool WHERE game = 'football_treble'`;
    await db.sql`DELETE FROM question_payloads WHERE question_id = ANY(${questionIds}::uuid[])`;
    await db.sql`DELETE FROM questions WHERE id = ANY(${questionIds}::uuid[])`;
    await db.sql`DELETE FROM categories WHERE slug = ${CATEGORY}`;
    await db.sql`DELETE FROM room_searches`;
    await db.sql`DELETE FROM synthetic_bot_reservations`;
    await db.sql`DELETE FROM synthetic_player_profiles p USING users u WHERE u.id = p.user_id AND u.nickname LIKE 'Tavo %'`;
    await db.sql`DELETE FROM users WHERE nickname LIKE 'tt-%' OR nickname LIKE 'Tavo %'`;
    await db.sql.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`TRUNCATE room_commands, room_seats, room_match_content, room_online_payouts, room_online_tables, room_matches CASCADE`;
    await db.sql`DELETE FROM room_searches`;
    await db.sql`DELETE FROM synthetic_bot_reservations`;
    await db.sql`DELETE FROM synthetic_player_profiles`;
    await db.sql`DELETE FROM users WHERE nickname LIKE 'tt-%' OR nickname LIKE 'Tavo %'`;
    online.clear();
    emitted.length = 0;
    tuned.now = {};
  });

  const user = async (opts: { guest?: boolean } = {}) => {
    const [row] = await db.sql<Array<{ id: string }>>`INSERT INTO users (id, nickname, is_guest, coins) VALUES (${randomUUID()}, ${`tt-${randomUUID().slice(0, 8)}`}, ${opts.guest === true}, 0) RETURNING id`;
    online.add(row.id);
    return row.id;
  };
  const bot = async () => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, is_ai, ai_kind, onboarding_complete) VALUES (${randomUUID()}, ${`Tavo ${letters(7)}`}, true, 'persistent', true) RETURNING id`;
    await db.sql`INSERT INTO synthetic_player_profiles (user_id, base_skill, personality_seed) VALUES (${row.id}, 0.5, 1)`;
    return row.id;
  };
  /** A table search whose wait for computer players is over (`due`) or a minute away. */
  const search = async (userId: string, due = false, isGuest = false) => {
    const row = (await onlineQueueRepo.insert({ id: randomUUID(), userId, bucket, isGuest, locale: 'en', humanOnlyMs: 0, botJoinMs: 0, ttlMs: 180_000 }))!;
    await db.sql`UPDATE room_searches SET bot_join_at = created_at + interval '60 seconds', human_only_until = created_at WHERE id = ${row.id}`;
    if (due) await makeDue(row.id);
    return row;
  };
  const makeDue = (id: string) => db.sql`
    UPDATE room_searches SET created_at = created_at - interval '60 seconds', human_only_until = created_at - interval '50 seconds', bot_join_at = clock_timestamp() - interval '1 second' WHERE id = ${id}`;
  const row = async (id: string) => (await db.sql`SELECT status, match_id FROM room_searches WHERE id = ${id}`)[0] as { status: string; match_id: string | null };
  const pass = () => onlineQueueService.formTableGame(io, cfg, bucket);
  const coins = async (id: string) => (await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0].coins;
  const match = async (id: string) => (await db.sql<Array<{ status: string; engine_version: number; origin: string; lobby_id: string | null; result: { standings: Array<{ userId: string; place: number; coins?: number; withdrawn: boolean }> } | null }>>`
    SELECT status, engine_version, origin, lobby_id, result FROM room_matches WHERE id = ${id}`)[0];
  const startAll = async (matchId: string, people: string[]) => {
    await db.sql`UPDATE room_seats SET ready_at = clock_timestamp() - interval '1 second' WHERE match_id = ${matchId} AND ready_at > clock_timestamp()`;
    for (const id of people) await roomService.ready(matchId, id, 'en', GAMES);
    await roomService.recheckGate(matchId);
    expect((await match(matchId)).status).toBe('active');
  };

  it('four people searching sit at one table of four: no computer seats, no bookings, everyone sees three opponents', async () => {
    const people = [await user(), await user(), await user(), await user()];
    await bot();
    const searches = [];
    for (const p of people) searches.push(await search(p));
    await pass();
    const rows = await Promise.all(searches.map((s) => row(s.id)));
    expect(rows.every((r) => r.status === 'seated' && r.match_id === rows[0].match_id)).toBe(true);
    const m = await match(rows[0].match_id!);
    expect(m).toMatchObject({ status: 'ready', engine_version: 2, origin: 'queue', lobby_id: null });
    const [table] = await db.sql<Array<{ seats: Array<{ kind: string }>; reservation_keys: string[]; rewards: number[] }>>`SELECT seats, reservation_keys, rewards FROM room_online_tables WHERE match_id = ${rows[0].match_id}`;
    expect(table.seats.map((s) => s.kind)).toEqual(['user', 'user', 'user', 'user']);
    expect(table.reservation_keys).toEqual([]);
    expect(table.rewards).toEqual([500, 300]);
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations`).toHaveLength(0);
    const found = emitted.filter((e) => e.event === 'room:search_state' && e.payload.state === 'found');
    expect(found).toHaveLength(4);
    for (const f of found) expect((f.payload.opponents as unknown[]).length).toBe(3);
  });

  it('three people do not sit down before their wait is over; then they do', async () => {
    const people = [await user(), await user(), await user()];
    await bot();
    const searches = [];
    for (const p of people) searches.push(await search(p));
    await pass();
    expect((await Promise.all(searches.map((s) => row(s.id)))).map((r) => r.status)).toEqual(['searching', 'searching', 'searching']);
    await makeDue(searches[0].id);
    await pass();
    const rows = await Promise.all(searches.map((s) => row(s.id)));
    expect(rows.every((r) => r.status === 'seated' && r.match_id === rows[0].match_id)).toBe(true);
  });

  it('people still waiting are told how many people their table would seat, a count only, sent when it changes', async () => {
    const people = [await user(), await user()];
    const searches = [await search(people[0]), await search(people[1])];
    const counts = () => emitted.filter((e) => e.event === 'room:search_state' && e.payload.state === 'searching').map((e) => ({ to: e.to, seated: e.payload.seated, keys: Object.keys(e.payload).sort() }));
    await pass();
    expect(counts()).toEqual(people.map((p) => ({ to: `user:${p}`, seated: 2, keys: ['createdAt', 'game', 'searchId', 'seated', 'serverNow', 'state'] })));
    emitted.length = 0;
    await pass();
    expect(counts()).toEqual([]);
    const third = await user();
    searches.push(await search(third));
    await pass();
    expect(counts().map((c) => [c.to, c.seated])).toEqual([...people, third].map((p) => [`user:${p}`, 3]));
    expect((await Promise.all(searches.map((s) => row(s.id)))).every((r) => r.status === 'searching')).toBe(true);
  });

  it('one person and three computer seats: each bot booked under its seat key, hidden from the screen, cancelled once only bots are left', async () => {
    const person = await user();
    const bots = [await bot(), await bot(), await bot(), await bot()];
    const s = await search(person, true);
    await pass();
    const seated = await row(s.id);
    expect(seated.status).toBe('seated');
    const matchId = seated.match_id!;
    const reservations = await db.sql<Array<{ bot_user_id: string; lobby_id: string; match_id: string | null; holder: string; long: boolean }>>`
      SELECT bot_user_id, lobby_id, match_id, holder, expires_at > clock_timestamp() + interval '3 hours' AS long FROM synthetic_bot_reservations ORDER BY lobby_id`;
    expect(reservations).toHaveLength(3);
    expect(new Set(reservations.map((r) => r.lobby_id))).toEqual(new Set([1, 2, 3].map((seat) => tableReservationKey(matchId, seat))));
    expect(reservations.every((r) => r.match_id === null && r.holder.startsWith('room:') && r.long && bots.includes(r.bot_user_id))).toBe(true);

    const first = await roomService.snapshot(matchId, person);
    expect(first?.seats.map((x) => x.ready)).toEqual([false, false, false, false]);
    expect(JSON.stringify(first)).not.toMatch(/"is_ai"|isBot|botSkill|persistent/);
    const found = emitted.find((e) => e.event === 'room:search_state' && e.payload.state === 'found')!;
    expect((found.payload.opponents as unknown[]).length).toBe(3);
    expect(JSON.stringify(found.payload)).not.toMatch(/bot|is_ai|skill/i);

    // The sweeper keeps a live table's bots booked.
    const [one] = await db.sql<Array<{ bot_user_id: string; lobby_id: string; match_id: null; fence: number }>>`SELECT bot_user_id, lobby_id, match_id, fence FROM synthetic_bot_reservations LIMIT 1`;
    expect(await reconcileRoomReservation(one)).toBe('extended');

    await startAll(matchId, [person]);
    const [{ state }] = await db.sql<Array<{ state: { bots: { isBot: boolean[] } } }>>`SELECT state FROM room_matches WHERE id = ${matchId}`;
    const slots = await db.sql<Array<{ user_id: string; seat: number }>>`SELECT user_id, seat FROM room_seats WHERE match_id = ${matchId} AND admitted ORDER BY seat`;
    expect(state.bots.isBot).toEqual(slots.map((x) => x.user_id !== person));
    expect(JSON.stringify(await roomService.snapshot(matchId, person))).not.toMatch(/isBot|plans|"rng"|botSkill/);

    await roomService.leave(matchId, person);
    expect((await match(matchId)).status).toBe('cancelled');
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM room_online_payouts`).toHaveLength(0);
    expect(await coins(person)).toBe(0);
  });

  it('two people and two computer seats; with too few free bots nothing is written and the search waits a little longer', async () => {
    const [a, b] = [await user(), await user()];
    await bot();
    const [sa, sb] = [await search(a, true), await search(b)];
    await pass();
    expect((await row(sa.id)).status).toBe('searching');
    expect((await row(sb.id)).status).toBe('searching');
    expect(await db.sql`SELECT 1 FROM room_matches`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations`).toHaveLength(0);
    const [deferred] = await db.sql<Array<{ later: boolean }>>`SELECT bot_join_at > clock_timestamp() AS later FROM room_searches WHERE id = ${sa.id}`;
    expect(deferred.later).toBe(true);

    await bot();
    await makeDue(sa.id);
    await pass();
    const [ra, rb] = [await row(sa.id), await row(sb.id)];
    expect(ra.status).toBe('seated');
    expect(rb.match_id).toBe(ra.match_id);
    const [table] = await db.sql<Array<{ seats: Array<{ kind: string }> }>>`SELECT seats FROM room_online_tables WHERE match_id = ${ra.match_id}`;
    expect(table.seats.map((s) => s.kind).sort()).toEqual(['bot', 'bot', 'user', 'user']);
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations`).toHaveLength(2);
  });

  it('computer players never take a seat a person waiting could take, and only once the oldest wait is over (checked under the lock)', async () => {
    const [a, b] = [await user(), await user()];
    for (let i = 0; i < 3; i += 1) await bot();
    const sa = await search(a, true);
    const seat = (ids: string[]) => seatOnlineTable({ cfg, bucket, searchIds: ids, fill: true, dealt: { itemIds: [], content: {} }, engineVersion: 2 });
    // A person who joined after the pass read the queue: the table waits for the next pass, which seats them too.
    const sb = await search(b);
    expect(await seat([sa.id])).toEqual({ refused: 'waiting' });
    // The oldest search went meanwhile: the next one's own wait is not over, whatever the pass read.
    await onlineQueueRepo.cancel(a, sa.id);
    expect(await seat([sb.id])).toEqual({ refused: 'waiting' });
    expect(await db.sql`SELECT 1 FROM room_matches`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations`).toHaveLength(0);
  });

  it('a person seated at a live match elsewhere drops out; the others sit down', async () => {
    const people = [await user(), await user(), await user(), await user(), await user()];
    for (let i = 0; i < 3; i += 1) await bot();
    const searches = [];
    for (const p of people.slice(0, 4)) searches.push(await search(p));
    await pass();
    const busyMatch = (await row(searches[0].id)).match_id!;
    expect(busyMatch).not.toBeNull();
    // people[0] is now at a live table; a stale search of theirs in the queue never seats them twice.
    await db.sql`INSERT INTO room_searches (id, user_id, game, engine_version, options_key, queue, is_guest, locale, status, created_at, human_only_until, bot_join_at, expires_at)
      VALUES (${randomUUID()}, ${people[0]}, 'football_treble', 2, ${cfg.optionsKey}, ${TABLE_QUEUE}, false, 'en', 'searching', clock_timestamp() - interval '3 seconds', clock_timestamp() - interval '2 seconds', clock_timestamp() - interval '1 second', clock_timestamp() + interval '3 minutes')`;
    const late = await search(people[4], true);
    await pass();
    const lateRow = await row(late.id);
    expect(lateRow.status).toBe('seated');
    const seats = await db.sql<Array<{ user_id: string }>>`SELECT user_id FROM room_seats WHERE match_id = ${lateRow.match_id}`;
    expect(seats.map((s) => s.user_id)).not.toContain(people[0]);
    expect(seats).toHaveLength(4);
  });

  it('a table won because everyone else walked out pays nothing (no farming by leaving at once)', async () => {
    const people = [await user(), await user(), await user(), await user()];
    const searches = [];
    for (const p of people) searches.push(await search(p));
    await pass();
    const matchId = (await row(searches[0].id)).match_id!;
    await startAll(matchId, people);
    for (const p of people.slice(0, 3)) await roomService.leave(matchId, p);
    const m = await match(matchId);
    expect(m.status).toBe('completed');
    expect(m.result!.standings.find((s) => s.userId === people[3])).toMatchObject({ place: 1, coins: 0 });
    for (const p of people) expect(await coins(p)).toBe(0);
    expect(await db.sql`SELECT 1 FROM room_online_payouts WHERE match_id = ${matchId}`).toHaveLength(0);
  });

  it('a seat the board takes out (missed turns) is given up at once: its player is free to search again, the others play on', async () => {
    const [a, b] = [await user(), await user()];
    for (let i = 0; i < 2; i += 1) await bot();
    const [sa] = [await search(a, true), await search(b)];
    await pass();
    const matchId = (await row(sa.id)).match_id!;
    await startAll(matchId, [a, b]);
    // The person not on turn is the one the board takes out (a seat on turn would still owe its move).
    const [{ turn }] = await db.sql<Array<{ turn: number }>>`SELECT (state->'game'->'game'->>'turn')::int AS turn FROM room_matches WHERE id = ${matchId}`;
    const humanSeats = await db.sql<Array<{ user_id: string; seat: number }>>`SELECT user_id, seat FROM room_seats WHERE match_id = ${matchId} AND user_id IN (${a}, ${b})`;
    const out = humanSeats.find((h) => h.seat !== turn)!;
    const stays = out.user_id === a ? b : a;
    const seat = out.seat;
    // As the board leaves it after a third missed turn; the next boundary is due now.
    const due = Date.now() - 1_000;
    await db.sql`
      UPDATE room_matches SET state = jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(state,
          ${['game', 'game', 'seats', String(seat), 'left']}::text[], 'true'), ${['game', 'game', 'seats', String(seat), 'idle']}::text[], '3'),
          '{game,game,deadline}', to_jsonb(${due}::bigint)), '{game,deadline}', to_jsonb(${due}::bigint)), '{deadline}', to_jsonb(${due}::bigint)),
        phase_deadline_at = clock_timestamp() - interval '1 second'
      WHERE id = ${matchId}`;
    const [{ phase_token: token }] = await db.sql<Array<{ phase_token: number }>>`SELECT phase_token FROM room_matches WHERE id = ${matchId}`;
    await roomService.expire(matchId, token);
    const seats = await db.sql<Array<{ user_id: string; active: boolean; left_at: Date | null }>>`SELECT user_id, active, left_at FROM room_seats WHERE match_id = ${matchId}`;
    expect(seats.find((x) => x.user_id === out.user_id)).toMatchObject({ active: false, left_at: null });
    expect(seats.find((x) => x.user_id === stays)!.active).toBe(true);
    expect((await match(matchId)).status).toBe('active');
    expect((await roomService.snapshot(matchId, out.user_id))!.me).toMatchObject({ active: false, left: false });
  });

  it('pays a played-out table once, and each player sees only their own coins', async () => {
    const people = [await user(), await user(), await user(), await user()];
    const searches = [];
    for (const p of people) searches.push(await search(p));
    await pass();
    const matchId = (await row(searches[0].id)).match_id!;
    const seats = await db.sql<Array<{ user_id: string }>>`SELECT user_id FROM room_seats WHERE match_id = ${matchId} ORDER BY slot`;
    const result = { reason: 'score' as const, standings: people.map((p, i) => ({ seat: seats.findIndex((s) => s.user_id === p), userId: p, points: 0, roundWins: 0, place: i + 1, withdrawn: false })) };
    const paid = await db.sql.begin((tx) => finishOnlineTable(tx as never, matchId, 'completed', result, null));
    expect(paid.standings.map((s) => s.coins)).toEqual([500, 300, 0, 0]);
    const again = await db.sql.begin((tx) => finishOnlineTable(tx as never, matchId, 'completed', result, null));
    expect(again.standings.map((s) => s.coins)).toEqual([500, 300, 0, 0]);
    expect([await coins(people[0]), await coins(people[1])]).toEqual([500, 300]);
    expect(await db.sql`SELECT 1 FROM room_online_payouts WHERE match_id = ${matchId}`).toHaveLength(2);

    await db.sql`UPDATE room_matches SET status = 'completed', result = ${db.sql.json(paid as never)} WHERE id = ${matchId}`;
    const seen = await roomService.snapshot(matchId, people[1]);
    const standings = (seen?.result?.standings ?? []) as Array<{ userId: string; coins?: number }>;
    expect(standings.find((s) => s.userId === people[1])?.coins).toBe(300);
    expect(standings.filter((s) => s.userId !== people[1]).every((s) => s.coins === undefined)).toBe(true);
  });

  it('pays places to signed-in people only: never a guest, a bot or a seat that sat out; ties share a place', async () => {
    const [a, b] = [await user(), await user()];
    const guest = await user({ guest: true });
    await bot();
    const searches = [await search(a, true), await search(b), await search(guest, false, true)];
    await pass();
    const matchId = (await row(searches[0].id)).match_id!;
    const seats = await db.sql<Array<{ user_id: string; slot: number }>>`SELECT user_id, slot FROM room_seats WHERE match_id = ${matchId} ORDER BY slot`;
    const botId = seats.find((s) => ![a, b, guest].includes(s.user_id))!.user_id;
    const seatOf = (id: string) => seats.findIndex((s) => s.user_id === id);
    const standing = (userId: string, place: number, withdrawn = false) => ({ seat: seatOf(userId), userId, points: 0, roundWins: 0, place, withdrawn });

    // The guest wins, the bot is second, a and b share third (no reward for third).
    const r1 = await db.sql.begin((tx) => finishOnlineTable(tx as never, matchId, 'completed', { reason: 'score', standings: [standing(guest, 1), standing(botId, 2), standing(a, 3), standing(b, 3)] }, null));
    expect(r1.standings.map((s) => s.coins)).toEqual([0, 0, 0, 0]);
    expect(await coins(guest)).toBe(0);
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations`).toHaveLength(0);
  });

  it('shared first place pays both; a seat the board sat out (forfeited) gets nothing; the daily cap stops coins after the crossing table', async () => {
    const people = [await user(), await user(), await user(), await user()];
    const tables: string[] = [];
    for (let t = 0; t < 4; t += 1) {
      const searches = [];
      for (const p of people) searches.push(await search(p));
      await pass();
      const matchId = (await row(searches[0].id)).match_id!;
      tables.push(matchId);
      await db.sql`UPDATE room_matches SET status = 'completed', result = ${db.sql.json({ reason: 'score', standings: [] })} WHERE id = ${matchId}`;
      await db.sql`UPDATE room_seats SET active = false WHERE match_id = ${matchId}`;
    }
    const seatsOf = async (matchId: string) => db.sql<Array<{ user_id: string; slot: number }>>`SELECT user_id, slot FROM room_seats WHERE match_id = ${matchId} ORDER BY slot`;
    const result = async (matchId: string, places: number[]) => {
      const seats = await seatsOf(matchId);
      return { reason: 'score' as const, standings: people.map((p, i) => ({ seat: seats.findIndex((s) => s.user_id === p), userId: p, points: 0, roundWins: 0, place: places[i], withdrawn: false })) };
    };
    const finish = async (matchId: string, places: number[], forfeitedUser: string | null = null) => {
      const r = await result(matchId, places);
      const forfeited = forfeitedUser ? Array.from({ length: 4 }, (_, seat) => r.standings.some((s) => s.seat === seat && s.userId === forfeitedUser)) : null;
      return db.sql.begin((tx) => finishOnlineTable(tx as never, matchId, 'completed', r, forfeited));
    };

    const t1 = await finish(tables[0], [1, 1, 3, 4], people[1]);
    expect(t1.standings.map((s) => s.coins)).toEqual([500, 0, 0, 0]);
    // people[0]: 500 + 500 + 500 = 1,500 reaches the cap; the next table pays nothing.
    await finish(tables[1], [1, 1, 3, 4]);
    expect(await coins(people[1])).toBe(500);
    await finish(tables[2], [1, 2, 3, 4]);
    expect(await coins(people[0])).toBe(TABLE_DAILY_COINS);
    const t4 = await finish(tables[3], [1, 2, 3, 4]);
    expect(t4.standings.map((s) => s.coins)).toEqual([0, 300, 0, 0]);
    expect(await coins(people[0])).toBe(TABLE_DAILY_COINS);
    const [receipt] = await db.sql<Array<{ coins: number; due: number }>>`SELECT coins, due FROM room_online_payouts WHERE match_id = ${tables[3]} AND user_id = ${people[0]}`;
    expect(receipt).toEqual({ coins: 0, due: 500 });
  });

  it('two tables sharing two players in opposite finishing order pay at the same time without a deadlock', async () => {
    const people = [await user(), await user(), await user(), await user()];
    const tables: string[] = [];
    for (let t = 0; t < 2; t += 1) {
      const searches = [];
      for (const p of people) searches.push(await search(p));
      await pass();
      const matchId = (await row(searches[0].id)).match_id!;
      tables.push(matchId);
      await db.sql`UPDATE room_matches SET status = 'completed', result = ${db.sql.json({ reason: 'score', standings: [] })} WHERE id = ${matchId}`;
      await db.sql`UPDATE room_seats SET active = false WHERE match_id = ${matchId}`;
    }
    const finish = async (matchId: string, order: string[]) => {
      const seats = await db.sql<Array<{ user_id: string }>>`SELECT user_id FROM room_seats WHERE match_id = ${matchId} ORDER BY slot`;
      const standings = order.map((p, i) => ({ seat: seats.findIndex((s) => s.user_id === p), userId: p, points: 0, roundWins: 0, place: i + 1, withdrawn: false }));
      return db.sql.begin((tx) => finishOnlineTable(tx as never, matchId, 'completed', { reason: 'score', standings }, null));
    };
    // Each payout stops after its first player until the other has paid one too (or is clearly waiting for this one).
    const pay = storeRepo.addCoinsInTx.bind(storeRepo);
    let first = 0;
    const spy = vi.spyOn(storeRepo, 'addCoinsInTx').mockImplementation(async (...args) => {
      const wallet = await pay(...args);
      if ((first += 1) <= 2) for (let i = 0; i < 40 && first < 2; i += 1) await new Promise((r) => { setTimeout(r, 25); });
      return wallet;
    });
    const [a, b, c, d] = people;
    try {
      const [one, two] = await Promise.all([finish(tables[0], [a, b, c, d]), finish(tables[1], [b, a, c, d])]);
      expect(one.standings.map((s) => [s.userId, s.coins])).toEqual([[a, 500], [b, 300], [c, 0], [d, 0]]);
      expect(two.standings.map((s) => [s.userId, s.coins])).toEqual([[b, 500], [a, 300], [c, 0], [d, 0]]);
    } finally {
      spy.mockRestore();
    }
    expect([await coins(a), await coins(b)]).toEqual([800, 800]);
  });

  it('computer seats are picked like Auction picks: near the level, on duty, under the daily cap, not met lately; each pick is counted', async () => {
    const tbilisiDay = db.sql`(now() AT TIME ZONE 'Asia/Tbilisi' - interval '7 hours')::date`;
    const hour = db.sql`extract(hour FROM now() AT TIME ZONE 'Asia/Tbilisi')::int`;
    let seed = 1000;
    const rosterBot = async (opts: { skill?: number; offDuty?: boolean; capped?: boolean } = {}) => {
      const id = await bot();
      seed += 1;
      await db.sql`UPDATE synthetic_player_profiles SET base_skill = ${opts.skill ?? 0.45}, consistency = 0.6, personality_seed = ${seed}, daily_cap = 3,
        matches_today = ${opts.capped ? 3 : 0}, matches_day = ${opts.capped ? tbilisiDay : null},
        schedule = ${opts.offDuty ? db.sql`jsonb_build_object('startHour', (${hour} + 2) % 24, 'endHour', (${hour} + 3) % 24)` : db.sql`'{}'::jsonb`}
        WHERE user_id = ${id}`;
      return id;
    };
    const fresh = [await rosterBot(), await rosterBot(), await rosterBot({ skill: 0.4 })];
    const others = [await rosterBot(), await rosterBot({ skill: 0.5 }), await rosterBot()];
    const avoid = [await rosterBot({ offDuty: true }), await rosterBot({ capped: true }), await rosterBot({ skill: 0.9 }), await rosterBot({ skill: 0.05 })];
    const person = await user();
    const seatedBots = async (matchId: string) => (await db.sql<Array<{ seats: Array<{ userId: string; kind: string; botSkill: number | null; botSeed?: number | null }> }>>`
      SELECT seats FROM room_online_tables WHERE match_id = ${matchId}`)[0].seats.filter((x) => x.kind === 'bot');

    // First table: three of the six bots that pass every rule; never one off duty, capped or far from the level.
    const first = await search(person, true);
    await db.sql`UPDATE room_searches SET locale = 'es' WHERE id = ${first.id}`;
    await pass();
    const firstMatch = (await row(first.id)).match_id!;
    const met = (await seatedBots(firstMatch)).map((x) => x.userId);
    expect(met).toHaveLength(3);
    expect(met.every((id) => [...fresh, ...others].includes(id))).toBe(true);
    const counted = await db.sql<Array<{ user_id: string; matches_today: number; today: boolean; session: boolean; personality_seed: string }>>`
      SELECT user_id, matches_today, matches_day = ${tbilisiDay} AS today, schedule ? 'last_session_at' AS session, personality_seed::text
      FROM synthetic_player_profiles WHERE user_id = ANY(${met}::uuid[])`;
    expect(counted.every((x) => x.matches_today === 1 && x.today && x.session)).toBe(true);
    for (const b of await seatedBots(firstMatch)) {
      expect(b.botSeed).toBe(Number(counted.find((x) => x.user_id === b.userId)!.personality_seed));
      expect(b.botSkill).toBeGreaterThan(0.45);
      expect(b.botSkill).toBeLessThanOrEqual(0.6);
    }
    // The bots' seats speak the person's language; the table is played in it.
    const locales = await db.sql<Array<{ locale: string }>>`SELECT locale FROM room_seats WHERE match_id = ${firstMatch} AND user_id = ANY(${met}::uuid[])`;
    expect(locales.map((x) => x.locale)).toEqual(['es', 'es', 'es']);
    // The seeds reach the engine when the table starts.
    await startAll(firstMatch, [person]);
    const [{ state }] = await db.sql<Array<{ state: { bots: { seed?: Array<number | null> } } }>>`SELECT state FROM room_matches WHERE id = ${firstMatch}`;
    const slots = await db.sql<Array<{ user_id: string }>>`SELECT user_id FROM room_seats WHERE match_id = ${firstMatch} AND admitted ORDER BY seat`;
    expect(state.bots.seed).toEqual(slots.map((x) => (x.user_id === person ? null : Number(counted.find((c) => c.user_id === x.user_id)!.personality_seed))));
    await roomService.leave(firstMatch, person);
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations`).toHaveLength(0);

    // Next table: the three it has not met yet, ahead of the ones it just played with.
    const second = await search(person, true);
    await pass();
    const again = (await seatedBots((await row(second.id)).match_id!)).map((x) => x.userId);
    expect(new Set(again)).toEqual(new Set([...fresh, ...others].filter((id) => !met.includes(id))));
    expect(again.some((id) => avoid.includes(id))).toBe(false);
  });

  it('computer seats sit near a placed player\'s RP, from any country whatever the old home share says; a throttled roster seats nobody', async () => {
    const at = async (rp: number, country: string) => {
      const id = await bot();
      await db.sql`UPDATE users SET country = ${country} WHERE id = ${id}`;
      await db.sql`INSERT INTO ranked_profiles (user_id, rp, tier, placement_status, placement_played) VALUES (${id}, ${rp}, 'Reserve', 'placed', 3)`;
      return id;
    };
    const group = async (rp: number, country: string) => [await at(rp, country), await at(rp, country), await at(rp, country)];
    const home = await group(2_050, 'AR');
    const language = await group(1_950, 'CL');
    const abroad = await group(2_000, 'TR');
    const far = await group(900, 'AR');
    const sitting = async (country: string) => {
      const person = await user();
      await db.sql`UPDATE users SET country = ${country} WHERE id = ${person}`;
      await db.sql`INSERT INTO ranked_profiles (user_id, rp, tier, placement_status, placement_played) VALUES (${person}, 2000, 'Reserve', 'placed', 3)`;
      const s = await search(person, true);
      await pass();
      const found = await row(s.id);
      if (!found.match_id) return null;
      const bots = (await db.sql<Array<{ bot_user_id: string }>>`SELECT bot_user_id FROM synthetic_bot_reservations`).map((r) => r.bot_user_id);
      await roomService.leave(found.match_id, person);
      // The next person meets the roster as it was: no session, no count.
      await db.sql`DELETE FROM synthetic_bot_reservations`;
      await db.sql`UPDATE synthetic_player_profiles SET schedule = '{}', matches_today = 0`;
      return new Set(bots);
    };
    const near = [...home, ...language, ...abroad];
    // Opponents from everywhere (owner 2026-12-19): the old home and language shares no longer steer the pick.
    for (const shares of [{ sameCountryShare: 1, sameLanguageShare: 0 }, { sameCountryShare: 0, sameLanguageShare: 1 }, { sameCountryShare: 0, sameLanguageShare: 0 }]) {
      tuned.now = shares;
      const seated = (await sitting('AR'))!;
      expect(seated.size).toBe(3);
      expect([...seated].every((id) => near.includes(id) && !far.includes(id))).toBe(true);
    }
    tuned.now = { activityScale: 0 };
    expect(await sitting('AR')).toBeNull();
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations`).toHaveLength(0);
  });

  it('a cancelled table pays nothing and frees its bots; the sweeper frees a booking whose table is over', async () => {
    const person = await user();
    for (let i = 0; i < 3; i += 1) await bot();
    const s = await search(person, true);
    await pass();
    const matchId = (await row(s.id)).match_id!;
    await db.sql`UPDATE room_matches SET status = 'cancelled', result = ${db.sql.json({ reason: 'cancelled', standings: [] })} WHERE id = ${matchId}`;
    const [one] = await db.sql<Array<{ bot_user_id: string; lobby_id: string; match_id: null; fence: number }>>`SELECT bot_user_id, lobby_id, match_id, fence FROM synthetic_bot_reservations LIMIT 1`;
    expect(await reconcileRoomReservation(one)).toBe('released');
    await db.sql.begin((tx) => finishOnlineTable(tx as never, matchId, 'cancelled', { reason: 'cancelled', standings: [] }, null));
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM room_online_payouts`).toHaveLength(0);
  });

  it('a table whose finish failed still frees its own bots (and no other table\'s)', async () => {
    const [a, b] = [await user(), await user()];
    for (let i = 0; i < 6; i += 1) await bot();
    const sa = await search(a, true);
    await pass();
    const sb = await search(b, true);
    await pass();
    const [ma, mb] = [(await row(sa.id)).match_id!, (await row(sb.id)).match_id!];
    expect(ma).not.toBe(mb);
    const keysOf = async (matchId: string) => (await db.sql<Array<{ keys: string[] }>>`SELECT reservation_keys AS keys FROM room_online_tables WHERE match_id = ${matchId}`)[0].keys;
    const [ka, kb] = [await keysOf(ma), await keysOf(mb)];
    expect(ka.length).toBeGreaterThan(0);
    await db.sql.begin((tx) => releaseTableBots(tx as never, ma));
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations WHERE lobby_id = ANY(${ka}::uuid[])`).toHaveLength(0);
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations WHERE lobby_id = ANY(${kb}::uuid[])`).toHaveLength(kb.length);
    // A match that is not a table: nothing.
    await db.sql.begin((tx) => releaseTableBots(tx as never, randomUUID()));
    expect(await db.sql`SELECT 1 FROM synthetic_bot_reservations WHERE lobby_id = ANY(${kb}::uuid[])`).toHaveLength(kb.length);
  });
});
