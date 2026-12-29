import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, a local PostgreSQL with every migration applied: the invented game from its one line in a migration to a month of
 * days, a run that is played, one whose clock runs out, a report, and the counts of players.
 *   WORDGAMES_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_<name>
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read) }));
vi.mock('../../src/modules/games/new-games.js', async (original) => {
  const { MOON_BALL } = await import('./moon-ball.js');
  const actual = await original<typeof import('../../src/modules/games/new-games.js')>();
  return { ...actual, ...actual.listNewGames({ 'moon-ball': MOON_BALL }) };
});
vi.mock('../../src/modules/new-games/new-games.code.js', async () => {
  const { MOON_CODE } = await import('./moon-ball.js');
  return { NEW_GAME_CODE: { 'moon-ball': MOON_CODE }, codeOf: (key: string) => (key === 'moon-ball' ? MOON_CODE : undefined) };
});
const finishes = vi.hoisted(() => [] as Array<{ ref: string; played?: boolean }>);
vi.mock('../../src/modules/rewards/rewards.guest.js', async (original) => ({ ...(await original<object>()), recordGuestFinishSafely: async (_tx: unknown, input: { ref: string; played?: boolean }) => { finishes.push(input); } }));
const url = process.env.WORDGAMES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
// Some modules build a SQL fragment while they load.
db.sql = url ? postgres(url, { max: 4, onnotice: () => undefined }) : ((() => ({})) as never);

const { drawnDays } = await import('../../src/modules/harness/harness.days.drawn.js');
const { firstOpenDay, loadDays, planDays, undoPlan } = await import('../../src/modules/harness/harness.days.remake.js');
const { output } = await import('../../src/modules/harness/harness.output.js');
const { dailyRunway } = await import('../../src/modules/harness/harness.runway.js');
const { NEW_GAME_SERVICES } = await import('../../src/modules/new-games/new-games.service.js');
const { resolveReported } = await import('../../src/modules/game-reports/game-reports.resolver.js');
const { playPopularityRepo } = await import('../../src/modules/public/play-popularity.repo.js');

const GAME = 'moon-ball' as never;
/** A week before it opens, and the day it counts for the first time. */
const BEFORE = new Date('2026-12-28T12:00:00Z');
const OPEN = new Date('2027-01-11T12:00:00Z');
const TODAY = '2027-01-11';

