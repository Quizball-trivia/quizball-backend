import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with all migrations applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_hqagents */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({
  get sql() { return db.sql; },
  withStatementTimeout: (fn: (tx: unknown) => Promise<unknown>) => db.sql.begin(fn as never),
}));
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { countryCount } = await import('../../src/modules/harness/harness.country-count.js');

const DAY = '2027-03-03';
const PLAYED = new Date('2027-03-03T08:00:00Z');
const NOON = new Date('2027-03-04T08:00:00Z');
const EVENING = new Date('2027-03-04T15:00:00Z');
const CUP = randomUUID();
const CLUBS = randomUUID();
const [ANN, BOB, CAT, BOT] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const PEOPLE = [ANN, BOB, CAT, BOT];
const none = { offered: 0, picked: 0, banned: 0, answered: 0, correct: 0 };

describe.skipIf(!url)('plays per country, from the database', () => {
  const rows = () => db.sql`SELECT market, game, key, people, plays, offered, picked, banned, answered, correct FROM harness.country_plays WHERE day = ${DAY}::date ORDER BY game, key = '' DESC, market, key`;
  const clean = async () => {
    await db.sql`DELETE FROM harness.country_plays`;
    await db.sql`DELETE FROM harness.country_plays_days`;
    await db.sql`DELETE FROM harness.country_people`;
  };
  const wipe = async () => {
    await clean();
    await db.sql`DELETE FROM audience.player_days WHERE day BETWEEN '2027-02-01' AND '2027-03-31'`;
    await db.sql`DELETE FROM audience.refresh_state WHERE day BETWEEN '2027-02-01' AND '2027-03-31'`;
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const matches = await tx<Array<{ id: string }>>`DELETE FROM matches WHERE started_at = ${PLAYED} RETURNING id`;
      const ids = matches.map((m) => m.id);
      for (const table of ['match_players', 'match_questions', 'match_answers', 'football_grid_matches']) await tx`DELETE FROM ${tx(table)} WHERE match_id = ANY(${ids}::uuid[])`;
      const rooms = await tx<Array<{ id: string }>>`DELETE FROM room_matches WHERE started_at = ${PLAYED} RETURNING id`;
      await tx`DELETE FROM room_seats WHERE match_id = ANY(${rooms.map((m) => m.id)}::uuid[])`;
      await tx`DELETE FROM free_kicks_events WHERE user_id = ANY(${PEOPLE}::uuid[])`;
      await tx`DELETE FROM free_kicks_rounds WHERE user_id = ANY(${PEOPLE}::uuid[])`;
      await tx`DELETE FROM daily_challenge_served_questions WHERE user_id = ANY(${PEOPLE}::uuid[])`;
      await tx`DELETE FROM questions WHERE category_id IN (${CUP}, ${CLUBS})`;
      await tx`DELETE FROM categories WHERE id IN (${CUP}, ${CLUBS})`;
      await tx`DELETE FROM users WHERE id = ANY(${PEOPLE}::uuid[])`;
      await tx`DELETE FROM markets WHERE code IN ('moon', 'mars')`;
    });
  };

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3 });
    await wipe();
    await db.sql`INSERT INTO markets (code, name, countries) VALUES ('moon', 'Moonland', '{AQ}'), ('mars', 'Marsland', '{AX}')`;
    await db.sql`INSERT INTO categories (id, slug, name) VALUES (${CUP}, 'moon-cup-count', '{"en":"Moon Cup"}'), (${CLUBS}, 'krill-clubs-count', '{"en":"Krill Clubs"}')`;
    await db.sql`INSERT INTO users (id, nickname, country, is_ai, ai_kind) VALUES (${ANN}, 'Zorb Ann', 'AQ', false, NULL), (${BOB}, 'Zorb Bob', 'AX', false, NULL), (${CAT}, 'Zorb Cat', NULL, false, NULL), (${BOT}, 'Zorb Bot', 'AQ', true, 'staged')`;
    await db.sql`INSERT INTO audience.refresh_state (day, complete, rows) VALUES (${DAY}, true, 9), ('2027-03-02', true, 1), ('2027-03-04', false, 1), ('2027-02-02', true, 1)`;
    const guest = randomUUID();
    await db.sql`INSERT INTO audience.player_days (day, ident, kind, mode, plays, user_id, guest_id) VALUES
      (${DAY}, ${`u:${ANN}`}, 'registered', 'room:zone_match', 2, ${ANN}, NULL), (${DAY}, ${`u:${ANN}`}, 'registered', 'ranked', 1, ${ANN}, NULL), (${DAY}, ${`u:${ANN}`}, 'registered', 'party_quiz', 1, ${ANN}, NULL),
      (${DAY}, ${`u:${BOB}`}, 'registered', 'room:zone_match', 1, ${BOB}, NULL), (${DAY}, ${`u:${BOB}`}, 'registered', 'room:career_path', 3, ${BOB}, NULL), (${DAY}, ${`u:${BOB}`}, 'registered', 'daily:clues', 1, ${BOB}, NULL),
      (${DAY}, ${`u:${CAT}`}, 'registered', 'something_new', 4, ${CAT}, NULL), (${DAY}, ${`g:${guest}`}, 'guest', 'tenable', 1, NULL, ${guest}),
      ('2027-03-02', ${`u:${ANN}`}, 'registered', 'room:zone_match', 1, ${ANN}, NULL)`;

    const state = { match: { draft: { pool: [CUP, CLUBS], bans: { player: [CLUBS], opponent: [] } }, usedCategories: { player: [CUP], opponent: [] } }, tally: { [CUP]: [3, 2, 1, 0] } };
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const [room] = await tx<[{ id: string }]>`INSERT INTO room_matches (game, engine_version, status, state, result, started_at) VALUES ('zone_match', 1, 'completed', ${tx.json(state)}, '{}', ${PLAYED}) RETURNING id`;
      await tx`INSERT INTO room_seats (match_id, slot, user_id, seat, admitted) VALUES (${room.id}, 0, ${ANN}, 0, true), (${room.id}, 1, ${BOB}, 1, true)`;
      const match = async (mode: string, variant: string, players: string[], payload: Record<string, unknown> = {}) => {
        const quiz = variant !== 'auction' && variant !== 'football_grid';
        const [m] = await tx<[{ id: string }]>`INSERT INTO matches (mode, game_variant, status, category_a_id, category_b_id, state_payload, started_at)
          VALUES (${mode}, ${variant}, 'completed', ${quiz ? CUP : null}, ${quiz ? CLUBS : null}, ${tx.json(payload as never)}, ${PLAYED}) RETURNING id`;
        for (const [i, p] of players.entries()) await tx`INSERT INTO match_players (match_id, user_id, seat) VALUES (${m.id}, ${p}, ${i + 1})`;
        return m.id;
      };
      const [question, second] = await tx<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, prompt, status)
        VALUES (${CUP}, 'mcq_single', 'easy', '{"en":"Which moon is Zorb?"}', 'published'), (${CUP}, 'mcq_single', 'easy', '{"en":"Which moon is Blip?"}', 'published') RETURNING id`;
      const quiz = await match('ranked', 'ranked_sim', [ANN, BOT]);
      for (const i of [0, 1]) {
        await tx`INSERT INTO match_questions (match_id, q_index, question_id, category_id, correct_index) VALUES (${quiz}, ${i}, ${(i ? second : question).id}, ${CUP}, 0)`;
        await tx`INSERT INTO match_answers (match_id, q_index, user_id, is_correct, points_earned, time_ms) VALUES (${quiz}, ${i}, ${ANN}, ${i === 0}, 0, 1000), (${quiz}, ${i}, ${BOT}, true, 0, 1000)`;
      }
      await match('friendly', 'friendly_party_quiz', [ANN, BOB]);
      await match('auction', 'auction', [ANN, BOB, BOT], { category: { slug: 'moon-pack', title: { en: 'Moon Pack' } } });
      const grid = await match('friendly', 'football_grid', [BOB, BOT]);
      await tx`INSERT INTO football_grid_matches (match_id, pairing_token, board_id, content_release_id, alias_release_id, resolver_policy_version, board_checksum, status, phase, origin, opener_user_id, theme)
        VALUES (${grid}, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1, 'x', 'completed', 'terminal', 'random', ${BOB}, 'england')`;
      await tx`INSERT INTO daily_challenge_served_questions (user_id, question_id, served_at) VALUES (${BOB}, ${question.id}, ${PLAYED})`;
      const [round] = await tx<[{ id: string }]>`INSERT INTO free_kicks_rounds (user_id, status, phase, stake_coins, pot_coins, server_seed, commit_hash, created_at, settled_at) VALUES (${ANN}, 'lost', 'settled', 10, 0, 's', 'c', ${PLAYED}, ${PLAYED}) RETURNING id`;
      await tx`INSERT INTO free_kicks_events (round_id, user_id, attack, state_version, event_type, question_id, answer_correct) VALUES (${round.id}, ${ANN}, 0, 0, 'question_dealt', ${question.id}, NULL), (${round.id}, ${ANN}, 0, 1, 'answer', ${question.id}, true)`;
    });
  });
  beforeEach(clean);
  afterAll(async () => { await wipe(); await db.sql.end(); });

  it('counts the newest missing day for every game, category and pack', async () => {
    expect(await countryCount.runDue(NOON, 0)).toBe(DAY);
    expect(await rows()).toEqual([
      { market: 'mars', game: 'auction', key: 'moon-pack', people: 1, plays: 1, ...none, picked: 1 },
      { market: 'moon', game: 'auction', key: 'moon-pack', people: 1, plays: 1, ...none, picked: 1 },
      { market: 'mars', game: 'daily-challenges', key: '', people: 1, plays: 4, ...none },
      { market: 'mars', game: 'daily-challenges', key: CUP, people: 1, plays: 1, ...none, offered: 1 },
      { market: 'mars', game: 'football-grid', key: 'england', people: 1, plays: 1, ...none, picked: 1 },
      { market: 'moon', game: 'free-kicks', key: CUP, people: 1, plays: 1, ...none, offered: 1, answered: 1, correct: 1 },
      { market: 'moon', game: 'party-quiz', key: '', people: 1, plays: 1, ...none },
      ...[
        { market: 'mars', game: 'quiz', key: CUP, people: 1, plays: 1, ...none, picked: 1 },
        { market: 'mars', game: 'quiz', key: CLUBS, people: 1, plays: 1, ...none, picked: 1 },
        { market: 'moon', game: 'quiz', key: CUP, people: 1, plays: 2, ...none, picked: 2, answered: 2, correct: 1 },
        { market: 'moon', game: 'quiz', key: CLUBS, people: 1, plays: 2, ...none, picked: 2 },
      ].sort((a, b) => a.market.localeCompare(b.market) || a.key.localeCompare(b.key)),
      { market: 'moon', game: 'ranked', key: '', people: 1, plays: 1, ...none },
      { market: 'other', game: 'tenable', key: '', people: 1, plays: 1, ...none },
      { market: 'mars', game: 'zone-match', key: '', people: 1, plays: 1, ...none },
      { market: 'moon', game: 'zone-match', key: '', people: 1, plays: 2, ...none },
      ...[
        { market: 'mars', game: 'zone-match', key: CUP, people: 1, plays: 1, ...none, offered: 1, answered: 1 },
        { market: 'mars', game: 'zone-match', key: CLUBS, people: 0, plays: 0, ...none, offered: 1 },
        { market: 'moon', game: 'zone-match', key: CUP, people: 1, plays: 1, ...none, offered: 1, picked: 1, answered: 3, correct: 2 },
        { market: 'moon', game: 'zone-match', key: CLUBS, people: 0, plays: 0, ...none, offered: 1, banned: 1 },
      ].sort((a, b) => a.market.localeCompare(b.market) || a.key.localeCompare(b.key)),
    ]);
    // Four people played something; one of them something HQ has no game for.
    expect(await db.sql`SELECT game, market, count(*)::int AS n FROM harness.country_people WHERE game IN ('', 'quiz') GROUP BY 1, 2 ORDER BY 1, 2`).toEqual([
      { game: '', market: 'mars', n: 1 }, { game: '', market: 'moon', n: 1 }, { game: '', market: 'other', n: 2 }, { game: 'quiz', market: 'moon', n: 1 },
    ]);
  });

  it('goes back one day at a time, never past 28 days, and keeps the last day of a person', async () => {
    expect([await countryCount.runDue(NOON, 0), await countryCount.runDue(NOON, 0), await countryCount.runDue(NOON, 0)]).toEqual([DAY, '2027-03-02', null]);
    expect(await db.sql`SELECT last_day::text AS last FROM harness.country_people WHERE game = 'zone-match' AND market = 'moon'`).toEqual([{ last: DAY }]);
  });

  it('waits for the night in the evening, unless the page has nothing', async () => {
    expect(await countryCount.runDue(EVENING, 0)).toBe(DAY);
    expect(await countryCount.runDue(EVENING, 0)).toBeNull();
    expect(await countryCount.runDue(NOON, 0)).toBe('2027-03-02');
  });

  it('leaves a day that failed twice alone until the next one, and after a failure waits for the night', async () => {
    const tried = () => db.sql`SELECT day::text AS day, tries, counted_at IS NOT NULL AS done FROM harness.country_plays_days ORDER BY day DESC`;
    await db.sql`ALTER TABLE free_kicks_rounds RENAME TO free_kicks_rounds_away`;
    try {
      expect([await countryCount.runDue(NOON, 0), await countryCount.runDue(NOON, 0), await countryCount.runDue(NOON, 0)]).toEqual([null, null, null]);
      expect(await tried()).toEqual([{ day: DAY, tries: 2, done: false }, { day: '2027-03-02', tries: 1, done: false }]);
    } finally { await db.sql`ALTER TABLE free_kicks_rounds_away RENAME TO free_kicks_rounds`; }
    expect(await countryCount.runDue(EVENING, 0)).toBeNull();
    expect(await countryCount.runDue(NOON, 0)).toBe('2027-03-02');
    expect(await countryCount.runDue(new Date(NOON.getTime() + 86_400_000), 0)).toBe(DAY);
    expect(await tried()).toEqual([{ day: DAY, tries: 1, done: true }, { day: '2027-03-02', tries: 2, done: true }]);
  });

  it('leaves a day alone while another server counts it, and takes it over when that one stopped', async () => {
    await db.sql`INSERT INTO harness.country_plays_days (day, claimed_at) VALUES (${DAY}, ${NOON})`;
    expect(await countryCount.runDue(NOON, 0)).toBeNull();
    await db.sql`UPDATE harness.country_plays_days SET claimed_at = ${NOON}::timestamptz - interval '1 hour'`;
    const both = await Promise.all([countryCount.runDue(NOON, 0), countryCount.runDue(NOON, 0)]);
    expect(both.filter((d) => d === DAY)).toHaveLength(1);
    expect((await rows()).length).toBeGreaterThan(10);
  });
});
