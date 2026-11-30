import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { calendar } from '../minuto/fixtures.js';
import { candidateItem, checkedOf, inventedGoal, keyOf, localizedOf, type InventedGoal, type Tier } from './minuto-hq.fixtures.js';

/**
 * The Day Builder for Minuto on real Postgres: the HQ migrations and Minuto's, invented goals only. Opt-in, and only
 * against a throwaway local server (it creates and drops its own database):
 *   HQ_DAYS_TEST_DB_URL=postgresql://postgres@127.0.0.1:5432/postgres npx vitest run tests/hq/harness.days.minuto.integration.test.ts
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/core/logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const ADMIN_URL = process.env.HQ_DAYS_TEST_DB_URL;
if (ADMIN_URL && !/^postgresql:\/\/[^@]+@(127\.0\.0\.1|localhost):\d+\/postgres$/.test(ADMIN_URL)) throw new Error('A local throwaway server is required');
const DB_NAME = 'quizball_hqdays_test';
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
  let dayBuilder: typeof import('../../src/modules/harness/harness.days.js')['dayBuilder'];
  let mod: typeof import('../../src/modules/harness/harness.days.minuto.js');

  const policy = (key: string, value: unknown) => db.sql`UPDATE harness.policies SET value = ${db.sql.json(value as never)} WHERE key = ${key}`;
  const rounds = () => db.sql<Array<{ number: number; subject_key: string; difficulty: Tier; status: string; note: string | null; used_on: string | null }>>`
    SELECT number, subject_key, difficulty, status, note, used_on::text FROM harness.day_rounds WHERE game = 'minuto' ORDER BY number`;
  /** What the worker saves for a goal that passed every step. */
  const finish = (key: string, goal: InventedGoal, checked: unknown = checkedOf(goal)) =>
    db.sql`UPDATE harness.day_rounds SET status = 'ready', draft = ${db.sql.json({ goal, sources: [] } as never)}, checked = ${db.sql.json(checked as never)},
      localized = ${db.sql.json(localizedOf(goal) as never)}, updated_at = clock_timestamp() WHERE game = 'minuto' AND subject_key = ${key}`;

  // Invented candidates: 12 easy, 12 medium, 8 hard, plus one that is a goal already on a day and one already in the pool.
  const goals: InventedGoal[] = [];
  for (let i = 0; i < 32; i++) goals.push(inventedGoal(100 + i, i < 12 ? 'easy' : i < 24 ? 'medium' : 'hard'));
  const pooled = inventedGoal(900, 'medium');
  const byKey = new Map(goals.map((g) => [keyOf(g), g]));

  beforeAll(async () => {
    // The calendar is the invented 75 days from 2026-09-29: stored through 2026-12-12, twelve days after "today".
    vi.useFakeTimers({ now: new Date('2026-11-30T15:00:00Z'), toFake: ['Date'] });
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB_NAME}`;
    db.sql = postgres(url.toString(), { max: 4, onnotice: () => {}, connection: { check_function_bodies: 'off' } as never });
    await db.sql.unsafe(STUBS);
    const harness = readdirSync(MIGRATIONS_DIR).filter((f) => /^2026(112[5-9]|1130)\d+_harness_.*\.sql$/.test(f)).sort();
    for (const f of [...MINUTO, ...harness]) await db.sql.begin((tx) => tx.unsafe(readFileSync(join(MIGRATIONS_DIR, f), 'utf8')));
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
    if (!process.env.HQ_DAYS_KEEP_DB) await admin?.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME}`).catch(() => undefined);
    await admin?.end();
  });

  it('migration: the candidates are server-only, Minuto rounds can be pooled, and everything starts switched off', async () => {
    const [t] = await db.sql`SELECT relrowsecurity FROM pg_class WHERE oid = 'harness.minuto_candidates'::regclass`;
    expect(t!.relrowsecurity).toBe(true);
    const [grants] = await db.sql`SELECT has_table_privilege('anon', 'harness.minuto_candidates', 'SELECT') AS a, has_table_privilege('authenticated', 'harness.minuto_candidates', 'SELECT') AS b`;
    expect(grants).toEqual({ a: false, b: false });
    const policies = await db.sql`SELECT key, value FROM harness.policies WHERE key LIKE 'days.minuto.%' ORDER BY key`;
    expect(Object.fromEntries(policies.map((p) => [p.key, p.value]))).toEqual({
      'days.minuto.ahead': 21, 'days.minuto.max_open_rounds': 40, 'days.minuto.pool_min': { easy: 123, medium: 164, hard: 123 },
      'days.minuto.pool_store': false, 'days.minuto.store': false,
    });
    // A candidate whose official minute is not its goal's cannot be stored.
    const g = inventedGoal(1, 'easy');
    await expect(db.sql`INSERT INTO harness.minuto_candidates (key, goal, goal_id, fingerprint, tier, official)
      VALUES (${keyOf(g)}, ${db.sql.json(g as never)}, ${g.id}, ${g.fingerprint}, 'easy', ${db.sql.json({ minute: { base: 1, added: 9 } } as never)})`).rejects.toThrow(/check constraint/);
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
    expect(out).toEqual({ built: [], ordered: 30, pooled: 0 });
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
    const [claimed] = await db.sql<Array<{ id: string; lease_token: string; kind: string }>>`SELECT id, lease_token, kind FROM harness.claim_job('test', 60)`;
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
    const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT harness.rounds_planned(${claimed!.id}, ${claimed!.lease_token}, ${db.sql.json(plan as never)}, 'day-builder') AS n`;
    // 12 easy, 12 medium and 6 hard were asked for: the footballer and the wrong difficulty are not saved.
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
    expect((stored.scorer.name as Record<string, string>).ru).toBe(`${stored.scorer.name.en} ru`);
    const ledger = await db.sql`SELECT count(*)::int AS n FROM minuto_content_ledger WHERE side = 'day' AND day > '2026-12-12'`;
    expect(ledger[0]!.n).toBe(20);
  });

  it('tops up the duel pool from what the days cannot use, when that is switched on', async () => {
    await policy('days.minuto.pool_min', { easy: 5, medium: 5, hard: 5 });
    expect((await dayBuilder.build('minuto', 'test')).pooled).toBe(0);
    await policy('days.minuto.pool_store', true);
    const out = await dayBuilder.build('minuto', 'test');
    // Left ready: 4 easy, 2 medium, 2 hard, and no further day can be made from them (no medium candidates are left),
    // so none is kept back for days. The pool has 2 medium and lacks 5 easy, 3 medium and 5 hard: all 8 move in.
    expect(out.pooled).toBe(8);
    const pool = await db.sql<Array<{ difficulty: string; n: number }>>`SELECT difficulty, count(*)::int AS n FROM duel_pool WHERE game = 'minuto' AND enabled GROUP BY 1 ORDER BY 1`;
    expect(pool).toEqual([{ difficulty: 'easy', n: 4 }, { difficulty: 'hard', n: 2 }, { difficulty: 'medium', n: 4 }]);
    expect((await rounds()).filter((r) => r.status === 'pooled')).toHaveLength(8);
    const ledger = await db.sql`SELECT count(*)::int AS n FROM minuto_content_ledger WHERE side = 'pool'`;
    expect(ledger[0]!.n).toBe(10);
    // Still short, but the last two hard candidates were already ordered (for the days) and that order is open.
    expect(out.ordered).toBe(0);
    const open = await db.sql`SELECT input->'want' AS want FROM harness.jobs WHERE kind = 'round_plan' AND status IN ('queued', 'running')`;
    expect(open.map((j) => j.want)).toEqual([{ easy: 0, medium: 0, hard: 2 }]);
    // No goal is both on a day and in the pool.
    const both = await db.sql`SELECT count(*)::int AS n FROM minuto_content_ledger d JOIN minuto_content_ledger p ON p.fingerprint = d.fingerprint AND p.side = 'pool' WHERE d.side = 'day'`;
    expect(both[0]!.n).toBe(0);
  });

  it('shows the owner where Minuto stands and what each goal round is', async () => {
    const { games } = await dayBuilder.status();
    const minuto = games.find((g) => g.game === 'minuto')!;
    expect(minuto).toMatchObject({ label: 'Minuto', unit: 'goal', storing: true, perDay: { easy: 4, medium: 4, hard: 2 } });
    expect(minuto.pool).toMatchObject({ storing: true, min: { easy: 5, medium: 5, hard: 5 }, enabled: { easy: 4, medium: 4, hard: 2 }, movedLately: 8 });
    expect(minuto.candidatesLeft).toEqual({ easy: 0, medium: 0, hard: 2 });
    expect(minuto.planning).toBe(true);
    const { items } = await dayBuilder.rounds('minuto');
    // Used and pooled rounds are no longer listed; dropped ones are, with the goal they were about.
    expect(items.map((i) => i.status)).toEqual(['dropped', 'dropped']);
    const dropped = items.find((i) => i.note === 'this goal was already used')!;
    expect(dropped.goal).toMatchObject({ match: expect.stringMatching(/^Club \w+ 2–1 Club \w+$/), scoreAfter: '1–0', minute: expect.stringMatching(/^\d+(\+\d+)?'$/) });
    expect(dropped.goal!.official?.minute).toBe(dropped.goal!.minute);
  });
});
