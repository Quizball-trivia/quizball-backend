import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { calendar } from '../minuto/fixtures.js';
import { candidateItem, checkedOf, inLetters, inventedGoal, keyOf, localizedOf, type InventedGoal, type Tier } from './minuto-hq.fixtures.js';

/**
 * The Day Builder for Minuto on real Postgres: the HQ migrations and Minuto's, invented goals only. Opt-in, and only
 * against a throwaway local server: it creates a database of its own with a name no other run uses, and drops only that
 * one (it never drops a database it did not create). Best on a cluster of its own:
 *   initdb -D <dir> && pg_ctl -D <dir> -o "-p 55436 -c listen_addresses=127.0.0.1" start
 *   HQ_DAYS_TEST_DB_URL=postgresql://<user>@127.0.0.1:55436/postgres npx vitest run tests/hq/harness.days.minuto.integration.test.ts
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/core/logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

// Local throwaway server only: accepts either a pre-migrated `quizball_room_test_*` database (used by `test:hq-db` in CI)
// or `/postgres` on a local cluster (creates and drops its own `quizball_hqdays_test_*` database).
const TARGET = (() => {
  const raw = process.env.HQ_DAYS_TEST_DB_URL;
  if (!raw) return undefined;
  const url = new URL(raw);
  const localHost = url.protocol === 'postgresql:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && /^\d+$/.test(url.port)
    && url.search === '' && url.hash === '';
  if (!localHost) throw new Error('A local throwaway server is required');
  if (url.pathname === '/postgres') return { mode: 'admin' as const, url: url.toString(), dbName: `quizball_hqdays_test_${process.pid}_${randomBytes(4).toString('hex')}` };
  if (/^\/quizball_room_test_[a-z0-9_]+$/.test(url.pathname)) return { mode: 'migrated' as const, url: url.toString(), dbName: url.pathname.slice(1) };
  throw new Error('A local throwaway server is required');
})();
const ADMIN_URL = TARGET?.url;
const DB_NAME = TARGET?.dbName ?? '';
const MIGRATIONS_DIR = join(__dirname, '../../supabase/migrations');
const MINUTO = ['20261003120000_minuto.sql', '20261003120001_minuto_validate.sql', '20261003120002_minuto_swap_checks.sql'];

const STUBS = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), nickname text, avatar_url text, avatar_customization jsonb, country text, email text,
  role text DEFAULT 'user', is_ai boolean NOT NULL DEFAULT false, is_guest boolean NOT NULL DEFAULT false, is_seed boolean NOT NULL DEFAULT false,
  is_deleted boolean NOT NULL DEFAULT false, deleted_at timestamptz, pending_deletion_at timestamptz, created_at timestamptz DEFAULT now());
CREATE TABLE ranked_profiles (user_id uuid PRIMARY KEY REFERENCES users(id), placement_status text, tier text);
CREATE TABLE guest_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token_hash text UNIQUE, last_seen_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE lobbies (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), game_mode text, duel_game text,
  CONSTRAINT lobbies_duel_game_check CHECK ((game_mode IS DISTINCT FROM 'duel' AND duel_game IS NULL)
    OR (game_mode IS NOT DISTINCT FROM 'duel' AND duel_game IS NOT NULL AND duel_game IN ('buscaminas', 'pistas', 'ultimo'))));
CREATE TABLE duel_pool (game text NOT NULL, item_id text NOT NULL, difficulty text NOT NULL, fingerprint text NOT NULL, payload jsonb NOT NULL,
  enabled boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, item_id), CONSTRAINT chk_duel_pool_game CHECK (game IN ('buscaminas', 'pistas', 'ultimo')));
CREATE TABLE duel_matches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), game text NOT NULL, paused_at timestamptz,
  CONSTRAINT chk_duel_matches_game CHECK (game IN ('buscaminas', 'pistas', 'ultimo')));
GRANT USAGE ON SCHEMA public TO anon, authenticated;
CREATE OR REPLACE FUNCTION public.trigger_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
CREATE TABLE categories (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), slug text UNIQUE, name jsonb, is_active boolean DEFAULT true, parent_id uuid,
  market text, market_only boolean NOT NULL DEFAULT false, created_at timestamptz DEFAULT now());
CREATE TABLE questions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), category_id uuid, status text, difficulty text, type text, prompt jsonb,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE TABLE matches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), mode text, status text, created_at timestamptz DEFAULT now(), started_at timestamptz,
  ended_at timestamptz, is_dev boolean DEFAULT false);
CREATE TABLE match_questions (match_id uuid, question_id uuid, created_at timestamptz DEFAULT now());
CREATE TABLE markets (code text PRIMARY KEY, name text);
CREATE TABLE season3_survey_responses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, kind text, idea text, created_at timestamptz DEFAULT now(), locale text);
CREATE TABLE game_feedback (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, game text, mode text, rating int, comment text, locale text,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE TABLE pistas_days (day date PRIMARY KEY, number int, content_version bigint, rounds jsonb);
CREATE TABLE ultimo_days (day date PRIMARY KEY, number int, content_version bigint, categories jsonb);
`;

type Sql = ReturnType<typeof postgres>;

describe.skipIf(!ADMIN_URL)('Day Builder: Minuto on real Postgres', () => {
  let admin: Sql;
  let created = false;
  let dbUrl = '';
  let dayBuilder: typeof import('../../src/modules/harness/harness.days.js')['dayBuilder'];
  let mod: typeof import('../../src/modules/harness/harness.days.minuto.js');

  const policy = (key: string, value: unknown) => db.sql`UPDATE harness.policies SET value = ${db.sql.json(value as never)} WHERE key = ${key}`;
  const rounds = () => db.sql<Array<{ number: number; subject_key: string; difficulty: Tier; status: string; note: string | null; used_on: string | null }>>`
    SELECT number, subject_key, difficulty, status, note, used_on::text FROM harness.day_rounds WHERE game = 'minuto' ORDER BY number`;
  /** What the worker saves for a goal that passed every step. */
  const finish = (key: string, goal: InventedGoal, checked: unknown = checkedOf(goal)) =>
    db.sql`UPDATE harness.day_rounds SET status = 'ready', draft = ${db.sql.json({ goal, sources: [] } as never)}, checked = ${db.sql.json(checked as never)},
      localized = ${db.sql.json(localizedOf(goal) as never)}, updated_at = clock_timestamp() WHERE game = 'minuto' AND subject_key = ${key}`;

  /**
   * Runs `work` while another connection holds the switch `key` turned off but not yet committed (an owner's click in
   * flight). Returns whether `work` was seen blocked on that switch's row (a backend waiting on a lock with the switch
   * read FOR SHARE) before the switch committed, and what it returned after.
   */
  async function whileSwitchedOff<T>(key: string, work: () => Promise<T>): Promise<{ waited: boolean; result: T }> {
    const owner = postgres(dbUrl, { max: 1, onnotice: () => {} });
    let running: Promise<T> | null = null;
    let waited = false;
    try {
      await owner.begin(async (tx) => {
        await tx`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = ${key}`;
        running = work();
        running.catch(() => undefined);
        let settled = false;
        running.then(() => { settled = true; }, () => { settled = true; });
        for (let i = 0; i < 100 && !settled && !waited; i++) {
          const blocked = await (admin ?? db.sql)`
            SELECT 1 FROM pg_stat_activity WHERE datname = ${DB_NAME} AND wait_event_type = 'Lock' AND query LIKE '%harness.policies%FOR SHARE%'`;
          waited = blocked.length > 0;
          if (!waited) await new Promise((r) => setTimeout(r, 50));
        }
      });
    } finally {
      await owner.end();
    }
    return { waited, result: await running! };
  }

  // Invented candidates: 12 easy, 12 medium, 8 hard, plus one that is a goal already on a day and one already in the pool.
  const goals: InventedGoal[] = [];
  for (let i = 0; i < 32; i++) goals.push(inventedGoal(100 + i, i < 12 ? 'easy' : i < 24 ? 'medium' : 'hard'));
  const pooled = inventedGoal(900, 'medium');
  const byKey = new Map(goals.map((g) => [keyOf(g), g]));

  beforeAll(async () => {
    // The calendar is the invented 75 days from 2026-09-29: stored through 2026-12-12, twelve days after "today".
    vi.useFakeTimers({ now: new Date('2026-11-30T15:00:00Z'), toFake: ['Date'] });
    if (TARGET!.mode === 'migrated') {
      dbUrl = TARGET!.url;
      admin = postgres(dbUrl, { max: 1, onnotice: () => {} });
      db.sql = postgres(dbUrl, { max: 4, onnotice: () => {} });
      await db.sql`DELETE FROM harness.jobs WHERE day_round_id IN (SELECT id FROM harness.day_rounds WHERE game = 'minuto')`;
      await db.sql`DELETE FROM harness.day_rounds WHERE game = 'minuto'`;
      await db.sql`DELETE FROM harness.minuto_candidates`;
      await db.sql`DELETE FROM minuto_days`;
      await db.sql`DELETE FROM duel_pool WHERE game = 'minuto'`;
    } else {
      admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
      await admin.unsafe(`CREATE DATABASE ${DB_NAME}`);
      created = true;
      const url = new URL(ADMIN_URL!);
      url.pathname = `/${DB_NAME}`;
      dbUrl = url.toString();
      db.sql = postgres(url.toString(), { max: 4, onnotice: () => {}, connection: { check_function_bodies: 'off' } as never });
      await db.sql.unsafe(STUBS);
      const harness = readdirSync(MIGRATIONS_DIR).filter((f) => /^2026(112[5-9]|1130)\d+_harness_.*\.sql$/.test(f)).sort();
      // As the release runner applies them: a file of online DDL (CONCURRENTLY) outside a transaction, one statement at a time.
      const { classifyMigration } = await import('../../scripts/migration-safety.mjs' as string);
      for (const f of [...MINUTO, ...harness, '20261226100000_duel_rounds_from_days.sql']) {
        const body = readFileSync(join(MIGRATIONS_DIR, f), 'utf8');
        const { nonTransactional, statements } = classifyMigration(body) as { nonTransactional: boolean; statements: Array<{ sql: string }> };
        if (nonTransactional) for (const st of statements) await db.sql.unsafe(st.sql);
        else await db.sql.begin((tx) => tx.unsafe(body));
      }
    }
    ({ dayBuilder } = await import('../../src/modules/harness/harness.days.js'));
    mod = await import('../../src/modules/harness/harness.days.minuto.js');
    const { seedDays } = await import('../../src/modules/minuto/minuto.seed.js');
    const { parsePoolFile, writePool } = await import('../../src/modules/duel/duel.seed.js');
    await seedDays(db.sql as never, calendar(), { dryRun: false, allowCorrection: false, allowPoolOverlap: false });
    await writePool(db.sql as never, 'minuto', parsePoolFile('minuto', { game: 'minuto', items: [pooled] }));
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    await db.sql?.end();
    if (created && !process.env.HQ_DAYS_KEEP_DB) await admin?.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME}`).catch(() => undefined);
    await admin?.end();
  });

  it('migration: the candidates are server-only, and storing starts switched off', async () => {
    const [t] = await db.sql`SELECT relrowsecurity FROM pg_class WHERE oid = 'harness.minuto_candidates'::regclass`;
    expect(t!.relrowsecurity).toBe(true);
    const [grants] = await db.sql`SELECT has_table_privilege('anon', 'harness.minuto_candidates', 'SELECT') AS a, has_table_privilege('authenticated', 'harness.minuto_candidates', 'SELECT') AS b`;
    expect(grants).toEqual({ a: false, b: false });
    const policies = await db.sql`SELECT key, value FROM harness.policies WHERE key LIKE 'days.minuto.%' ORDER BY key`;
    expect(Object.fromEntries(policies.map((p) => [p.key, p.value]))).toEqual({
      'days.minuto.ahead': 21, 'days.minuto.max_open_rounds': 40, 'days.minuto.store': false,
    });
    // A candidate whose official minute is not its goal's cannot be stored.
    const g = inventedGoal(1, 'easy');
    await expect(db.sql`INSERT INTO harness.minuto_candidates (key, goal, goal_id, fingerprint, tier, official)
      VALUES (${keyOf(g)}, ${db.sql.json(g as never)}, ${g.id}, ${g.fingerprint}, 'easy', ${db.sql.json({ minute: { base: 1, added: 9 } } as never)})`).rejects.toThrow(/check constraint/);
    // A check that comes out NULL would pass: missing evidence or a missing part of the goal is refused all the same.
    const insert = (goal: unknown, official: unknown) => db.sql`INSERT INTO harness.minuto_candidates (key, goal, goal_id, fingerprint, tier, official)
      VALUES (${keyOf(g)}, ${db.sql.json(goal as never)}, ${g.id}, ${g.fingerprint}, 'easy', ${db.sql.json(official as never)})`;
    const page = 'https://www.uefa.com/uefachampionsleague/match/2000001/';
    await expect(insert(g, {})).rejects.toThrow(/harness_minuto_candidates_official/);
    await expect(insert(g, { minute: g.minute })).rejects.toThrow(/harness_minuto_candidates_official/);
    await expect(insert(g, { minute: { base: g.minute.base }, source: page })).rejects.toThrow(/harness_minuto_candidates_official/);
    const { minute: _m, ...noMinute } = g;
    await expect(insert(noMinute, { minute: g.minute, source: page })).rejects.toThrow(/check constraint/);
    await expect(insert({ ...g, scorer: { photo: null } }, { minute: g.minute, source: page })).rejects.toThrow(/harness_minuto_candidates_goal/);
    await expect(insert({ ...g, id: undefined }, { minute: g.minute, source: page })).rejects.toThrow(/harness_minuto_candidates_goal/);
    // The game check was added NOT VALID and validated in its own migration; statuses and the open-rounds index are as before.
    const checks = await db.sql`SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'harness.day_rounds'::regclass AND conname = 'harness_day_rounds_game'`;
    expect(checks.map((c) => [c.conname, c.convalidated])).toEqual([['harness_day_rounds_game', true]]);
    await expect(db.sql`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, status) VALUES ('minuto', 'easy', 'x goal', 'xgoal', 'pooled')`).rejects.toThrow(/check constraint/);
  });

  it('loads candidates, skipping goals already on a day or in the pool', async () => {
    const onDay = calendar()[3]!.goals[2]! as unknown as InventedGoal;
    const file = { game: 'minuto', items: [...goals, pooled, onDay].map((g) => candidateItem(g)) };
    const { rows } = mod.parseCandidates(file, { minFame: 0 });
    const first = await db.sql.begin((tx) => mod.loadCandidates(tx as never, rows, { write: true }));
    expect({ fresh: first.fresh.length, published: first.published, already: first.already }).toEqual({ fresh: 32, published: 2, already: 0 });
    const again = await db.sql.begin((tx) => mod.loadCandidates(tx as never, rows, { write: true }));
    expect({ fresh: again.fresh.length, already: again.already }).toEqual({ fresh: 0, already: 32 });
  });

  it('orders goals from the candidates, without their minutes, only for the days they can make', async () => {
    const out = await dayBuilder.build('minuto', 'test');
    // 12 days stored after today, 21 wanted: 9 missing, but 12 easy goals make 3 days.
    expect(out).toEqual({ built: [], ordered: 30 });
    const [job] = await db.sql<Array<{ input: { game: string; want: Record<Tier, number>; candidates: Array<{ key: string; tier: Tier; subject: string; line: string }> } }>>`
      SELECT input FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = 'minuto'`;
    expect(job!.input.want).toEqual({ easy: 12, medium: 12, hard: 6 });
    expect(job!.input.candidates).toHaveLength(32);
    // The planner never sees a minute, nor any field of the goal beyond its description.
    expect(JSON.stringify(job!.input)).not.toMatch(/minute|"base"|"added"|fingerprint/);
    expect(job!.input.candidates.every((c) => byKey.has(c.key) && byKey.get(c.key)!.tier === c.tier)).toBe(true);
    // A second call does not order again while the first order is open.
    expect((await dayBuilder.build('minuto', 'test')).ordered).toBe(0);
  });

  it('keeps only goals the job offered, each of its own difficulty (whatever the worker sends)', async () => {
    // The harness starts paused; the worker claims nothing until it is switched on.
    await db.sql`UPDATE harness.settings SET paused = false`;
    // A worker that does not know Minuto (the two-argument claim every older worker makes) is never given its jobs.
    expect(await db.sql`SELECT id FROM harness.claim_job('old-worker', 60)`).toEqual([]);
    const [claimed] = await db.sql<Array<{ id: string; lease_token: string; kind: string }>>`SELECT id, lease_token, kind FROM harness.claim_job('test', 60, ARRAY['pistas', 'ultimo', 'minuto'])`;
    expect(claimed!.kind).toBe('round_plan');
    const easy = goals.filter((g) => g.tier === 'easy');
    // Refused on their own (in one call with the valid goals, which duplicate of a key is kept would be up to Postgres).
    const refused = [
      { subject: 'A footballer', subject_key: 'arlanmoss', difficulty: 'easy', hint: 'an old worker would name a footballer' },
      { subject: 'wrong tier', subject_key: keyOf(easy[0]!), difficulty: 'hard', hint: '' },
    ];
    const [{ n: none }] = await db.sql<Array<{ n: number }>>`SELECT harness.rounds_planned(${claimed!.id}, ${claimed!.lease_token}, ${db.sql.json(refused as never)}, 'day-builder') AS n`;
    expect(none).toBe(0);
    const plan = goals.map((g) => ({ subject: g.scorer.name.en, subject_key: keyOf(g), difficulty: g.tier, hint: '' }));
    const save = async () => (await db.sql<Array<{ n: number }>>`SELECT harness.rounds_planned(${claimed!.id}, ${claimed!.lease_token}, ${db.sql.json(plan as never)}, 'day-builder') AS n`)[0]!.n;
    // The open-round limit as it is when the rows are saved, not when the order was made: lowered to 5, five are saved.
    await policy('days.minuto.max_open_rounds', 5);
    expect(await save()).toBe(5);
    expect(await save()).toBe(0);
    await policy('days.minuto.max_open_rounds', 40);
    // The same job run again saves the rest of what it was asked for: 12 easy, 12 medium and 6 hard in all. The
    // footballer and the wrong difficulty are not saved.
    const n = 5 + (await save());
    expect(n).toBe(30);
    await db.sql`SELECT harness.finish_job(${claimed!.id}, ${claimed!.lease_token}, 'done', ${db.sql.json({ saved: n } as never)}, NULL)`;
    const saved = await rounds();
    expect(saved.some((r) => r.subject_key === 'arlanmoss')).toBe(false);
    expect(saved.filter((r) => r.difficulty === 'easy')).toHaveLength(12);
  });

  it('builds days of 4 easy, 4 medium and 2 hard through the seed, and drops what cannot be stored', async () => {
    const planned = await rounds();
    for (const r of planned) await finish(r.subject_key, byKey.get(r.subject_key)!);
    // One round whose checked minute is not its candidate's; one whose goal was put in the pool meanwhile.
    const [tamper, taken] = planned.filter((r) => r.difficulty === 'medium').slice(-2);
    const tg = byKey.get(tamper!.subject_key)!;
    await finish(tamper!.subject_key, tg, checkedOf({ ...tg, minute: { base: tg.minute.base === 1 ? 2 : 1, added: 0 } }));
    const { parsePoolFile, writePool } = await import('../../src/modules/duel/duel.seed.js');
    await writePool(db.sql as never, 'minuto', parsePoolFile('minuto', { game: 'minuto', items: [byKey.get(taken!.subject_key)!] }));

    // Storing is off: nothing is built.
    expect((await dayBuilder.build('minuto', 'test')).built).toEqual([]);
    await policy('days.minuto.store', true);
    // The owner turns storing off while a build is starting: the build waits for the switch, then stores nothing.
    const racing = await whileSwitchedOff('days.minuto.store', () => dayBuilder.build('minuto', 'test'));
    expect(racing.waited).toBe(true);
    expect(racing.result.built).toEqual([]);
    expect(await db.sql`SELECT day FROM minuto_days WHERE day > '2026-12-12'`).toEqual([]);
    await policy('days.minuto.store', true);
    const out = await dayBuilder.build('minuto', 'test');
    // 12 easy, 10 usable medium, 6 hard: two days (medium runs out for the third).
    expect(out.built).toEqual(['2026-12-13', '2026-12-14']);
    const after = await rounds();
    expect(after.find((r) => r.subject_key === tamper!.subject_key)).toMatchObject({ status: 'dropped', note: 'could not be stored: the checked minute is not the candidate\'s' });
    expect(after.find((r) => r.subject_key === taken!.subject_key)).toMatchObject({ status: 'dropped', note: 'this goal was already used' });
    expect(after.filter((r) => r.status === 'used')).toHaveLength(20);

    const days = await db.sql<Array<{ day: string; goals: InventedGoal[] }>>`SELECT day::text, goals FROM minuto_days WHERE day > '2026-12-12' ORDER BY day`;
    expect(days.map((d) => d.goals.map((g) => g.tier))).toEqual([0, 1].map(() => ['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard']));
    // The stored goal is the candidate (its minute) with the added names.
    const stored = days[0]!.goals[0]!;
    expect(stored.minute).toEqual(byKey.get(keyOf(stored))!.minute);
    expect((stored.scorer.name as Record<string, string>).ru).toBe(inLetters(`${stored.scorer.name.en} ru`, 'ru'));
    const ledger = await db.sql`SELECT count(*)::int AS n FROM minuto_content_ledger WHERE side = 'day' AND day > '2026-12-12'`;
    expect(ledger[0]!.n).toBe(20);
  });

  it('orders only what the days can still use', async () => {
    // Left ready: 4 easy, 2 medium, 2 hard. No further day can be made without more medium goals, and only the last two
    // hard candidates are left: they were ordered (for the days) and that order is open.
    expect((await dayBuilder.build('minuto', 'test')).ordered).toBe(0);
    const open = await db.sql`SELECT input->'want' AS want FROM harness.jobs WHERE kind = 'round_plan' AND status IN ('queued', 'running')`;
    expect(open.map((j) => j.want)).toEqual([{ easy: 0, medium: 0, hard: 2 }]);
    // Nothing was moved into the duel pool: it holds only what the seeds put there.
    const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM duel_pool WHERE game = 'minuto'`;
    expect(n).toBe(2);
  });

  it('shows the owner where Minuto stands and what each goal round is', async () => {
    // An easy candidate loaded and then published by a seed (here the pool's) is not one to choose from: it is counted
    // nowhere, and easy has run out.
    const late = inventedGoal(960, 'easy');
    const { rows } = mod.parseCandidates({ game: 'minuto', items: [candidateItem(late)] }, { minFame: 0 });
    await db.sql.begin((tx) => mod.loadCandidates(tx as never, rows, { write: true }));
    expect((await mod.candidatesLeft(db.sql as never)).easy).toBe(1);
    const { parsePoolFile, writePool } = await import('../../src/modules/duel/duel.seed.js');
    await writePool(db.sql as never, 'minuto', parsePoolFile('minuto', { game: 'minuto', items: [late] }));
    expect((await mod.candidatesLeft(db.sql as never)).easy).toBe(0);
    const { games } = await dayBuilder.status();
    const minuto = games.find((g) => g.game === 'minuto')!;
    expect(minuto).toMatchObject({ label: 'Minuto', unit: 'goal', storing: true, perDay: { easy: 4, medium: 4, hard: 2 } });
    expect(minuto).not.toHaveProperty('pool');
    expect(minuto.candidatesLeft).toEqual({ easy: 0, medium: 0, hard: 2 });
    expect(minuto.substitute).toBe(true);
    expect(minuto.planning).toBe(true);
    const { items } = await dayBuilder.rounds('minuto');
    // Used rounds are no longer listed; ready ones come first, then dropped ones, with the goal they were about.
    expect(items.map((i) => i.status)).toEqual([...Array(8).fill('ready'), 'dropped', 'dropped']);
    const dropped = items.find((i) => i.note === 'this goal was already used')!;
    expect(dropped.goal).toMatchObject({ match: expect.stringMatching(/^Club \w+ 2–1 Club \w+$/), scoreAfter: '1–0', minute: expect.stringMatching(/^\d+(\+\d+)?'$/) });
    expect(dropped.goal!.official?.minute).toBe(dropped.goal!.minute);
  });

  it('offers a goal released for clashing again, and plans it again, unlike one refused', async () => {
    // The open order holds the last two hard candidates. One of them had a round released (it only clashed).
    const [job] = await db.sql<Array<{ id: string; input: { candidates: Array<{ key: string; tier: Tier }> } }>>`
      SELECT id, input FROM harness.jobs WHERE kind = 'round_plan' AND status = 'queued'`;
    const key = job!.input.candidates.find((c) => c.tier === 'hard')!.key;
    await db.sql`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, status, note)
      VALUES ('minuto', 'hard', 'released goal', ${key}, 'dropped', ${`${mod.RELEASED}it shares a match or a scorer with the other goals waiting`})`;
    // Released, with nothing it clashes with on its way: counted and offered again, the same way.
    expect((await mod.candidatesLeft(db.sql as never)).hard).toBe(2);
    expect((await mod.planCandidates(db.sql as never, { easy: 0, medium: 0, hard: 2 })).hard.map((c) => c.key)).toContain(key);
    // While a goal by the same scorer is on its way: neither counted nor offered.
    const releasedGoal = byKey.get(key)!;
    // Goal i of the candidates is inventedGoal(100 + i): its scorer is number 100 + i.
    const twin = inventedGoal(985, 'medium', { scorer: 100 + goals.indexOf(releasedGoal) });
    expect(twin.scorer.name.en).toBe(releasedGoal.scorer.name.en);
    const { rows: twinRows } = mod.parseCandidates({ game: 'minuto', items: [candidateItem(twin)] }, { minFame: 0 });
    await db.sql.begin((tx) => mod.loadCandidates(tx as never, twinRows, { write: true }));
    await db.sql`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, status) VALUES ('minuto', 'medium', 'twin', ${keyOf(twin)}, 'planned')`;
    expect((await mod.candidatesLeft(db.sql as never)).hard).toBe(1);
    expect((await mod.planCandidates(db.sql as never, { easy: 0, medium: 0, hard: 2 })).hard.map((c) => c.key)).not.toContain(key);
    await db.sql`DELETE FROM harness.day_rounds WHERE game = 'minuto' AND subject_key = ${keyOf(twin)}`;
    await db.sql`DELETE FROM harness.minuto_candidates WHERE key = ${keyOf(twin)}`;
    // The rounds' own step jobs (never worked in this test) are set aside so the order is the job claimed.
    await db.sql`UPDATE harness.jobs SET status = 'cancelled' WHERE status = 'queued' AND id <> ${job!.id}`;
    const [claimed] = await db.sql<Array<{ id: string; lease_token: string }>>`SELECT id, lease_token FROM harness.claim_job('test', 60, ARRAY['minuto'])`;
    expect(claimed!.id).toBe(job!.id);
    const plan = [{ subject: 'released goal', subject_key: key, difficulty: 'hard', hint: '' }];
    const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT harness.rounds_planned(${claimed!.id}, ${claimed!.lease_token}, ${db.sql.json(plan as never)}, 'day-builder') AS n`;
    expect(n).toBe(1);
    expect((await rounds()).find((r) => r.subject_key === key)).toMatchObject({ status: 'planned', note: null });
    // A goal dropped with a verdict (any other note) stays taken.
    await db.sql`UPDATE harness.day_rounds SET status = 'dropped', note = 'the official minute is not ours' WHERE game = 'minuto' AND subject_key = ${key}`;
    expect((await mod.candidatesLeft(db.sql as never)).hard).toBe(1);
    expect((await mod.planCandidates(db.sql as never, { easy: 0, medium: 0, hard: 2 })).hard.map((c) => c.key)).not.toContain(key);
  });

  it('when clashes block every day, waits and says so; a person releases a chosen goal, once, and only a blocking one', async () => {
    // Ready now: 4 easy, 2 medium, 2 hard. Two more medium goals arrive, each by the scorer of one hard goal: every day
    // would need all four medium and both hard goals, so no day exists although every difficulty has enough.
    const ready = await db.sql<Array<{ id: string; subject_key: string; difficulty: Tier }>>`
      SELECT id, subject_key, difficulty FROM harness.day_rounds WHERE game = 'minuto' AND status = 'ready' ORDER BY number`;
    const hard = ready.filter((r) => r.difficulty === 'hard').map((r) => byKey.get(r.subject_key)!);
    expect(hard).toHaveLength(2);
    const twins = hard.map((h, k) => inventedGoal(990 + k, 'medium', { scorer: 100 + goals.indexOf(h) }));
    const { rows: twinRows } = mod.parseCandidates({ game: 'minuto', items: twins.map((g) => candidateItem(g)) }, { minFame: 0 });
    await db.sql.begin((tx) => mod.loadCandidates(tx as never, twinRows, { write: true }));
    for (const g of twins) {
      await db.sql`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key) VALUES ('minuto', 'medium', ${g.scorer.name.en}, ${keyOf(g)})`;
      await finish(keyOf(g), g);
    }
    const droppedBefore = (await rounds()).filter((r) => r.status === 'dropped').length;
    const builtBefore = await db.sql`SELECT count(*)::int AS n FROM minuto_days`;
    // The build stores nothing and drops nothing: it waits, and says so once a day.
    expect((await dayBuilder.build('minuto', 'test')).built).toEqual([]);
    expect((await dayBuilder.build('minuto', 'test')).built).toEqual([]);
    expect((await rounds()).filter((r) => r.status === 'dropped')).toHaveLength(droppedBefore);
    expect(await db.sql`SELECT count(*)::int AS n FROM minuto_days`).toEqual(builtBefore);
    const warned = await db.sql`SELECT message FROM harness.events WHERE type = 'day_build' AND message LIKE 'Minuto: no day can be built%'`;
    expect(warned).toHaveLength(1);
    // No release happens by itself anywhere: no round carries a released note but the one planted in the test above.
    expect((await rounds()).filter((r) => r.note?.startsWith(mod.RELEASED))).toEqual([]);
    // The CMS shows the block: the four clashing goals, each with what it clashes with.
    const blocked = (await dayBuilder.status()).games.find((g) => g.game === 'minuto')!.blocked!;
    expect(blocked.map((b) => b.difficulty).sort()).toEqual(['hard', 'hard', 'medium', 'medium']);
    expect(blocked.every((b) => b.clashesWith.length === 1)).toBe(true);
    // The status is cheap to ask for: asked again with the queue unchanged, the search does not run again.
    const searches = mod.blockSearches.count;
    await dayBuilder.status();
    expect(mod.blockSearches.count).toBe(searches);
    // Only a goal that blocks can be released, and only as the person saw it (its version).
    const easyReady = ready.find((r) => r.difficulty === 'easy')!;
    const [easyVersion] = await db.sql<Array<{ v: string }>>`SELECT md5(id::text || '|' || coalesce(plan_job_id::text, '') || '|' || updated_at::text) AS v FROM harness.day_rounds WHERE id = ${easyReady.id}`;
    await expect(dayBuilder.releaseRound('minuto', easyReady.id, easyVersion!.v, 'Tester')).rejects.toThrow('does not block a day');
    const chosen = blocked.find((b) => b.difficulty === 'medium')!;
    await expect(dayBuilder.releaseRound('minuto', chosen.id, 'f'.repeat(32), 'Tester')).rejects.toThrow('changed since you saw it');
    // One snapshot: while a worker's step on another ready round is in flight (its row locked), the release waits for it.
    const other = blocked.find((b) => b.id !== chosen.id)!;
    const worker = postgres(dbUrl, { max: 1, onnotice: () => {} });
    let waited = false;
    let result: unknown;
    try {
      await worker.begin(async (wtx) => {
        await wtx`UPDATE harness.day_rounds SET updated_at = updated_at WHERE id = ${other.id}`;
        const releasing = dayBuilder.releaseRound('minuto', chosen.id, chosen.version, 'Tester');
        releasing.catch(() => undefined);
        for (let i = 0; i < 100 && !waited; i++) {
          waited = (await admin`SELECT 1 FROM pg_stat_activity WHERE datname = ${DB_NAME} AND wait_event_type = 'Lock' AND query LIKE '%FOR SHARE%'`).length > 0;
          if (!waited) await new Promise((r) => setTimeout(r, 50));
        }
        result = releasing;
      });
    } finally {
      await worker.end();
    }
    expect(waited).toBe(true);
    expect(await result).toEqual({ released: true, number: chosen.number });
    // Again (a second click, the same request): nothing more happens.
    expect(await dayBuilder.releaseRound('minuto', chosen.id, chosen.version, 'Tester')).toEqual({ released: false, number: chosen.number });
    const after = (await rounds()).find((r) => r.number === chosen.number)!;
    expect(after.status).toBe('dropped');
    expect(after.note).toMatch(/^released: by Tester, because it shared a match or a scorer/);
    expect(await db.sql`SELECT message FROM harness.events WHERE message LIKE ${`Minuto: round ${chosen.number} released by Tester%`}`).toHaveLength(1);
    // Three medium goals ready now: too few for a day, so not blocked any more; the release is listed, to be undone.
    const afterRelease = (await dayBuilder.status()).games.find((g) => g.game === 'minuto')!;
    expect(afterRelease.blocked).toBeNull();
    const listed = afterRelease.released!.find((r) => r.id === chosen.id)!;
    expect(listed.note).toMatch(/^released: by Tester/);
    // Undo: stale refused; with the version seen, the goal is ready again (as it was); again, nothing more happens.
    await expect(dayBuilder.restoreRound('minuto', chosen.id, chosen.version, 'Tester')).rejects.toThrow('changed since you saw it');
    expect(await dayBuilder.restoreRound('minuto', chosen.id, listed.version, 'Tester')).toEqual({ restored: true, number: chosen.number });
    expect(await dayBuilder.restoreRound('minuto', chosen.id, listed.version, 'Tester')).toEqual({ restored: false, number: chosen.number });
    expect((await rounds()).find((r) => r.number === chosen.number)).toMatchObject({ status: 'ready', note: 'put back by Tester' });
    expect(await db.sql`SELECT message FROM harness.events WHERE message LIKE ${`Minuto: round ${chosen.number} put back by Tester%`}`).toHaveLength(1);
    // Blocked again, and a goal not released by a person cannot be "put back".
    const again = (await dayBuilder.status()).games.find((g) => g.game === 'minuto')!.blocked!;
    expect(again.length).toBeGreaterThan(0);
    await expect(dayBuilder.restoreRound('minuto', easyReady.id, easyVersion!.v, 'Tester')).rejects.toThrow('Only a goal a person released');
    // A request replayed after the round was planned again (same id, a new plan) is refused.
    const second = again.find((b) => b.difficulty === 'medium')!;
    expect((await dayBuilder.releaseRound('minuto', second.id, second.version, 'Tester')).released).toBe(true);
    await db.sql`UPDATE harness.day_rounds SET status = 'ready', note = NULL, plan_job_id = gen_random_uuid(), updated_at = clock_timestamp() WHERE id = ${second.id}`;
    await expect(dayBuilder.releaseRound('minuto', second.id, second.version, 'Tester')).rejects.toThrow('changed since you saw it');
    await expect(dayBuilder.releaseRound('pistas', chosen.id, chosen.version, 'Tester')).rejects.toThrow('Only a Minuto goal');
  });

  it('releases from a proof worked out first and checked again under the locks; waits for the lease sweep; lists every release; sees publications', async () => {
    const minuto = async () => (await dayBuilder.status()).games.find((g) => g.game === 'minuto')!;
    const blocked = (await minuto()).blocked!;
    expect(blocked.length).toBeGreaterThan(1);
    const [first, second] = blocked as [typeof blocked[number], typeof blocked[number]];
    const other = postgres(dbUrl, { max: 1, onnotice: () => {} });
    const waitFor = async (pattern: string) => {
      for (let i = 0; i < 100; i++) {
        if ((await admin`SELECT 1 FROM pg_stat_activity WHERE datname = ${DB_NAME} AND wait_event_type = 'Lock' AND query LIKE ${pattern}`).length) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };
    try {
      // The queue changes while the release waits for its locks (a worker finishes a step on another ready round): the
      // proof no longer matches, so nothing is released.
      let changed: Promise<unknown> | null = null;
      await other.begin(async (wtx) => {
        await wtx`UPDATE harness.day_rounds SET updated_at = clock_timestamp() WHERE id = ${second.id}`;
        changed = dayBuilder.releaseRound('minuto', first.id, first.version, 'Tester');
        changed.catch(() => undefined);
        expect(await waitFor('%FOR SHARE%')).toBe(true);
      });
      await expect(changed!).rejects.toThrow('changed while this was being checked');
      expect((await rounds()).find((r) => r.number === first.number)!.status).toBe('ready');
      // The lease sweep holds its lock: the release waits for it, then goes ahead.
      const fresh = (await minuto()).blocked!.find((b) => b.id === first.id)!;
      let released: Promise<unknown> | null = null;
      await other.begin(async (wtx) => {
        await wtx`SELECT pg_advisory_xact_lock(hashtext('harness.release_expired_leases'))`;
        released = dayBuilder.releaseRound('minuto', fresh.id, fresh.version, 'Tester');
        released.catch(() => undefined);
        expect(await waitFor('%release_expired_leases%')).toBe(true);
      });
      expect(await released).toEqual({ released: true, number: first.number });
    } finally {
      await other.end();
    }
    // Every release of the last seven days is listed (no cut at 20), each with its version.
    for (let k = 0; k < 21; k++) {
      await db.sql`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, status, note)
        VALUES ('minuto', 'easy', ${`old release ${k}`}, ${`oldrelease${k}`}, 'dropped', ${`released: by Tester, because of a clash ${k}`})`;
    }
    const listed = (await minuto()).released!;
    expect(listed.length).toBeGreaterThanOrEqual(22);
    expect(listed.every((r) => /^[a-f0-9]{32}$/.test(r.version))).toBe(true);
    // Put the first one back, so the queue is blocked again; then a seed publishes a blocking goal: the status sees it
    // at once (the cached answer is for the state before), although no round changed.
    const back = listed.find((r) => r.id === first.id)!;
    expect((await dayBuilder.restoreRound('minuto', back.id, back.version, 'Tester')).restored).toBe(true);
    const before = (await minuto()).blocked;
    expect(before?.length).toBeGreaterThan(0);
    const searches = mod.blockSearches.count;
    const medium = before!.find((b) => b.difficulty === 'medium')!;
    const goal = (await db.sql<Array<{ goal: InventedGoal }>>`SELECT c.goal FROM harness.minuto_candidates c JOIN harness.day_rounds r ON r.subject_key = c.key WHERE r.id = ${medium.id}`)[0]!.goal;
    const { parsePoolFile, writePool } = await import('../../src/modules/duel/duel.seed.js');
    await writePool(db.sql as never, 'minuto', parsePoolFile('minuto', { game: 'minuto', items: [goal] }));
    const after = (await minuto()).blocked;
    expect(mod.blockSearches.count).toBe(searches + 1);
    expect(after?.some((b) => b.id === medium.id) ?? false).toBe(false);
  }, 30_000);

  it('stores a planned day only for the state it was planned from; reads publication only for the ready goals, the same way', async () => {
    // A clean, buildable queue: 4 easy, 4 medium, 2 hard ready (days stored so far stay).
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = 'minuto'`;
    await db.sql`DELETE FROM harness.day_rounds WHERE game = 'minuto'`;
    await db.sql`DELETE FROM harness.minuto_candidates`;
    await policy('days.minuto.store', true);
    const fresh = [...Array.from({ length: 4 }, (_, k) => inventedGoal(9700 + k, 'easy')), ...Array.from({ length: 4 }, (_, k) => inventedGoal(9710 + k, 'medium')),
      ...Array.from({ length: 2 }, (_, k) => inventedGoal(9720 + k, 'hard'))];
    const { rows: freshRows } = mod.parseCandidates({ game: 'minuto', items: fresh.map((g) => candidateItem(g)) }, { minFame: 0 });
    await db.sql.begin((tx) => mod.loadCandidates(tx as never, freshRows, { write: true }));
    for (const g of fresh) {
      await db.sql`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key) VALUES ('minuto', ${g.tier}, ${g.scorer.name.en}, ${keyOf(g)})`;
      await finish(keyOf(g), g);
    }
    // publishedAmong gives the same answer as publishedGoals for the goals asked about, including a pool row whose
    // fingerprint column differs from its payload, and a malformed stored payload that names a goal.
    const [a, b] = fresh as [InventedGoal, InventedGoal];
    await db.sql`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('minuto', 'g20190101-abcabcabca', 'easy', 'notthesamefp00000', ${db.sql.json({ ...a, id: 'g20190101-abcabcabca' } as never)})`;
    await db.sql`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('minuto', ${b.id}, 'easy', 'otherfp000000000', ${db.sql.json({ id: b.id, broken: true } as never)})`;
    const goalsAsked = fresh.map((g) => ({ id: g.id, fingerprint: g.fingerprint }));
    const scoped = await mod.publishedAmong(db.sql as never, goalsAsked);
    const full = await mod.publishedGoals(db.sql as never);
    for (const x of goalsAsked) {
      expect([x.id, scoped.ids.has(x.id) || scoped.prints.has(x.fingerprint)]).toEqual([x.id, full.ids.has(x.id) || full.prints.has(x.fingerprint)]);
    }
    expect(scoped.prints.has(a.fingerprint)).toBe(true);
    expect(scoped.ids.has(b.id) || scoped.prints.has(b.fingerprint)).toBe(false);
    await db.sql`DELETE FROM duel_pool WHERE game = 'minuto' AND item_id IN ('g20190101-abcabcabca', ${b.id})`;
    // A plan worked out outside the transaction (a whole day) is not stored once a ready round changed in between.
    const substitute = await (await import('../../src/modules/harness/harness.days.js')).easyRanOut(db.sql as never);
    const plan = await mod.planMinutoDay(db.sql as never, substitute);
    expect(plan.pickIds).toHaveLength(10);
    await db.sql`UPDATE harness.day_rounds SET updated_at = clock_timestamp() WHERE game = 'minuto' AND subject_key = ${keyOf(fresh[0]!)}`;
    const daysBefore = await db.sql`SELECT count(*)::int AS n FROM minuto_days`;
    const stored = await db.sql.begin(async (tx) => {
      const ready = await tx<Array<{ id: string; number: number; difficulty: Tier; subject_key: string; checked: unknown; localized: unknown; version: string }>>`
        SELECT id, number, difficulty, subject_key, checked, localized, md5(id::text || '|' || coalesce(plan_job_id::text, '') || '|' || updated_at::text) AS version
          FROM harness.day_rounds WHERE game = 'minuto' AND status = 'ready' ORDER BY updated_at, number`;
      return mod.minutoDay(tx as never, ready as never, async () => undefined, async () => { throw new Error('nothing may be stored'); }, { substitute, plan });
    });
    // Nothing stored; the build plans again at once from the state as it is now.
    expect(stored).toBe('replan');
    expect(await db.sql`SELECT count(*)::int AS n FROM minuto_days`).toEqual(daysBefore);
    // The build itself: a ready round changes after it planned, while it waits for the build lock. The same call plans
    // again and stores the day.
    const holder = postgres(dbUrl, { max: 1, onnotice: () => {} });
    let building: Promise<{ built: string[] }> | null = null;
    try {
      await holder.begin(async (htx) => {
        await htx`SELECT pg_advisory_xact_lock(hashtext('harness_day_build'), hashtext('minuto'))`;
        building = dayBuilder.build('minuto', 'test');
        building.catch(() => undefined);
        let waiting = false;
        for (let i = 0; i < 100 && !waiting; i++) {
          waiting = (await admin`SELECT 1 FROM pg_stat_activity WHERE datname = ${DB_NAME} AND wait_event_type = 'Lock' AND query LIKE '%harness_day_build%'`).length > 0;
          if (!waiting) await new Promise((r) => setTimeout(r, 50));
        }
        expect(waiting).toBe(true);
        await htx`UPDATE harness.day_rounds SET updated_at = clock_timestamp() WHERE game = 'minuto' AND subject_key = ${keyOf(fresh[1]!)}`;
      });
    } finally {
      await holder.end();
    }
    expect((await building!).built).toHaveLength(1);
  }, 30_000);

  it('a goal held back for a broken word stops no day', async () => {
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = 'minuto'`;
    await db.sql`DELETE FROM harness.day_rounds WHERE game = 'minuto'`;
    await db.sql`DELETE FROM harness.minuto_candidates`;
    await policy('days.minuto.store', true);
    const goals = [...Array.from({ length: 5 }, (_, k) => inventedGoal(9880 + k, 'easy')), ...Array.from({ length: 4 }, (_, k) => inventedGoal(9890 + k, 'medium')),
      ...Array.from({ length: 2 }, (_, k) => inventedGoal(9896 + k, 'hard'))];
    const { rows } = mod.parseCandidates({ game: 'minuto', items: goals.map((g) => candidateItem(g)) }, { minFame: 0 });
    await db.sql.begin((tx) => mod.loadCandidates(tx as never, rows, { write: true }));
    for (const g of goals) {
      await db.sql`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key) VALUES ('minuto', ${g.tier}, ${g.scorer.name.en}, ${keyOf(g)})`;
      await finish(keyOf(g), g);
    }
    // A Latin letter inside a Russian word.
    await db.sql`UPDATE harness.day_rounds SET localized = jsonb_set(localized, '{home,ru}', ${db.sql.json('Лун\u0061рск')}) WHERE game = 'minuto' AND subject_key = ${keyOf(goals[0]!)}`;
    const { built } = await dayBuilder.build('minuto', 'test');
    expect(built).toHaveLength(1);
    const [held] = await db.sql<Array<{ status: string; note: string | null }>>`SELECT status, note FROM harness.day_rounds WHERE game = 'minuto' AND subject_key = ${keyOf(goals[0]!)}`;
    expect(held).toMatchObject({ status: 'ready', note: expect.stringContaining('not a word of the language') });
    // No day can take it, so it is no easy goal on its way; allowed or corrected it is one again, whatever its note still says.
    const now = async () => { const i = await mod.minutoInventory(db.sql as never); return [i.open.easy, i.held.easy]; };
    expect(await now()).toEqual([0, 1]);
    await db.sql`UPDATE harness.day_rounds SET localized = jsonb_set(localized, '{home,ru}', ${db.sql.json('Лунарск')}) WHERE game = 'minuto' AND subject_key = ${keyOf(goals[0]!)}`;
    expect(await now()).toEqual([1, 0]);
  }, 30_000);

  it('plans again after dropping a round under the lock, so a stale substitution decision never costs a day', async () => {
    // A clean Minuto queue (days stored so far stay).
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = 'minuto'`;
    await db.sql`DELETE FROM harness.day_rounds WHERE game = 'minuto'`;
    await db.sql`DELETE FROM harness.minuto_candidates`;
    await policy('days.minuto.store', true);
    // Easy: six ready goals by three scorers, and two by a fourth scorer P whose rounds were released (they clashed with
    // a ready medium goal by P). That medium goal is published meanwhile (a seed put it in the pool). Medium: 8 more;
    // hard: 4. While the published medium counts as on its way, P's easy goals are not "left", so easy looks run out.
    const P = 9950;
    const easyReady = Array.from({ length: 6 }, (_, k) => inventedGoal(9800 + k, 'easy', { scorer: 9960 + (k % 3) }));
    const easyP = [inventedGoal(9810, 'easy', { scorer: P }), inventedGoal(9811, 'easy', { scorer: P })];
    const mediumP = inventedGoal(9812, 'medium', { scorer: P });
    const mediums = Array.from({ length: 8 }, (_, k) => inventedGoal(9820 + k, 'medium'));
    const hards = Array.from({ length: 4 }, (_, k) => inventedGoal(9840 + k, 'hard'));
    const all = [...easyReady, ...easyP, mediumP, ...mediums, ...hards];
    const { rows } = mod.parseCandidates({ game: 'minuto', items: all.map((g) => candidateItem(g)) }, { minFame: 0 });
    await db.sql.begin((tx) => mod.loadCandidates(tx as never, rows, { write: true }));
    for (const g of [...easyReady, mediumP, ...mediums, ...hards]) {
      await db.sql`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key) VALUES ('minuto', ${g.tier}, ${g.scorer.name.en}, ${keyOf(g)})`;
      await finish(keyOf(g), g);
    }
    for (const g of easyP) {
      await db.sql`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, status, note)
        VALUES ('minuto', 'easy', ${g.scorer.name.en}, ${keyOf(g)}, 'dropped', 'released: by Tester, because it shared a scorer')`;
    }
    const { parsePoolFile, writePool } = await import('../../src/modules/duel/duel.seed.js');
    await writePool(db.sql as never, 'minuto', parsePoolFile('minuto', { game: 'minuto', items: [mediumP] }));
    const before = (await db.sql<Array<{ day: string }>>`SELECT max(day)::text AS day FROM minuto_days`)[0]!.day;
    // The build drops the published medium under its lock, plans again (easy has not run out after all), stores no day
    // with a medium goal in an easy place, and orders P's easy goals.
    const first = await dayBuilder.build('minuto', 'test');
    expect(first.built).toEqual([]);
    expect((await rounds()).find((r) => r.subject_key === keyOf(mediumP))).toMatchObject({ status: 'dropped' });
    expect(await db.sql`SELECT day FROM minuto_days WHERE day > ${before}`).toEqual([]);
    // P's two easy goals come through the pipeline (planned again, then ready): two normal 4/4/2 days are built.
    for (const g of easyP) {
      await db.sql`UPDATE harness.day_rounds SET status = 'planned', note = NULL WHERE game = 'minuto' AND subject_key = ${keyOf(g)}`;
      await finish(keyOf(g), g);
    }
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = 'minuto'`;
    const second = await dayBuilder.build('minuto', 'test');
    expect(second.built).toHaveLength(2);
    const days = await db.sql<Array<{ goals: InventedGoal[] }>>`SELECT goals FROM minuto_days WHERE day > ${before} ORDER BY day`;
    expect(days.map((d) => d.goals.map((g) => g.tier))).toEqual([0, 1].map(() => ['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard']));
    expect(await db.sql`SELECT message FROM harness.events WHERE message LIKE '%easy ran out%' AND created_at > now() - interval '1 minute'`).toEqual([]);
  });
});