describe.skipIf(!url)('an invented daily game on real Postgres', { timeout: 60_000 }, () => {
  const player = { kind: 'member' as const, userId: randomUUID() };
  const [moon] = NEW_GAME_SERVICES;
  const set = (what: string, value: unknown) => db.sql`UPDATE harness.policies SET value = ${db.sql.json(value as never)} WHERE key = ${`days.moon-ball.${what}`}`;
  const days = () => db.sql<Array<{ day: string; number: number; content: { parts: unknown[] }; version: string }>>`SELECT day::text AS day, number, content, content_version::text AS version FROM moon_ball_days ORDER BY day`;
  const at = (now: Date) => vi.useFakeTimers({ toFake: ['Date'], now });

  beforeAll(async () => {
    const [hasRegistry] = await db.sql`SELECT to_regclass('harness.new_games') IS NOT NULL AS yes`;
    if (!hasRegistry!.yes) {
      await db.sql.unsafe(readFileSync(join(__dirname, '../../supabase/templates/new_daily_games.sql'), 'utf8'));
    }
    const [there] = await db.sql`SELECT to_regclass('public.moon_ball_days') IS NOT NULL AS yes`;
    if (!there!.yes) await db.sql`SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30, '2027-01-04')`;
    await db.sql`TRUNCATE moon_ball_days, moon_ball_runs`;
    for (const t of ['jobs', 'day_readings', 'replaced_days']) await db.sql.unsafe(`DELETE FROM harness.${t} WHERE ${t === 'jobs' ? "input->>'game'" : 'game'} = 'moon-ball'`);
    await set('ahead', 30);
    await set('store', false);
    await set('judge', true);
    await db.sql`INSERT INTO users (id, nickname) VALUES (${player.userId}, ${`moon-${player.userId.slice(0, 8)}`})`;
  });
  afterAll(async () => {
    vi.useRealTimers();
    if (!url) return;
    await db.sql`DELETE FROM users WHERE id = ${player.userId}`;
    await db.sql.end();
  });

  it('stores nothing until a person switches it on', async () => {
    expect(await drawnDays.build(GAME, 'test', BEFORE)).toEqual([]);
    expect(await db.sql`SELECT 1 FROM harness.jobs WHERE input->>'game' = 'moon-ball'`).toHaveLength(0);
  });

  it('gives its first days to the Day Judge, with what he has to know of the game', async () => {
    await set('store', true);
    expect(await drawnDays.build(GAME, 'test', BEFORE)).toEqual([]);
    const [job] = await db.sql<Array<{ input: { rules: { about: string; weak: object }; reading: string; items: Array<{ text: string }> } }>>`SELECT input FROM harness.jobs WHERE kind = 'day_judge' AND input->>'game' = 'moon-ball'`;
    expect(job!.input.items).toHaveLength(30);
    expect(job!.input.items[0]!.text).toMatch(/^Player \d+-1, .+: Right: Crater /);
    expect(job!.input.rules).toMatchObject({ about: expect.stringContaining('THE GAME: Moon Ball.'), weak: { unknown: 'nobody knows any of the three' } });
    expect(job!.input.reading).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('has a month from its first day on, no puzzle back too soon, and coverage keeps existing games strict', async () => {
    await db.sql`DELETE FROM harness.jobs WHERE input->>'game' = 'moon-ball'`;
    await db.sql`DELETE FROM harness.day_readings WHERE game = 'moon-ball'`;
    await set('judge', false);
    for (let round = 0; round < 4; round += 1) await drawnDays.build(GAME, 'test', BEFORE);
    const stored = await days();
    expect([stored[0]!.day, stored.at(-1)!.day, stored.length, stored[0]!.number]).toEqual(['2027-01-04', '2027-02-03', 31, 1]);
    const keys = stored.map((d) => (d.content.parts as Array<{ key: string }>).map((p) => p.key));
    // It rests for 20 days, and may come back on the 21st.
    keys.forEach((day, i) => expect(new Set([...day, ...keys.slice(Math.max(0, i - 20), i).flat()]).size).toBe(3 * (Math.min(i, 20) + 1)));
    expect((await dailyRunway(BEFORE)).find((r) => r.key === 'moon-ball')).toMatchObject({ label: 'Moon Ball', endsOn: '2027-02-03' });
    // New game: days strictly before its declared starts_on ('2027-01-04') are not counted as missing.
    const coverage = async (name: string) => (await db.sql<Array<{ of: Array<{ game: string; missing_next_14_days: number; runs_out_on: string }> }>>`SELECT hq.daily_coverage() AS of`)[0]!.of.find((g) => g.game === name);
    const [gone] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM generate_series((now() AT TIME ZONE 'Asia/Tbilisi')::date, (now() AT TIME ZONE 'Asia/Tbilisi')::date + 13, interval '1 day') d WHERE d::date >= '2027-01-04'::date AND d::date > '2027-02-03'::date`;
    expect(await coverage('moon_ball')).toMatchObject({ missing_next_14_days: gone!.n });
    await set('store', false);
    expect(await coverage('moon_ball')).toBeUndefined();
    await set('store', true);

    // Existing game: start-day exception MUST NOT hide a missing today even when tomorrow has rows.
    const [{ today }] = await db.sql<Array<{ today: string }>>`SELECT (now() AT TIME ZONE 'Asia/Tbilisi')::date::text AS today`;
    const savedToday = await db.sql<Array<{ day: string; number: number; content_version: string; rounds: unknown }>>`SELECT day::text AS day, number, content_version::text AS content_version, rounds FROM pistas_days WHERE day <= ${today}::date`;
    const hadTomorrow = await db.sql<Array<{ day: string }>>`SELECT day::text AS day FROM pistas_days WHERE day = ${today}::date + 1`;
    try {
      await db.sql`DELETE FROM pistas_days WHERE day <= ${today}::date`;
      if (!hadTomorrow.length) {
        await db.sql`INSERT INTO pistas_days (day, number, content_version, rounds) VALUES (${today}::date + 1, 9999, 1, '[]'::jsonb)`;
      }
      const existingCov = await coverage('pistas');
      expect(existingCov).toBeDefined();
      expect(existingCov!.missing_next_14_days).toBeGreaterThanOrEqual(1);
      expect(existingCov!.runs_out_on).toBe(today);
    } finally {
      if (!hadTomorrow.length) await db.sql`DELETE FROM pistas_days WHERE day = ${today}::date + 1`;
      for (const r of savedToday) {
        await db.sql`INSERT INTO pistas_days (day, number, content_version, rounds) VALUES (${r.day}::date, ${r.number}, ${r.content_version}::bigint, ${db.sql.json(r.rounds as never)}) ON CONFLICT (day) DO NOTHING`;
      }
    }
  });

  it('is played to its end: points, seconds, the board, and no answer before the player gave his', async () => {
    at(OPEN);
    let { run, state } = await moon!.core.start(TODAY, player) as { run: { id: string; version: number }; state: Record<string, unknown> };
    expect(state).toMatchObject({ day: TODAY, open: false, done: false, ranked: true, score: 0, question: null });
    for (const answer of ['0', '2', '0']) {
      ({ run, state } = await moon!.play('next', player, run.id, run.version, {}) as never);
      expect(state).toMatchObject({ open: true, question: { players: expect.any(Array) } });
      // Of the puzzles only the open one, and right answers only of those he has answered.
      const parts = (await days()).find((d) => d.day === TODAY)!.content.parts as Array<{ players: string[]; clubs: object[] }>;
      const idx = (state.picks as unknown[]).length;
      expect(state.question).toEqual({ players: parts[idx]!.players, clubs: parts[idx]!.clubs });
      expect(state.right).toHaveLength(idx);
      for (const p of parts.slice(idx + 1)) expect(JSON.stringify(state)).not.toContain(p.players[0]);
      expect(Object.keys(state).sort()).toEqual(['day', 'deadline', 'done', 'fresh', 'open', 'picks', 'question', 'ranked', 'right', 'score', 'seen', 'serverNow']);
      ({ run, state } = await moon!.play('answer', player, run.id, run.version, { answer }) as never);
    }
    expect(state).toMatchObject({ done: true, score: 20, picks: [0, 2, 0], right: [0, 0, 0], rank: 1 });
    expect(await moon!.core.leaderboard(TODAY, player.userId)).toMatchObject({ players: 1, me: { score: 20, rank: 1 } });
    await expect(moon!.play('next', player, run.id, run.version, {})).rejects.toThrow();
  });

  it('closes a question whose clock ran out, also when nobody comes back', async () => {
    const [guest] = await db.sql<Array<{ id: string }>>`INSERT INTO guest_sessions (token_hash) VALUES (${randomUUID()}) RETURNING id`;
    const visitor = { kind: 'guest' as const, guestId: guest!.id };
    const [run] = await db.sql<Array<{ id: string; v: string }>>`
      INSERT INTO moon_ball_runs (guest_id, day, content_version, state, closes_at)
      SELECT ${guest!.id}, day, content_version, ${db.sql.json({ began: 1, picks: [0, 0], open: true, dl: 1_000, ended: null })}, day + interval '27 hours' FROM moon_ball_days WHERE day = '2027-01-05' RETURNING id, content_version::text AS v`;
    await moon!.settleOverdue();
    expect(await db.sql`SELECT done, score, secs, state->'picks' AS picks FROM moon_ball_runs WHERE id = ${run!.id}`).toEqual([{ done: true, score: 20, secs: 1, picks: [0, 0, null] }]);
    expect(await moon!.core.current(visitor, '2027-01-05')).toMatchObject({ state: { done: true, open: false, score: 20 } });
    // Somebody who only looked at the questions gets nothing for it.
    const [other] = await db.sql<Array<{ id: string }>>`INSERT INTO guest_sessions (token_hash) VALUES (${randomUUID()}) RETURNING id`;
    const [idle] = await db.sql<Array<{ id: string }>>`
      INSERT INTO moon_ball_runs (guest_id, day, content_version, state, closes_at)
      SELECT ${other!.id}, day, content_version, ${db.sql.json({ began: 1, picks: [null, null], open: true, dl: 1_000, ended: null })}, day + interval '27 hours' FROM moon_ball_days WHERE day = '2027-01-05' RETURNING id`;
    await moon!.settleOverdue();
    expect(finishes.filter((f) => [run!.id, idle!.id].includes(f.ref)).map((f) => f.played)).toEqual([true, false]);
    await db.sql`DELETE FROM moon_ball_runs WHERE id = ${idle!.id}`;
  });

  it('takes a report about a question that was seen, and counts its players', async () => {
    const report = (round: number) => resolveReported({ game: 'moon-ball', place: 'daily', context: TODAY, round, kind: 'question_wrong', locale: 'en' } as never, player);
    expect(await report(1)).toMatchObject({ item: expect.objectContaining({ itemId: `${TODAY}:1` }) });
    expect(await report(3)).toBeNull();
    vi.useRealTimers();
    expect((await playPopularityRepo.load()).find((r) => r.game === 'moon-ball')).toMatchObject({ players_7d: 2 });
    expect(await db.sql`SELECT count(*)::int AS n FROM audience.activity(now() - interval '1 hour', now() + interval '1 hour') WHERE mode = 'moon_ball'`).toEqual([{ n: 2 }]);
  });

  it('two days that were made at the same time do not both get the same puzzle', async () => {
    const now = new Date('2027-01-12T12:00:00Z');
    const [a, b] = ['2027-01-20', '2027-01-21'];
    const [one, two] = [(await planDays(GAME, { from: a, to: a, now })).plan, (await planDays(GAME, { from: b, to: b, now })).plan];
    two.days[0]!.after = { ...two.days[0]!.after, contentVersion: one.days[0]!.after.contentVersion, content: one.days[0]!.after.content };
    one.days[0]!.state = two.days[0]!.state = 'good';
    expect(await loadDays(one, 1, now)).toMatchObject([{ done: true }]);
    expect(await loadDays(two, 1, now)).toEqual([{ day: b, done: false, why: 'something of it was given to another day since: plan it again' }]);
    expect(await undoPlan(GAME, one.id, true, now)).toMatchObject([{ done: true }]);
  });

  it('makes a day again and puts it back', async () => {
    const now = new Date('2027-01-12T12:00:00Z');
    const day = firstOpenDay(now);
    const before = (await days()).find((d) => d.day === day)!;
    const { plan } = await planDays(GAME, { from: day, to: day, now });
    plan.days[0]!.state = 'good';
    expect(await loadDays(plan, 1, now)).toEqual([{ day, done: true, why: 'made again' }]);
    expect((await days()).find((d) => d.day === day)!.version).not.toBe(before.version);
    expect(await undoPlan(GAME, plan.id, true, now)).toMatchObject([{ day, done: true }]);
    expect((await days()).find((d) => d.day === day)).toEqual(before);
  });

  it('appears on HQ’s output board and alarms without extra wiring', async () => {
    output.clearCache();
    const clean = await output.board(OPEN);
    expect(clean.outputs.find((o) => o.key === 'moon-ball')).toMatchObject({ key: 'moon-ball', name: 'Moon Ball', want: 30, gaps: { today: false, holes: [] } });
    // Removing a coming day raises a red hole alarm automatically.
    const [saved] = await db.sql<Array<{ day: string; number: number; content_version: string; content: unknown }>>`SELECT day::text AS day, number, content_version::text AS content_version, content FROM moon_ball_days WHERE day = '2027-01-25'`;
    try {
      await db.sql`DELETE FROM moon_ball_days WHERE day = '2027-01-25'`;
      output.clearCache();
      const hole = await output.board(OPEN);
      expect(hole.alarms.find((a) => a.key === 'hole:moon-ball')).toMatchObject({ key: 'hole:moon-ball', name: 'Moon Ball', level: 'red' });
    } finally {
      await db.sql`INSERT INTO moon_ball_days (day, number, content_version, content) VALUES (${saved!.day}::date, ${saved!.number}, ${saved!.content_version}::bigint, ${db.sql.json(saved!.content as never)}) ON CONFLICT (day) DO NOTHING`;
      output.clearCache();
    }
  });
});
