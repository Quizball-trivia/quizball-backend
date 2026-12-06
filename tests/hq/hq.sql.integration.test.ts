import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

// hq.repo runs against this suite's database (the linked-guest reconcile batch it starts after a pulse read).
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
const logger = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/core/logger.js', () => ({ logger }));
const { hqRepo, reconcileLinkedGuestsInBackground } = await import('../../src/modules/hq/hq.repo.js');

// Real-Postgres tests for the hq worker functions (claim / fire / finish /
// reconcile / provider status). Opt-in: set HQ_SQL_TEST_DB_URL to a superuser
// URL of a THROWAWAY server (e.g. a local initdb cluster), or run
// `npm run test:hq-sql` (tests/hq/hq-sql.vitest.config.ts: 127.0.0.1:55436). The test creates a
// fresh database, stubs the few public tables the hq migrations reference, and
// applies every hq migration in order.

const ADMIN_URL = process.env.HQ_SQL_TEST_DB_URL;
const DB_NAME = 'hq_sql_test';
const MIGRATIONS_DIR = join(__dirname, '../../supabase/migrations');

const STUBS = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
END $$;
-- as on Supabase: the service role bypasses row-level security
ALTER ROLE service_role BYPASSRLS;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE public.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), role text DEFAULT 'user', is_deleted boolean DEFAULT false,
  nickname text, email text, is_ai boolean DEFAULT false, is_seed boolean DEFAULT false, is_guest boolean DEFAULT false,
  created_at timestamptz DEFAULT now(), country text);
CREATE TABLE public.matches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), mode text, status text, started_at timestamptz,
  ended_at timestamptz, is_dev boolean DEFAULT false, created_at timestamptz DEFAULT now(), winner_user_id uuid, game_variant text,
  state_payload jsonb);
CREATE TABLE public.match_players (match_id uuid, user_id uuid, seat int, placement smallint);
CREATE TABLE public.ranked_early_forfeit_events (match_id uuid, user_id uuid, created_at timestamptz DEFAULT now(), PRIMARY KEY (match_id, user_id));
CREATE TABLE public.user_identities (id uuid DEFAULT gen_random_uuid(), user_id uuid, provider text, subject text, email text, created_at timestamptz DEFAULT now());
CREATE TABLE public.game_feedback (id uuid DEFAULT gen_random_uuid(), user_id uuid, game text, mode text, rating int, comment text,
  locale text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE TABLE public.daily_challenge_completions (user_id uuid, challenge_type text, completed_at timestamptz, score int);
CREATE TABLE public.guest_daily_completions (guest_id text, challenge_type text, completed_at timestamptz, created_at timestamptz);
CREATE TABLE public.wl_tournaments (id uuid, is_test boolean DEFAULT false, starts_at timestamptz, config jsonb NOT NULL DEFAULT '{}');
CREATE TABLE public.wl_answers (tournament_id uuid, user_id uuid, answered_at timestamptz, created_at timestamptz);
CREATE TABLE public.duel_matches (id uuid, started_at timestamptz, created_at timestamptz, game text);
CREATE TABLE public.duel_participants (match_id uuid, user_id uuid);
CREATE TABLE public.room_matches (id uuid, started_at timestamptz, created_at timestamptz, room_id uuid, game text);
CREATE TABLE public.room_seats (match_id uuid, user_id uuid, room_id uuid, admitted boolean DEFAULT true);
CREATE TABLE public.minuto_runs (user_id uuid, guest_id uuid, created_at timestamptz);
CREATE TABLE public.guest_journeys (guest_id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(),
  guest_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  linked_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL, linked_at timestamptz,
  link_type text CHECK (link_type IN ('signup', 'existing_member')),
  CHECK ((linked_at IS NULL) = (link_type IS NULL)));
CREATE UNIQUE INDEX guest_journeys_signup_member_idx ON public.guest_journeys(linked_user_id) WHERE link_type = 'signup';
CREATE TABLE public.pistas_days (day date PRIMARY KEY);
CREATE TABLE public.dato_falso_days (day date PRIMARY KEY);
CREATE TABLE public.football_grid_matches (id uuid DEFAULT gen_random_uuid(), match_id uuid, status text, created_at timestamptz DEFAULT now());
`;

type Sql = ReturnType<typeof postgres>;

describe.skipIf(!ADMIN_URL)('hq SQL functions (real Postgres)', () => {
  let admin: Sql;
  let sql: Sql;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB_NAME}`;
    const loader = postgres(url.toString(), { max: 1, onnotice: () => {}, connection: { check_function_bodies: 'off' } as never });
    await loader.unsafe(STUBS);
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_hq_.*\.sql$/.test(f)).sort();
    for (const f of files) await loader.unsafe(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
    await loader.end();
    sql = postgres(url.toString(), { max: 4, onnotice: () => {} });
    db.sql = sql;
  }, 120_000);

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin?.end();
  });

  let agentA: string;
  let agentB: string;

  beforeEach(async () => {
    await sql`DELETE FROM hq.runs`;
    await sql`DELETE FROM hq.messages`;
    await sql`UPDATE hq.schedules SET last_task_id = NULL`;
    await sql`DELETE FROM hq.tasks`;
    await sql`DELETE FROM hq.schedules`;
    await sql`DELETE FROM hq.provider_status`;
    await sql`UPDATE hq.members SET status = 'paused' WHERE kind = 'agent'`;
    await sql`DELETE FROM hq.members WHERE slug IN ('t-agent-a', 't-agent-b')`;
    [{ id: agentA }] = await sql`INSERT INTO hq.members (slug, kind, name) VALUES ('t-agent-a', 'agent', 'A') RETURNING id`;
    [{ id: agentB }] = await sql`INSERT INTO hq.members (slug, kind, name) VALUES ('t-agent-b', 'agent', 'B') RETURNING id`;
  });

  const newTask = async (assignee: string, extra: { kind?: string; createdAgo?: string; status?: string } = {}) => {
    const [t] = await sql`
      INSERT INTO hq.tasks (title, status, kind, assignee_id, created_at)
      VALUES ('t', ${extra.status ?? 'todo'}, ${extra.kind ?? 'task'}, ${assignee},
              now() - ${extra.createdAgo ?? '0 seconds'}::interval)
      RETURNING id, number`;
    return t as { id: string; number: string };
  };
  const claim = async () => (await sql`SELECT * FROM hq.claim_next_task('w1')`)[0] as Record<string, any> | undefined;

  describe('provider status', () => {
    it('opens an auth incident once and escalates only after the window ends', async () => {
      const [first] = await sql`SELECT * FROM hq.provider_trip('claude', 'auth', 'Invalid API key')`;
      expect(first.opened).toBe(true);
      expect(first.failures).toBe(1);
      const [again] = await sql`SELECT * FROM hq.provider_trip('claude', 'auth', 'Invalid API key')`;
      expect(again.opened).toBe(false);
      expect(again.failures).toBe(1);
      expect(new Date(again.until).getTime()).toBe(new Date(first.until).getTime());

      await sql`UPDATE hq.provider_status SET until = now() - interval '1 second' WHERE provider = 'claude'`;
      const [second] = await sql`
        SELECT t.*, extract(epoch FROM t.until - now()) AS wait_s FROM hq.provider_trip('claude', 'auth', 'x') t`;
      expect(second.opened).toBe(false);
      expect(second.failures).toBe(2);
      expect(Number(second.wait_s)).toBeGreaterThan(29 * 60);
      expect(Number(second.wait_s)).toBeLessThanOrEqual(30 * 60);

      for (let i = 0; i < 8; i++) {
        await sql`UPDATE hq.provider_status SET until = now() - interval '1 second' WHERE provider = 'claude'`;
        await sql`SELECT * FROM hq.provider_trip('claude', 'auth', 'x')`;
      }
      const [{ wait_s }] = await sql`SELECT extract(epoch FROM until - now()) AS wait_s FROM hq.provider_status WHERE provider = 'claude'`;
      expect(Number(wait_s)).toBeLessThanOrEqual(6 * 3600);
      expect(Number(wait_s)).toBeGreaterThan(6 * 3600 - 60);
    });

    it('waits a flat 15 minutes on a usage limit', async () => {
      await sql`SELECT * FROM hq.provider_trip('claude', 'limit', 'usage limit')`;
      await sql`UPDATE hq.provider_status SET until = now() - interval '1 second'`;
      const [r] = await sql`SELECT t.*, extract(epoch FROM t.until - now()) AS wait_s FROM hq.provider_trip('claude', 'limit', 'usage limit') t`;
      expect(r.failures).toBe(2);
      expect(Number(r.wait_s)).toBeLessThanOrEqual(15 * 60);
    });

    it('waits until the plan reset time when one is given (clamped to 8 days)', async () => {
      const [r] = await sql`
        SELECT t.*, extract(epoch FROM t.until - now()) AS wait_s
          FROM hq.provider_trip('claude', 'limit', 'usage limit', now() + interval '3 hours') t`;
      expect(Number(r.wait_s)).toBeGreaterThan(3 * 3600 - 60);
      expect(Number(r.wait_s)).toBeLessThanOrEqual(3 * 3600);
      await sql`UPDATE hq.provider_status SET until = now() - interval '1 second'`;
      const [far] = await sql`
        SELECT extract(epoch FROM t.until - now()) AS wait_s
          FROM hq.provider_trip('claude', 'limit', 'x', now() + interval '30 days') t`;
      expect(Number(far.wait_s)).toBeLessThanOrEqual(8 * 86400);
      // an auth failure ignores a reset time
      await sql`DELETE FROM hq.provider_status`;
      const [auth] = await sql`
        SELECT extract(epoch FROM t.until - now()) AS wait_s
          FROM hq.provider_trip('claude', 'auth', 'x', now() + interval '3 hours') t`;
      expect(Number(auth.wait_s)).toBeLessThanOrEqual(15 * 60);
    });

    it('merges plan usage windows, newest reading per window', async () => {
      const at = (m: number) => new Date(Date.UTC(2026, 10, 10, 10, m)).toISOString();
      await sql`SELECT hq.provider_record_windows('claude', ${sql.json({ five_hour: { utilization: 0.2, seen_at: at(0) }, seven_day: { utilization: 0.1, seen_at: at(0) } })})`;
      const [{ w }] = await sql`SELECT hq.provider_record_windows('claude', ${sql.json({ five_hour: { utilization: 0.9, seen_at: at(5) } })}) AS w`;
      expect(w.five_hour.utilization).toBe(0.9);
      expect(w.seven_day.utilization).toBe(0.1);
      // a late run's older reading does not roll usage back
      const [{ w: after }] = await sql`SELECT hq.provider_record_windows('claude', ${sql.json({ five_hour: { utilization: 0.4, seen_at: at(2) } })}) AS w`;
      expect(after.five_hour.utilization).toBe(0.9);
      const [{ state }] = await sql`SELECT state FROM hq.provider_status WHERE provider = 'claude'`;
      expect(state).toBe('ok');
    });

    it('clear reports whether it closed an incident', async () => {
      expect((await sql`SELECT hq.provider_clear('claude') AS c`)[0].c).toBe(false);
      await sql`SELECT * FROM hq.provider_trip('claude', 'auth', 'x')`;
      expect((await sql`SELECT hq.provider_clear('claude') AS c`)[0].c).toBe(true);
      expect((await sql`SELECT hq.provider_clear('claude') AS c`)[0].c).toBe(false);
      const [{ state, failures }] = await sql`SELECT state, failures FROM hq.provider_status WHERE provider = 'claude'`;
      expect(state).toBe('ok');
      expect(failures).toBe(0);
    });
  });

  describe('fire_schedule coalescing', () => {
    const makeSchedule = async (member: string, kind = 'task') => {
      const [s] = await sql`
        INSERT INTO hq.schedules (member_id, name, cron, task_title, task_kind, next_run_at)
        VALUES (${member}, 'nightly', '0 3 * * *', 'Nightly check', ${kind}, now() - interval '1 minute')
        RETURNING id, next_run_at`;
      return s as { id: string; next_run_at: Date };
    };
    const fire = async (id: string) => {
      // Sent as text: a timestamptz parameter goes through a JS Date, which
      // drops the microseconds the slot guard compares exactly.
      const [{ expected }] = await sql`SELECT next_run_at::text AS expected FROM hq.schedules WHERE id = ${id}`;
      const [{ t }] = await sql`
        SELECT hq.fire_schedule(${id}, ${expected}::text::timestamptz, ${expected}::text::timestamptz + interval '1 day', 'Nightly check') AS t`;
      return t as string | null;
    };

    it('skips a slot while the previous run is still queued, and fires again once it waits on a person', async () => {
      const s = await makeSchedule(agentA);
      const first = await fire(s.id);
      expect(first).toBeTruthy();

      expect(await fire(s.id)).toBeNull();
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM hq.tasks WHERE schedule_id = ${s.id}`;
      expect(n).toBe(1);
      const [ev] = await sql`SELECT data FROM hq.events WHERE type = 'schedule_coalesced' ORDER BY id DESC LIMIT 1`;
      expect(ev.data.schedule_id).toBe(s.id);
      const [{ next_run_at }] = await sql`SELECT next_run_at FROM hq.schedules WHERE id = ${s.id}`;
      expect(new Date(next_run_at).getTime()).toBeGreaterThan(new Date(s.next_run_at).getTime());

      await sql`UPDATE hq.tasks SET status = 'blocked' WHERE id = ${first}`;
      expect(await fire(s.id)).toBeTruthy();
    });

    it('counts a manual run-now task of the same schedule as queued', async () => {
      const s = await makeSchedule(agentA);
      await sql`INSERT INTO hq.tasks (title, status, assignee_id, schedule_id) VALUES ('manual', 'todo', ${agentA}, ${s.id})`;
      expect(await fire(s.id)).toBeNull();
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM hq.events WHERE type = 'schedule_coalesced' AND data->>'schedule_id' = ${s.id}`;
      expect(n).toBe(1);
    });
  });

  describe('claim_next_task', () => {
    it('expires an earlier day standup instead of running it, and still claims today’s', async () => {
      const old = await newTask(agentA, { kind: 'standup', createdAgo: '1 day' });
      expect(await claim()).toBeUndefined();
      const [{ status }] = await sql`SELECT status FROM hq.tasks WHERE id = ${old.id}`;
      expect(status).toBe('cancelled');
      expect((await sql`SELECT count(*)::int AS n FROM hq.events WHERE type = 'standup_expired' AND task_id = ${old.id}`)[0].n).toBe(1);

      const today = await newTask(agentA, { kind: 'standup' });
      expect((await claim())?.id).toBe(today.id);
    });

    it('a locked old standup does not stall claims of other tasks', async () => {
      const old = await newTask(agentA, { kind: 'standup', createdAgo: '1 day' });
      const other = await newTask(agentB);
      const result = await sql.begin(async (tx) => {
        await tx`SELECT 1 FROM hq.tasks WHERE id = ${old.id} FOR UPDATE`;
        const claimed = await Promise.race([
          claim(),
          new Promise((resolve) => setTimeout(() => resolve('stalled'), 3000)),
        ]);
        return claimed;
      });
      expect((result as Record<string, any>)?.id).toBe(other.id);
    });

    it('urgent-only mode claims priority 0 work and leaves the rest queued', async () => {
      const normal = await newTask(agentA);
      const urgent = await newTask(agentB);
      await sql`UPDATE hq.tasks SET priority = 0 WHERE id = ${urgent.id}`;
      const first = (await sql`SELECT * FROM hq.claim_next_task('w1', true)`)[0];
      expect(first?.id).toBe(urgent.id);
      expect((await sql`SELECT * FROM hq.claim_next_task('w1', true)`)[0]).toBeUndefined();
      expect((await claim())?.id).toBe(normal.id);
    });

    it('never gives the same agent two tasks under concurrent claims', async () => {
      await newTask(agentA);
      await newTask(agentA);
      const results = await Promise.all([claim(), claim(), claim()]);
      expect(results.filter(Boolean)).toHaveLength(1);
    });
  });

  describe('finish_task', () => {
    it('returns true again for a retried finish, but not after a person changed the task', async () => {
      await newTask(agentA);
      const t = (await claim())!;
      const finish = async () =>
        (await sql`SELECT hq.finish_task(${t.id}, ${t.claim_token}, 'done', 'ok', false) AS ok`)[0].ok as boolean;
      expect(await finish()).toBe(true);
      expect(await finish()).toBe(true);

      await sql`UPDATE hq.tasks SET status = 'todo' WHERE id = ${t.id}`;
      expect(await finish()).toBe(false);
      await sql`UPDATE hq.tasks SET status = 'done' WHERE id = ${t.id}`;
      expect(await finish()).toBe(false);
    });

    it('a reassignment after the finish also invalidates a retry', async () => {
      await newTask(agentA);
      const t = (await claim())!;
      expect((await sql`SELECT hq.finish_task(${t.id}, ${t.claim_token}, 'done', 'ok', false) AS ok`)[0].ok).toBe(true);
      await sql`UPDATE hq.tasks SET assignee_id = ${agentB} WHERE id = ${t.id}`;
      expect((await sql`SELECT hq.finish_task(${t.id}, ${t.claim_token}, 'done', 'ok', false) AS ok`)[0].ok).toBe(false);
    });

    it('a wrong token never finishes a task', async () => {
      await newTask(agentA);
      const t = (await claim())!;
      expect((await sql`SELECT hq.finish_task(${t.id}, gen_random_uuid(), 'done', 'ok', false) AS ok`)[0].ok).toBe(false);
      const [{ status }] = await sql`SELECT status FROM hq.tasks WHERE id = ${t.id}`;
      expect(status).toBe('in_progress');
    });
  });

  describe('reconcile_stalled', () => {
    it('re-queues a task stuck in progress with no live run and refunds the attempt', async () => {
      await newTask(agentA);
      const t = (await claim())!;
      await sql`UPDATE hq.tasks SET claimed_at = now() - interval '30 minutes' WHERE id = ${t.id}`;
      const [{ r }] = await sql`SELECT hq.reconcile_stalled() AS r`;
      expect(r.map(Number)).toEqual([Number(t.number)]);
      const [row] = await sql`SELECT status, attempts, claim_token FROM hq.tasks WHERE id = ${t.id}`;
      expect(row).toMatchObject({ status: 'todo', attempts: 0, claim_token: null });
    });

    it("a run from an earlier claim doesn't count against the current one", async () => {
      await newTask(agentA);
      const t = (await claim())!;
      await sql`UPDATE hq.tasks SET claimed_at = now() - interval '30 minutes' WHERE id = ${t.id}`;
      await sql`INSERT INTO hq.runs (member_id, task_id, status, started_at) VALUES (${agentA}, ${t.id}, 'failed', now() - interval '30 minutes 20 seconds')`;
      await sql`SELECT hq.reconcile_stalled()`;
      expect((await sql`SELECT status, attempts FROM hq.tasks WHERE id = ${t.id}`)[0]).toMatchObject({ status: 'todo', attempts: 0 });
    });

    it('keeps the attempt of a run that started, and blocks after the third', async () => {
      await newTask(agentA);
      for (let i = 1; i <= 3; i++) {
        const t = (await claim())!;
        await sql`UPDATE hq.tasks SET claimed_at = now() - interval '30 minutes' WHERE id = ${t.id}`;
        await sql`INSERT INTO hq.runs (member_id, task_id, status, started_at) VALUES (${agentA}, ${t.id}, 'failed', now() - interval '29 minutes')`;
        await sql`SELECT hq.reconcile_stalled()`;
        const [row] = await sql`SELECT status, attempts FROM hq.tasks WHERE id = ${t.id}`;
        expect(row).toMatchObject({ status: i < 3 ? 'todo' : 'blocked', attempts: i });
      }
    });

    it('leaves a task with a live run alone, but closes a dead run and re-queues', async () => {
      await newTask(agentA);
      const t = (await claim())!;
      await sql`UPDATE hq.tasks SET claimed_at = now() - interval '30 minutes' WHERE id = ${t.id}`;
      const [run] = await sql`
        INSERT INTO hq.runs (member_id, task_id, status, started_at) VALUES (${agentA}, ${t.id}, 'running', now() - interval '5 minutes')
        RETURNING id`;
      expect((await sql`SELECT hq.reconcile_stalled() AS r`)[0].r).toEqual([]);

      await sql`UPDATE hq.runs SET started_at = now() - interval '25 minutes' WHERE id = ${run.id}`;
      expect((await sql`SELECT hq.reconcile_stalled() AS r`)[0].r.map(Number)).toEqual([Number(t.number)]);
      const [{ status }] = await sql`SELECT status FROM hq.runs WHERE id = ${run.id}`;
      expect(status).toBe('failed');
    });

    it('a locked stale task does not stall reconciliation or claims', async () => {
      await newTask(agentA);
      const t = (await claim())!;
      await sql`UPDATE hq.tasks SET claimed_at = now() - interval '1 hour' WHERE id = ${t.id}`;
      const other = await newTask(agentB);
      const result = await sql.begin(async (tx) => {
        await tx`SELECT 1 FROM hq.tasks WHERE id = ${t.id} FOR UPDATE`;
        const reconciled = await Promise.race([
          sql`SELECT hq.reconcile_stalled() AS n`.then((r) => r[0].n),
          new Promise((resolve) => setTimeout(() => resolve('stalled'), 3000)),
        ]);
        const claimed = await Promise.race([claim(), new Promise((resolve) => setTimeout(() => resolve('stalled'), 3000))]);
        return { reconciled, claimed };
      });
      expect(result.reconciled).not.toBe('stalled');
      expect((result.claimed as Record<string, any>)?.id).toBe(other.id);
      // once the lock is gone it is reconciled
      expect((await sql`SELECT hq.reconcile_stalled() AS n`)[0].n).toEqual([String(t.number)]);
    });

    it('ignores fresh claims and refuses a grace shorter than the run limit', async () => {
      await newTask(agentA);
      await claim();
      expect((await sql`SELECT hq.reconcile_stalled() AS r`)[0].r).toEqual([]);
      await expect(sql`SELECT hq.reconcile_stalled(interval '5 minutes')`).rejects.toThrow(/at least 15 minutes/);
    });
  });

  describe('daily coverage', () => {
    it('reports days left and missing days per daily game, soonest first', async () => {
      await sql`DELETE FROM public.pistas_days`;
      await sql`DELETE FROM public.dato_falso_days`;
      await sql`INSERT INTO public.pistas_days SELECT d::date FROM generate_series((now() AT TIME ZONE 'Asia/Tbilisi')::date, (now() AT TIME ZONE 'Asia/Tbilisi')::date + 29, interval '1 day') d`;
      await sql`INSERT INTO public.dato_falso_days SELECT d::date FROM generate_series((now() AT TIME ZONE 'Asia/Tbilisi')::date, (now() AT TIME ZONE 'Asia/Tbilisi')::date + 4, interval '1 day') d`;
      const [{ c }] = await sql`SELECT hq.daily_coverage() AS c`;
      expect(c.map((r: any) => r.game)).toEqual(['dato_falso', 'pistas']);
      expect(c[0]).toMatchObject({ days_left: 5, missing_next_14_days: 9 });
      const today = new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);
      const inDays = (n: number) => new Date(Date.parse(today) + n * 86_400_000).toISOString().slice(0, 10);
      expect(c[0].runs_out_on).toBe(inDays(5));
      expect(c[1]).toMatchObject({ days_left: 30, missing_next_14_days: 0 });
      // a hole tomorrow is the date that matters, even with a month scheduled after it
      await sql`DELETE FROM public.pistas_days WHERE day = ${inDays(1)}::date`;
      const [{ c: again }] = await sql`SELECT hq.daily_coverage() AS c`;
      expect(again.find((r: any) => r.game === 'pistas').runs_out_on).toBe(inDays(1));
    });

    it('keeps a daily history of weekly active players (registered + guest)', async () => {
      await sql`DELETE FROM public.match_players`;
      await sql`DELETE FROM public.matches`;
      await sql`DELETE FROM public.guest_daily_completions`;
      await sql`DELETE FROM public.user_identities`;
      await sql`DELETE FROM public.users`;
      await sql`DELETE FROM hq.activity_days`;
      await sql`UPDATE hq.activity_rollup_state SET computed_from = NULL, complete_through = NULL, refreshed_at = NULL`;
      const [u1] = await sql`INSERT INTO public.users (nickname) VALUES ('u1') RETURNING id`;
      const [u2] = await sql`INSERT INTO public.users (nickname) VALUES ('u2') RETURNING id`;
      const play = async (user: string, daysAgo: number) => {
        const [m] = await sql`INSERT INTO public.matches (mode, status, started_at) VALUES ('ranked', 'completed', now() - make_interval(days => ${daysAgo})) RETURNING id`;
        await sql`INSERT INTO public.match_players (match_id, user_id, seat) VALUES (${m.id}, ${user}, 1)`;
      };
      await play(u1.id, 0);
      await play(u2.id, 9);
      await sql`INSERT INTO public.guest_daily_completions (guest_id, challenge_type, completed_at, created_at)
                VALUES ('guest-1', 'pistas', now() - interval '3 days', now() - interval '3 days')`;
      const [{ h }] = await sql`SELECT hq.wau_history(14) AS h`;
      expect(h.series).toHaveLength(14);
      const today = h.series[13];
      expect(today).toMatchObject({ wau_all: 2, wau_registered: 1 });
      expect(h.series[13 - 8]).toMatchObject({ wau_all: 1, wau_registered: 1 });
      expect(h.series[0]).toMatchObject({ wau_all: 0, wau_registered: 0 });

      // A guest who played a match as a guest account counts as a guest player.
      const [guest] = await sql`INSERT INTO public.users (nickname, is_guest) VALUES ('guest', true) RETURNING id`;
      await play(guest.id, 1);
      await sql`UPDATE hq.activity_rollup_state SET computed_from = NULL, complete_through = NULL, refreshed_at = NULL`;
      await sql`DELETE FROM hq.activity_days`;
      const [{ h: again }] = await sql`SELECT hq.wau_history(14) AS h`;
      expect(again.series[13]).toMatchObject({ wau_all: 3, wau_registered: 1 });

      // The same guest also played a daily as guest session 'guest-1': linked, it is one player, not two.
      await sql`INSERT INTO public.user_identities (user_id, provider, subject) VALUES (${guest.id}, 'guest', 'guest-1')`;
      await sql`UPDATE hq.activity_rollup_state SET computed_from = NULL, complete_through = NULL, refreshed_at = NULL`;
      await sql`DELETE FROM hq.activity_days`;
      const [{ h: linked }] = await sql`SELECT hq.wau_history(14) AS h`;
      expect(linked.series[13]).toMatchObject({ wau_all: 2, wau_registered: 1 });
    });

    it('the security and performance reports run read-only and the two engineers are seeded paused', async () => {
      await sql`CREATE TABLE IF NOT EXISTS public.open_table (id int)`;
      const [{ r: sec }] = await sql`SELECT hq.security_db_report() AS r`;
      expect(sec.public_tables_without_rls.map((t: any) => t.table)).toContain('open_table');
      expect(Array.isArray(sec.security_definer_functions_without_search_path)).toBe(true);
      const [{ r: perf }] = await sql`SELECT hq.perf_db_report(5) AS r`;
      expect(perf).toHaveProperty('largest_tables');
      expect(perf).toHaveProperty('top_statements_by_total_time');
      const rows = await sql`SELECT slug, status, tier, tools FROM hq.members WHERE slug IN ('security-engineer', 'performance-engineer') ORDER BY slug`;
      expect(rows.map((r: any) => [r.slug, r.status, r.tier])).toEqual([['performance-engineer', 'paused', 'read'], ['security-engineer', 'paused', 'read']]);
    });

    it('seeds the three new agents paused, with their schedules and standups', async () => {
      const rows = await sql`SELECT slug, status, tier FROM hq.members WHERE slug IN ('daily-games-checker','content-qa','community-manager') ORDER BY slug`;
      expect(rows).toEqual([
        { slug: 'community-manager', status: 'paused', tier: 'read' },
        { slug: 'content-qa', status: 'paused', tier: 'read' },
        { slug: 'daily-games-checker', status: 'paused', tier: 'read' },
      ]);
    });
  });

  describe('North Star: a guest who signed up or logged in counts as the member', () => {
    type Tx = Sql;
    class Rollback extends Error {}
    // Every fixture lives in a transaction that is rolled back.
    const rolledBack = (fn: (tx: Tx) => Promise<void>) =>
      sql
        .begin(async (tx) => {
          await fn(tx as unknown as Tx);
          throw new Rollback();
        })
        .catch((err) => {
          if (!(err instanceof Rollback)) throw err;
        });

    const days = async (tx: Tx, ...offsets: number[]) =>
      (await tx`
        SELECT ((now() AT TIME ZONE 'Asia/Tbilisi')::date + o)::text AS d
          FROM unnest(${offsets}::int[]) WITH ORDINALITY AS t(o, i) ORDER BY i`).map((r) => r.d as string);
    const user = async (tx: Tx, flags: { is_guest?: boolean; is_ai?: boolean; is_seed?: boolean; is_deleted?: boolean } = {}) =>
      (await tx`
        INSERT INTO public.users (nickname, is_guest, is_ai, is_seed, is_deleted)
        VALUES ('t', ${flags.is_guest ?? false}, ${flags.is_ai ?? false}, ${flags.is_seed ?? false}, ${flags.is_deleted ?? false})
        RETURNING id`)[0].id as string;
    // A guest account (users.is_guest); with a session, its 'guest' identity has that session as subject.
    const guestAccount = async (tx: Tx, session: string | null) => {
      const id = await user(tx, { is_guest: true });
      if (session) await tx`INSERT INTO public.user_identities (user_id, provider, subject) VALUES (${id}, 'guest', ${session})`;
      return id;
    };
    const journey = (tx: Tx, guest: string, member: string | null,
                     opts: { account?: string | null; type?: string; on?: string } = {}) => tx`
      INSERT INTO public.guest_journeys (guest_id, created_at, guest_user_id, linked_user_id, linked_at, link_type)
      VALUES (${guest}, now() - interval '30 days', ${opts.account ?? null}, ${member},
              CASE WHEN ${member}::uuid IS NOT NULL
                   THEN COALESCE((${opts.on ?? null}::date + time '12:00') AT TIME ZONE 'Asia/Tbilisi', now()) END,
              CASE WHEN ${member}::uuid IS NOT NULL THEN ${opts.type ?? 'signup'} END)`;

    // Plays at a Tbilisi wall-clock time on a given day.
    const match = async (tx: Tx, userId: string, day: string, time = '12:00', isDev = false) => {
      const [m] = await tx`
        INSERT INTO public.matches (mode, status, started_at, is_dev)
        VALUES ('ranked', 'completed', (${day}::date + ${time}::time) AT TIME ZONE 'Asia/Tbilisi', ${isDev}) RETURNING id`;
      await tx`INSERT INTO public.match_players (match_id, user_id, seat) VALUES (${m.id}, ${userId}, 1)`;
    };
    const guestDaily = (tx: Tx, guest: string, day: string, time = '12:00') => tx`
      INSERT INTO public.guest_daily_completions (guest_id, challenge_type, completed_at, created_at)
      SELECT ${guest}, 'pistas', t, t FROM (SELECT (${day}::date + ${time}::time) AT TIME ZONE 'Asia/Tbilisi' AS t) x`;
    const duel = async (tx: Tx, userId: string, day: string, time = '12:00') => {
      const [m] = await tx`
        INSERT INTO public.duel_matches (id, started_at) VALUES (gen_random_uuid(), (${day}::date + ${time}::time) AT TIME ZONE 'Asia/Tbilisi')
        RETURNING id`;
      await tx`INSERT INTO public.duel_participants (match_id, user_id) VALUES (${m.id}, ${userId})`;
    };
    const room = async (tx: Tx, userId: string, day: string, time = '12:00', admitted = true) => {
      const [m] = await tx`
        INSERT INTO public.room_matches (id, started_at) VALUES (gen_random_uuid(), (${day}::date + ${time}::time) AT TIME ZONE 'Asia/Tbilisi')
        RETURNING id`;
      await tx`INSERT INTO public.room_seats (match_id, user_id, admitted) VALUES (${m.id}, ${userId}, ${admitted})`;
    };
    const guestRun = (tx: Tx, guest: string, day: string, time = '12:00') => tx`
      INSERT INTO public.minuto_runs (user_id, guest_id, created_at)
      VALUES (NULL, ${guest}, (${day}::date + ${time}::time) AT TIME ZONE 'Asia/Tbilisi')`;

    // hq.activity_source over Tbilisi days [from, to), only the given idents.
    const source = (tx: Tx, from: string, to: string, idents: string[]) => tx`
      SELECT s.ident, s.user_id, to_char(s.at AT TIME ZONE 'Asia/Tbilisi', 'YYYY-MM-DD HH24:MI') AS at
        FROM hq.activity_source((${from}::date)::timestamp AT TIME ZONE 'Asia/Tbilisi',
                                (${to}::date)::timestamp AT TIME ZONE 'Asia/Tbilisi') s
       WHERE s.ident = ANY(${idents}::text[])
       ORDER BY s.at, s.ident`;
    const refresh = async (tx: Tx, from: string, to: string) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('hq.activity_days'))`;
      await tx`SELECT hq.refresh_activity_days(${from}::date, ${to}::date)`;
    };
    const rolledUp = (tx: Tx, from: string, to: string, idents: string[]) => tx`
      SELECT day::text AS day, ident, user_id FROM hq.activity_days
       WHERE day BETWEEN ${from}::date AND ${to}::date AND ident = ANY(${idents}::text[])
       ORDER BY day, ident`;

    it.each(['signup', 'existing_member'])('one player, not two: guest play before a %s link resolves to the member', async (type) => {
      await rolledBack(async (tx) => {
        const [D, D1, D2, D3] = await days(tx, -3, -2, -1, 0);
        const member = await user(tx);
        const session = randomUUID();
        const account = await guestAccount(tx, session);
        await journey(tx, session, member, { account, type, on: D1 });
        await guestDaily(tx, session, D, '01:00');
        await match(tx, account, D, '02:00');
        await match(tx, member, D2);
        const idents = [`u:${member}`, `g:${session}`, `a:${account}`];

        const distinct = await tx`
          SELECT DISTINCT s.ident
            FROM hq.activity_source((${D}::date)::timestamp AT TIME ZONE 'Asia/Tbilisi',
                                    (${D3}::date)::timestamp AT TIME ZONE 'Asia/Tbilisi') s
           WHERE s.ident = ANY(${idents}::text[])`;
        expect(distinct.map((r) => r.ident)).toEqual([`u:${member}`]);

        await refresh(tx, D, D2);
        const [counts] = await tx`
          SELECT count(DISTINCT ident)::int AS idents, count(DISTINCT user_id)::int AS users
            FROM hq.activity_days WHERE day BETWEEN ${D}::date AND ${D2}::date AND ident = ANY(${idents}::text[])`;
        expect(counts).toEqual({ idents: 1, users: 1 });
        // Guest-only play keeps user_id NULL: registered-only counts do not change.
        expect(await rolledUp(tx, D, D, idents)).toEqual([{ day: D, ident: `u:${member}`, user_id: null }]);
      });
    });

    it('resolves a guest account without a guest identity (a:) through guest_user_id', async () => {
      await rolledBack(async (tx) => {
        const [D, D1] = await days(tx, -2, -1);
        const member = await user(tx);
        const account = await guestAccount(tx, null);
        await journey(tx, randomUUID(), member, { account });
        await match(tx, account, D, '10:00');
        await duel(tx, account, D, '11:00');
        expect(await source(tx, D, D1, [`u:${member}`, `a:${account}`])).toEqual([
          { ident: `u:${member}`, user_id: null, at: `${D} 10:00` },
          { ident: `u:${member}`, user_id: null, at: `${D} 11:00` },
        ]);
      });
    });

    it.each([
      ['a guest', { is_guest: true }],
      ['an AI', { is_ai: true }],
      ['a seed', { is_seed: true }],
      ['a deleted account', { is_deleted: true }],
    ])('keeps the guest ident when the link points at %s', async (_label, flags) => {
      await rolledBack(async (tx) => {
        const [D, D1] = await days(tx, -2, -1);
        const target = await user(tx, flags);
        const session = randomUUID();
        const account = await guestAccount(tx, session);
        const bare = await guestAccount(tx, null);
        await journey(tx, session, target, { account });
        await journey(tx, randomUUID(), target, { account: bare, type: 'existing_member' });
        await guestDaily(tx, session, D, '01:00');
        await match(tx, account, D, '02:00');
        await match(tx, bare, D, '03:00');
        expect(await source(tx, D, D1, [`u:${target}`, `g:${session}`, `a:${account}`, `a:${bare}`])).toEqual([
          { ident: `g:${session}`, user_id: null, at: `${D} 01:00` },
          { ident: `g:${session}`, user_id: null, at: `${D} 02:00` },
          { ident: `a:${bare}`, user_id: null, at: `${D} 03:00` },
        ]);
      });
    });

    it('leaves guests with an unlinked journey or no journey as they are', async () => {
      await rolledBack(async (tx) => {
        const [D, D1] = await days(tx, -2, -1);
        const unlinked = randomUUID();
        const account = await guestAccount(tx, unlinked);
        await journey(tx, unlinked, null, { account });
        const noJourney = randomUUID();
        await guestDaily(tx, unlinked, D, '01:00');
        await match(tx, account, D, '02:00');
        await guestRun(tx, noJourney, D, '03:00');
        expect(await source(tx, D, D1, [`g:${unlinked}`, `g:${noJourney}`, `a:${account}`])).toEqual([
          { ident: `g:${unlinked}`, user_id: null, at: `${D} 01:00` },
          { ident: `g:${unlinked}`, user_id: null, at: `${D} 02:00` },
          { ident: `g:${noJourney}`, user_id: null, at: `${D} 03:00` },
        ]);
      });
    });

    it('several guest sessions linked to one member are one player', async () => {
      await rolledBack(async (tx) => {
        const [D] = await days(tx, -2);
        const member = await user(tx);
        const sessions = [randomUUID(), randomUUID(), randomUUID()];
        const account = await guestAccount(tx, sessions[1]);
        await journey(tx, sessions[0], member, { type: 'signup' });
        await journey(tx, sessions[1], member, { account, type: 'existing_member' });
        await journey(tx, sessions[2], member, { type: 'existing_member' });
        for (const s of sessions) await guestDaily(tx, s, D);
        await match(tx, account, D, '13:00');
        await refresh(tx, D, D);
        expect(await rolledUp(tx, D, D, [`u:${member}`, ...sessions.map((s) => `g:${s}`), `a:${account}`]))
          .toEqual([{ day: D, ident: `u:${member}`, user_id: null }]);
      });
    });

    it('a guest account linked to two different members keeps its guest ident, one row per play', async () => {
      await rolledBack(async (tx) => {
        const [D, D1] = await days(tx, -2, -1);
        const [m1, m2] = [await user(tx), await user(tx)];
        const [s1, s2, s3, s4] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
        const account = await guestAccount(tx, s1);
        const bare = await guestAccount(tx, null);
        await journey(tx, s1, m1, { account, type: 'signup' });
        await journey(tx, s2, m2, { account, type: 'signup' });
        await journey(tx, s3, m1, { account: bare, type: 'existing_member' });
        await journey(tx, s4, m2, { account: bare, type: 'existing_member' });
        await match(tx, account, D, '01:00');
        await match(tx, bare, D, '02:00');
        expect(await source(tx, D, D1, [`u:${m1}`, `u:${m2}`, `g:${s1}`, `a:${account}`, `a:${bare}`])).toEqual([
          { ident: `g:${s1}`, user_id: null, at: `${D} 01:00` },
          { ident: `a:${bare}`, user_id: null, at: `${D} 02:00` },
        ]);
      });
    });

    it('canonicalizes every surface; dev matches and unadmitted seats still do not count', async () => {
      await rolledBack(async (tx) => {
        const [D, D1] = await days(tx, -2, -1);
        const member = await user(tx);
        const session = randomUUID();
        const account = await guestAccount(tx, session);
        await journey(tx, session, member, { account });
        await match(tx, account, D, '01:00');
        await match(tx, account, D, '02:00', true);
        await duel(tx, account, D, '03:00');
        await room(tx, account, D, '04:00');
        await room(tx, account, D, '05:00', false);
        await guestDaily(tx, session, D, '06:00');
        await guestRun(tx, session, D, '07:00');
        expect(await source(tx, D, D1, [`u:${member}`, `g:${session}`, `a:${account}`])).toEqual(
          ['01:00', '03:00', '04:00', '06:00', '07:00'].map((t) => ({ ident: `u:${member}`, user_id: null, at: `${D} ${t}` })));
      });
    });

    it('same-day guest and member play is one row that keeps the member as registered', async () => {
      await rolledBack(async (tx) => {
        const [D] = await days(tx, -2);
        const member = await user(tx);
        const session = randomUUID();
        await journey(tx, session, member);
        await guestDaily(tx, session, D, '01:00');
        await duel(tx, member, D, '05:00');
        await guestRun(tx, session, D, '06:00');
        await refresh(tx, D, D);
        expect(await rolledUp(tx, D, D, [`u:${member}`, `g:${session}`])).toEqual([{ day: D, ident: `u:${member}`, user_id: member }]);
      });
    });

    it('the North Star drops the double count; registered-only figures stay the same', async () => {
      await rolledBack(async (tx) => {
        for (const t of ['match_players', 'matches', 'guest_daily_completions', 'daily_challenge_completions', 'wl_answers',
                         'duel_participants', 'duel_matches', 'room_seats', 'room_matches', 'minuto_runs']) {
          await tx.unsafe(`DELETE FROM public.${t}`);
        }
        await tx`DELETE FROM hq.activity_days`;
        await tx`UPDATE hq.activity_rollup_state SET computed_from = NULL, complete_through = NULL, refreshed_at = NULL`;
        const [D2, D1, D0] = await days(tx, -2, -1, 0);
        // Only guest play, then signed up: a player, not a registered one.
        const guestOnly = await user(tx);
        const s1 = randomUUID();
        await journey(tx, s1, guestOnly, { on: D0 });
        await guestDaily(tx, s1, D2);
        // Played as a guest yesterday, logged in and played as a member today.
        const returning = await user(tx);
        const s2 = randomUUID();
        const account = await guestAccount(tx, s2);
        await journey(tx, s2, returning, { account, type: 'existing_member', on: D0 });
        await match(tx, account, D1);
        await match(tx, returning, D0, '00:30');
        const [{ h }] = await tx`SELECT hq.wau_history(7) AS h`;
        expect(h.series[6]).toMatchObject({ date: D0, wau_all: 2, wau_registered: 1 });
        expect(h.series[5]).toMatchObject({ date: D1, wau_all: 2, wau_registered: 0 });
      });
    });

    it('refreshing the same days twice writes identical rows', async () => {
      await rolledBack(async (tx) => {
        const [D, D1, D2] = await days(tx, -3, -2, -1);
        const member = await user(tx);
        const session = randomUUID();
        const account = await guestAccount(tx, session);
        await journey(tx, session, member, { account, on: D1 });
        await guestDaily(tx, session, D, '01:00');
        await match(tx, account, D, '02:00');
        await match(tx, member, D2);
        const snapshot = async () => [
          ...await tx`SELECT day::text, ident, user_id FROM hq.activity_days WHERE day BETWEEN ${D}::date AND ${D2}::date ORDER BY day, ident`,
          ...await tx`SELECT day::text, guest_ident, ident FROM hq.activity_day_merges WHERE day BETWEEN ${D}::date AND ${D2}::date ORDER BY day, guest_ident`,
        ];
        await refresh(tx, D, D2);
        const first = await snapshot();
        await refresh(tx, D, D2);
        expect(first).toContainEqual({ day: D, guest_ident: `g:${session}`, ident: `u:${member}` });
        expect(await snapshot()).toEqual(first);
      });
    });

    describe('reconcile_linked_guest_days', () => {
      it('corrects days rolled up before the link, newest first, at most p_max_days per call, then nothing', async () => {
        await rolledBack(async (tx) => {
          await tx`DELETE FROM hq.activity_days`;
          await tx`DELETE FROM hq.activity_day_merges`;
          const [D9, D8, D7, D5, D3, D0] = await days(tx, -9, -8, -7, -5, -3, 0);
          const [old] = await days(tx, -96);
          const member = await user(tx);
          const session = randomUUID();
          const account = await guestAccount(tx, session);
          await guestDaily(tx, session, D9);
          await guestRun(tx, session, D8);
          await match(tx, account, D7);
          await guestDaily(tx, session, D3);
          await refresh(tx, D9, D0);
          // Outside the retained range: never touched; its merge provenance is dropped.
          await tx`INSERT INTO hq.activity_days (day, ident, user_id) VALUES (${old}::date, ${`g:${session}`}, NULL)`;
          await tx`INSERT INTO hq.activity_day_merges (day, guest_ident, ident) VALUES (${old}::date, ${`g:${randomUUID()}`}, ${`u:${member}`})`;
          // Play written after its day was rolled up: a day with nothing stale must not be refreshed.
          await guestRun(tx, randomUUID(), D5);
          const before = await tx`SELECT count(*)::int AS n FROM hq.activity_days WHERE day = ${D5}::date`;
          await journey(tx, session, member, { account });

          const reconcile = async (max: number) =>
            Number((await tx`SELECT hq.reconcile_linked_guest_days(${max}::int) AS n`)[0].n);
          const idents = [`u:${member}`, `g:${session}`, `a:${account}`];
          expect(await reconcile(2)).toBe(2);
          expect(await rolledUp(tx, D9, D3, idents)).toEqual([
            { day: D9, ident: `g:${session}`, user_id: null },
            { day: D8, ident: `g:${session}`, user_id: null },
            { day: D7, ident: `u:${member}`, user_id: null },
            { day: D3, ident: `u:${member}`, user_id: null },
          ]);
          expect(await reconcile(2)).toBe(2);
          expect(await rolledUp(tx, D9, D8, idents)).toEqual([
            { day: D9, ident: `u:${member}`, user_id: null },
            { day: D8, ident: `u:${member}`, user_id: null },
          ]);
          expect(await reconcile(2)).toBe(0);
          expect(await rolledUp(tx, old, old, idents)).toEqual([{ day: old, ident: `g:${session}`, user_id: null }]);
          expect([...await tx`SELECT day::text, guest_ident FROM hq.activity_day_merges ORDER BY day`]).toEqual([
            { day: D9, guest_ident: `g:${session}` },
            { day: D8, guest_ident: `g:${session}` },
            { day: D7, guest_ident: `g:${session}` },
            { day: D3, guest_ident: `g:${session}` },
          ]);
          expect(await tx`SELECT count(*)::int AS n FROM hq.activity_days WHERE day = ${D5}::date`).toEqual([...before]);
        });
      });

      it('puts the guest ident back when a merge stops holding: member deleted (soft or hard) or a conflicting link', async () => {
        await rolledBack(async (tx) => {
          await tx`DELETE FROM hq.activity_days`;
          const [D6, D5, D4, D2, D0] = await days(tx, -6, -5, -4, -2, 0);
          const [first, second, kept, soft, hard] = [await user(tx), await user(tx), await user(tx), await user(tx), await user(tx)];
          const [s1, s2, s3, s4, s5] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
          const account = await guestAccount(tx, s1);
          await journey(tx, s1, first, { account });
          await journey(tx, s3, kept);
          await journey(tx, s4, soft);
          await journey(tx, s5, hard);
          await match(tx, account, D6);
          await guestDaily(tx, s3, D5);
          await guestDaily(tx, s4, D4);
          await guestDaily(tx, s5, D2);
          await refresh(tx, D6, D0);
          const idents = [first, kept, soft, hard].map((m) => `u:${m}`).concat([s1, s3, s4, s5].map((s) => `g:${s}`));
          expect(await rolledUp(tx, D6, D0, idents)).toEqual([
            { day: D6, ident: `u:${first}`, user_id: null },
            { day: D5, ident: `u:${kept}`, user_id: null },
            { day: D4, ident: `u:${soft}`, user_id: null },
            { day: D2, ident: `u:${hard}`, user_id: null },
          ]);
          // The guest account also turns up on another member's journey: its ident is ambiguous, a guest again.
          await journey(tx, s2, second, { account, type: 'existing_member' });
          await tx`UPDATE public.users SET is_deleted = true WHERE id = ${soft}`;
          await tx`DELETE FROM public.users WHERE id = ${hard}`;
          expect(Number((await tx`SELECT hq.reconcile_linked_guest_days(4) AS n`)[0].n)).toBe(3);
          expect(await rolledUp(tx, D6, D0, idents)).toEqual([
            { day: D6, ident: `g:${s1}`, user_id: null },
            { day: D5, ident: `u:${kept}`, user_id: null },
            { day: D4, ident: `g:${s4}`, user_id: null },
            { day: D2, ident: `g:${s5}`, user_id: null },
          ]);
          expect(Number((await tx`SELECT hq.reconcile_linked_guest_days(4) AS n`)[0].n)).toBe(0);
        });
      });

      it('a merged day (guest and member play) gets its guest ident back when the member is deleted', async () => {
        await rolledBack(async (tx) => {
          await tx`DELETE FROM hq.activity_days`;
          const [D5, D4, D2, D0] = await days(tx, -5, -4, -2, 0);
          const [soft, hard, kept] = [await user(tx), await user(tx), await user(tx)];
          const [s1, s2, s3] = [randomUUID(), randomUUID(), randomUUID()];
          await journey(tx, s1, soft);
          await journey(tx, s2, hard);
          await journey(tx, s3, kept);
          for (const [s, m, d] of [[s1, soft, D5], [s2, hard, D4], [s3, kept, D2]] as const) {
            await guestDaily(tx, s, d, '01:00');
            await match(tx, m, d, '02:00');
          }
          await refresh(tx, D5, D0);
          const idents = [soft, hard, kept].map((m) => `u:${m}`).concat([s1, s2, s3].map((s) => `g:${s}`));
          expect(await rolledUp(tx, D5, D0, idents)).toEqual([
            { day: D5, ident: `u:${soft}`, user_id: soft },
            { day: D4, ident: `u:${hard}`, user_id: hard },
            { day: D2, ident: `u:${kept}`, user_id: kept },
          ]);
          await tx`UPDATE public.users SET is_deleted = true WHERE id = ${soft}`;
          await tx`DELETE FROM public.match_players WHERE user_id = ${hard}`;
          await tx`DELETE FROM public.users WHERE id = ${hard}`;
          expect(Number((await tx`SELECT hq.reconcile_linked_guest_days(4) AS n`)[0].n)).toBe(2);
          const reconciled = await tx`SELECT day::text, ident, user_id FROM hq.activity_days ORDER BY day, ident`;
          expect(await rolledUp(tx, D5, D0, idents)).toEqual([
            { day: D5, ident: `g:${s1}`, user_id: null },
            { day: D4, ident: `g:${s2}`, user_id: null },
            { day: D2, ident: `u:${kept}`, user_id: kept },
          ]);
          await refresh(tx, D5, D0);
          expect([...await tx`SELECT day::text, ident, user_id FROM hq.activity_days ORDER BY day, ident`]).toEqual([...reconciled]);
          expect(Number((await tx`SELECT hq.reconcile_linked_guest_days(4) AS n`)[0].n)).toBe(0);
        });
      });

      it('a conflicting link splits merges the member still holds: a merged day, and a day another guest of theirs played', async () => {
        await rolledBack(async (tx) => {
          await tx`DELETE FROM hq.activity_days`;
          const [D5, D3, D0] = await days(tx, -5, -3, 0);
          const [first, second] = [await user(tx), await user(tx)];
          const [s1, s2, s3] = [randomUUID(), randomUUID(), randomUUID()];
          const account = await guestAccount(tx, s1);
          await journey(tx, s1, first, { account });
          await journey(tx, s3, first, { type: 'existing_member' });
          await match(tx, account, D5, '01:00');
          await match(tx, first, D5, '02:00');
          await guestDaily(tx, s1, D3, '01:00');
          await guestDaily(tx, s3, D3, '02:00');
          await refresh(tx, D5, D0);
          const idents = [`u:${first}`, `u:${second}`, `g:${s1}`, `g:${s3}`, `a:${account}`];
          expect(await rolledUp(tx, D5, D0, idents)).toEqual([
            { day: D5, ident: `u:${first}`, user_id: first },
            { day: D3, ident: `u:${first}`, user_id: null },
          ]);
          await journey(tx, s2, second, { account, type: 'existing_member' });
          // As the service role the backend uses (which reads public tables on Supabase).
          await tx`GRANT SELECT ON ALL TABLES IN SCHEMA public TO service_role`;
          await tx`SET LOCAL ROLE service_role`;
          expect(Number((await tx`SELECT hq.reconcile_linked_guest_days(4) AS n`)[0].n)).toBe(2);
          await tx`RESET ROLE`;
          const reconciled = await tx`SELECT day::text, ident, user_id FROM hq.activity_days ORDER BY day, ident`;
          expect(await rolledUp(tx, D5, D0, idents)).toEqual([
            { day: D5, ident: `g:${s1}`, user_id: null },
            { day: D5, ident: `u:${first}`, user_id: first },
            { day: D3, ident: `g:${s1}`, user_id: null },
            { day: D3, ident: `u:${first}`, user_id: null },
          ]);
          await refresh(tx, D5, D0);
          expect([...await tx`SELECT day::text, ident, user_id FROM hq.activity_days ORDER BY day, ident`]).toEqual([...reconciled]);
          expect(Number((await tx`SELECT hq.reconcile_linked_guest_days(4) AS n`)[0].n)).toBe(0);
        });
      });

      it('waits for the rollup lock at most its lock_timeout', async () => {
        const holder = await sql.reserve();
        const waiter = await sql.reserve();
        try {
          await holder`BEGIN`;
          await holder`SELECT pg_advisory_xact_lock(hashtext('hq.activity_days'))`;
          const started = Date.now();
          const err = await waiter`SELECT hq.reconcile_linked_guest_days(1::int)`.then(() => null, (e: { code?: string }) => e);
          const waited = Date.now() - started;
          expect(err?.code).toBe('55P03');
          expect(waited).toBeGreaterThan(4_500);
          expect(waited).toBeLessThan(10_000);
        } finally {
          await holder`ROLLBACK`;
          holder.release();
          waiter.release();
        }
      }, 20_000);

      it('a read during a batch: a covered rollup never waits for it; a rollup missing a day waits until it commits', async () => {
        const [state] = await sql`SELECT computed_from, complete_through, refreshed_at FROM hq.activity_rollup_state WHERE id`;
        const batch = await sql.reserve();
        try {
          await batch`BEGIN`;
          await batch`SELECT pg_advisory_xact_lock(hashtext('hq.activity_days'))`;
          // Covered, due a refresh of today: the read skips it rather than wait.
          await sql`
            UPDATE hq.activity_rollup_state
               SET computed_from = (now() AT TIME ZONE 'Asia/Tbilisi')::date - 400,
                   complete_through = (now() AT TIME ZONE 'Asia/Tbilisi')::date - 1, refreshed_at = now() - interval '5 minutes'`;
          let started = Date.now();
          await sql`SELECT hq.pulse(7)`;
          expect(Date.now() - started).toBeLessThan(2_000);
          // Yesterday not rolled up yet (first read after Tbilisi midnight): the read waits for the batch.
          await sql`UPDATE hq.activity_rollup_state SET complete_through = (now() AT TIME ZONE 'Asia/Tbilisi')::date - 2`;
          started = Date.now();
          let settled = false;
          const read = sql`SELECT hq.pulse(7)`.then(() => { settled = true; });
          await new Promise((r) => setTimeout(r, 1_500));
          expect(settled).toBe(false);
          await batch`COMMIT`;
          await read;
          expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
          const [after] = await sql`SELECT complete_through = (now() AT TIME ZONE 'Asia/Tbilisi')::date - 1 AS ok FROM hq.activity_rollup_state`;
          expect(after.ok).toBe(true);
        } finally {
          await batch`ROLLBACK`;
          batch.release();
          await sql`
            UPDATE hq.activity_rollup_state
               SET computed_from = ${state.computed_from}, complete_through = ${state.complete_through},
                   refreshed_at = ${state.refreshed_at}`;
        }
      }, 20_000);

      it('the backend runs a batch after the pulse read, in its own transaction: a failed batch never fails the read', async () => {
        const [state] = await sql`SELECT computed_from, complete_through, refreshed_at FROM hq.activity_rollup_state WHERE id`;
        const [{ d: D4 }] = await sql`SELECT ((now() AT TIME ZONE 'Asia/Tbilisi')::date - 4)::text AS d`;
        const [{ id: member }] = await sql`INSERT INTO public.users (nickname) VALUES ('t') RETURNING id`;
        const session = randomUUID();
        const idents = [`u:${member}`, `g:${session}`];
        const dayRows = async () => [...await sql`
          SELECT ident, user_id FROM hq.activity_days WHERE day = ${D4}::date AND ident = ANY(${idents}::text[])`];
        const holder = await sql.reserve();
        try {
          await sql`
            INSERT INTO public.guest_daily_completions (guest_id, challenge_type, completed_at, created_at)
            SELECT ${session}, 'pistas', t, t FROM (SELECT (${D4}::date + time '12:00') AT TIME ZONE 'Asia/Tbilisi' AS t) x`;
          await sql.begin(async (t) => {
            const tx = t as unknown as Sql;
            await tx`SELECT pg_advisory_xact_lock(hashtext('hq.activity_days'))`;
            await tx`SELECT hq.refresh_activity_days(${D4}::date, ${D4}::date)`;
          });
          await sql`
            INSERT INTO public.guest_journeys (guest_id, linked_user_id, linked_at, link_type)
            VALUES (${session}, ${member}, now(), 'signup')`;
          // Covered and fresh: the read itself needs no rollup lock.
          await sql`
            UPDATE hq.activity_rollup_state
               SET computed_from = (now() AT TIME ZONE 'Asia/Tbilisi')::date - 400,
                   complete_through = (now() AT TIME ZONE 'Asia/Tbilisi')::date - 1, refreshed_at = now()`;
          await holder`BEGIN`;
          await holder`SELECT pg_advisory_xact_lock(hashtext('hq.activity_days'))`;
          logger.warn.mockClear();

          const started = Date.now();
          const pulse = await hqRepo.pulse(7);
          expect(Date.now() - started).toBeLessThan(3_000);
          expect(pulse).toHaveProperty('metrics');
          await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(
            { err: expect.objectContaining({ code: '55P03' }) }, 'hq: linked-guest reconcile failed'), { timeout: 10_000 });
          expect(await dayRows()).toEqual([{ ident: `g:${session}`, user_id: null }]);
          await holder`ROLLBACK`;

          const batch = reconcileLinkedGuestsInBackground(Date.now() + 120_000);
          expect(batch).not.toBeNull();
          await batch;
          expect(await dayRows()).toEqual([{ ident: `u:${member}`, user_id: null }]);
        } finally {
          await holder`ROLLBACK`;
          holder.release();
          await sql`DELETE FROM hq.activity_days WHERE ident = ANY(${idents}::text[])`;
          await sql`DELETE FROM public.guest_journeys WHERE guest_id = ${session}`;
          await sql`DELETE FROM public.guest_daily_completions WHERE guest_id = ${session}`;
          await sql`DELETE FROM public.users WHERE id = ${member}`;
          await sql`
            UPDATE hq.activity_rollup_state
               SET computed_from = ${state.computed_from}, complete_through = ${state.complete_through},
                   refreshed_at = ${state.refreshed_at}`;
        }
      }, 30_000);
    });
  });

  describe('executive director', () => {
    let director: string;
    let founder: string;
    beforeEach(async () => {
      await sql`DELETE FROM hq.build_jobs`;
      await sql`DELETE FROM hq.build_requests`;
      await sql`DELETE FROM hq.members WHERE slug = 't-founder'`;
      [{ id: founder }] = await sql`INSERT INTO hq.members (slug, kind, name, runtime) VALUES ('t-founder', 'human', 'Founder', 'none') RETURNING id`;
      [{ id: director }] = await sql`UPDATE hq.members SET status = 'active' WHERE slug = 'director' RETURNING id`;
      await sql`UPDATE hq.members SET tier = 'read' WHERE id IN (${agentA}, ${agentB})`;
    });

    let ideaN = 0;
    const proposal = async (assignee: string, effort = 's') => {
      const [t] = await sql`
        INSERT INTO hq.tasks (title, status, kind, assignee_id, proposal)
        VALUES (${`idea ${++ideaN}`}, 'proposed', 'proposal', ${assignee}, ${sql.json({ effort })})
        RETURNING id, number, updated_at::text AS v`;
      return t as { id: string; number: string; v: string };
    };
    // The director's own running review task (its claim fences every decision).
    const directorRun = async () => {
      const [t] = await sql`
        INSERT INTO hq.tasks (title, status, kind, assignee_id, claim_token, claimed_by, claimed_at)
        VALUES ('review', 'in_progress', 'task', ${director}, gen_random_uuid(), 'w1', now())
        RETURNING id, claim_token`;
      return t as { id: string; claim_token: string };
    };
    const decide = (run: { id: string; claim_token: string }, p: { id: string; v: string }, decision: string, note: string | null = 'because') =>
      sql`SELECT hq.director_decide_proposal(${director}, ${run.id}, ${run.claim_token}, ${p.id}, ${p.v}::text::timestamptz, ${decision}, ${note}) AS s`
        .then((r) => r[0].s as string);

    it('a deployed worker never claims chats or briefs', async () => {
      await sql`INSERT INTO hq.tasks (title, kind, status, assignee_id, priority) VALUES ('c', 'chat', 'todo', ${director}, 0), ('b', 'brief', 'todo', ${director}, 2)`;
      expect(await claim()).toBeUndefined();
      const [c] = await sql`SELECT * FROM hq.claim_next_task('w2', false, ARRAY['task','standup','proposal','chat','brief'])`;
      expect(c.kind).toBe('chat');
    });

    it("never claims an 'act' agent's task without a person's approval", async () => {
      await sql`UPDATE hq.members SET tier = 'act' WHERE id = ${agentA}`;
      const t = await newTask(agentA);
      expect(await claim()).toBeUndefined();
      await sql`UPDATE hq.tasks SET founder_approved_at = now() WHERE id = ${t.id}`;
      expect((await claim())?.id).toBe(t.id);
    });

    it('a chat runs beside a review sweep, one chat at a time', async () => {
      await directorRun();
      const kinds = sql`ARRAY['task','standup','proposal','chat','brief']`;
      await sql`INSERT INTO hq.tasks (title, kind, status, assignee_id, priority, created_by_id) VALUES ('c1', 'chat', 'todo', ${director}, 0, ${founder})`;
      const [c1] = await sql`SELECT * FROM hq.claim_next_task('w1', false, ${kinds})`;
      expect(c1?.kind).toBe('chat');
      await sql`INSERT INTO hq.tasks (title, kind, status, assignee_id, priority, created_by_id) VALUES ('c2', 'chat', 'todo', ${director}, 0, ${founder})`;
      expect((await sql`SELECT * FROM hq.claim_next_task('w1', false, ${kinds})`)[0]).toBeUndefined();
    });

    it('approves ideas of any size for active research agents, on the version it read', async () => {
      const run = await directorRun();
      const big = await proposal(agentA, 'l');
      expect(await decide(run, big, 'approve')).toBe('todo');
      await sql`UPDATE hq.members SET tier = 'act' WHERE id = ${agentB}`;
      const risky = await proposal(agentB);
      await expect(decide(run, risky, 'approve')).rejects.toThrow(/only the founder approves/);
      const mine = await proposal(director);
      await expect(decide(run, mine, 'approve')).rejects.toThrow(/your own ideas/);

      const small = await proposal(agentA);
      await sql`UPDATE hq.tasks SET body = 'edited by the founder', updated_at = now() + interval '1 second' WHERE id = ${small.id}`;
      await expect(decide(run, small, 'approve')).rejects.toThrow(/changed since you read it/);
      const [{ v }] = await sql`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${small.id}`;
      expect(await decide(run, { ...small, v }, 'approve', null)).toBe('todo');
      const [row] = await sql`SELECT status, director_decision FROM hq.tasks WHERE id = ${small.id}`;
      expect(row).toMatchObject({ status: 'todo', director_decision: 'approved' });
    });

    it('a cancelled director run decides nothing', async () => {
      const run = await directorRun();
      const p = await proposal(agentA);
      await sql`UPDATE hq.tasks SET status = 'cancelled', claim_token = NULL WHERE id = ${run.id}`;
      await expect(decide(run, p, 'approve')).rejects.toThrow(/no longer holds its task/);
      expect((await sql`SELECT status FROM hq.tasks WHERE id = ${p.id}`)[0].status).toBe('proposed');
    });

    it('decline tells the agent why; escalate hands the idea to the founder until he takes it back', async () => {
      const run = await directorRun();
      const p = await proposal(agentA);
      await expect(decide(run, p, 'decline', '  ')).rejects.toThrow(/say why/);
      expect(await decide(run, p, 'decline', 'duplicate of #3')).toBe('cancelled');
      const [m] = await sql`SELECT recipient_id, body FROM hq.messages WHERE task_id = ${p.id}`;
      expect(m).toMatchObject({ recipient_id: agentA, body: 'Not now: duplicate of #3' });

      const q = await proposal(agentB);
      expect(await decide(run, q, 'escalate', 'touches pricing')).toBe('proposed');
      const [{ v }] = await sql`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${q.id}`;
      await expect(decide(run, { ...q, v }, 'approve')).rejects.toThrow(/take it back first/);
    });

    it('reviews finished work: accept, send back at most twice, fresh review after each new result', async () => {
      const run = await directorRun();
      const t = await newTask(agentA, { status: 'done' });
      const version = async () => (await sql`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${t.id}`)[0].v as string;
      const review = async (verdict: string, note: string | null = 'numbers missing') =>
        (await sql`SELECT hq.director_review_work(${director}, ${run.id}, ${run.claim_token}, ${t.id}, ${await version()}::text::timestamptz, ${verdict}, ${note}) AS s`)[0].s;
      const redo = () => sql`UPDATE hq.tasks SET status = 'done', completed_at = now() WHERE id = ${t.id}`;

      expect(await review('reopen')).toBe('reopened');
      await redo();
      expect((await sql`SELECT review_state FROM hq.tasks WHERE id = ${t.id}`)[0].review_state).toBeNull();
      expect(await review('reopen')).toBe('reopened');
      await redo();
      await expect(review('reopen')).rejects.toThrow(/sent back twice/);
      expect(await review('accept', null)).toBe('accepted');
      await expect(review('accept', null)).rejects.toThrow(/not finished work waiting/);
    });

    it("reviews the quiz-page agent's pages and may send them back, unlike other 'act' agents' work", async () => {
      const run = await directorRun();
      const [qp] = await sql`UPDATE hq.members SET status = 'active' WHERE slug = 'quiz-pages' RETURNING id, tier`;
      expect(qp.tier).toBe('act');
      await sql`UPDATE hq.members SET tier = 'act' WHERE id = ${agentA}`;
      const page = await newTask(qp.id, { status: 'done' });
      const other = await newTask(agentA, { status: 'done' });
      expect((await sql`SELECT id FROM hq.director_unreviewed_work(15)`).map((r) => r.id).sort()).toEqual([page.id, other.id].sort());
      const review = async (t: { id: string }, verdict: string, note: string | null) => {
        const [{ v }] = await sql`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${t.id}`;
        return (await sql`SELECT hq.director_review_work(${director}, ${run.id}, ${run.claim_token}, ${t.id}, ${v}::text::timestamptz, ${verdict}, ${note}) AS s`)[0].s;
      };
      expect(await review(page, 'reopen', 'Fix the German lede')).toBe('reopened');
      await expect(review(other, 'reopen', 'numbers missing')).rejects.toThrow(/only work by an active research agent/);
      expect((await sql`SELECT status, review_state, reopen_count FROM hq.tasks WHERE id = ${page.id}`)[0])
        .toMatchObject({ status: 'todo', review_state: 'reopened', reopen_count: 1 });
      await sql`UPDATE hq.tasks SET status = 'done', completed_at = now() WHERE id = ${page.id}`;
      expect(await review(page, 'reopen', 'Still formal')).toBe('reopened');
      await sql`UPDATE hq.tasks SET status = 'done', completed_at = now() WHERE id = ${page.id}`;
      await expect(review(page, 'reopen', 'Once more')).rejects.toThrow(/sent back twice/);
      await sql`UPDATE hq.members SET status = 'paused' WHERE slug = 'quiz-pages'`;
    });

    it('chat: messages join the queued chat, a claimed one is never joined, the reply lands once', async () => {
      const send = async (body: string) => (await sql`SELECT * FROM hq.director_chat_send(${founder}, ${body})`)[0] as { message_id: string; task_id: string };
      const a = await send('hi');
      const b = await send('also this');
      expect(b.task_id).toBe(a.task_id);
      const kinds = sql`ARRAY['task','standup','proposal','chat','brief']`;
      const [run] = await sql`SELECT * FROM hq.claim_next_task('w1', false, ${kinds})`;
      expect(run.id).toBe(a.task_id);
      const c = await send('one more');
      expect(c.task_id).not.toBe(a.task_id);

      const finish = async () => (await sql`SELECT hq.finish_chat(${run.id}, ${run.claim_token}, 'Here you go', ${b.message_id}) AS ok`)[0].ok;
      expect(await finish()).toBe(true);
      expect(await finish()).toBe(true);
      const replies = await sql`SELECT author_id, recipient_id FROM hq.messages WHERE task_id = ${run.id} AND kind = 'result'`;
      expect(replies).toEqual([{ author_id: director, recipient_id: founder }]);
      expect((await sql`SELECT chat_upto::text AS u FROM hq.tasks WHERE id = ${run.id}`)[0].u).toBe(String(b.message_id));
      expect((await sql`SELECT hq.finish_chat(${run.id}, gen_random_uuid(), 'x', 1) AS ok`)[0].ok).toBe(false);
    });

    it("lists only agents' unreviewed work, however much people's work is done", async () => {
      for (let i = 0; i < 60; i++) await newTask(founder, { status: 'done' });
      const mine = await newTask(agentA, { status: 'done' });
      await sql`UPDATE hq.tasks SET completed_at = now() WHERE id = ${mine.id}`;
      const rows = await sql`SELECT * FROM hq.director_unreviewed_work(15)`;
      expect(rows.map((r) => r.id)).toEqual([mine.id]);
    });

    it('decisions work for the service role the worker uses', async () => {
      const run = await directorRun();
      const p = await proposal(agentA);
      const status = await sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE service_role`;
        const [r] = await tx`SELECT hq.director_decide_proposal(${director}, ${run.id}, ${run.claim_token}, ${p.id}, ${p.v}::text::timestamptz, 'approve', null) AS s`;
        return r.s;
      });
      expect(status).toBe('todo');
    });

    it('take-back and a build from an idea work for the service role the worker uses', async () => {
      const run = await directorRun();
      const p = await proposal(agentA);
      await decide(run, p, 'escalate', 'founder call');
      const result = await sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE service_role`;
        const [r] = await tx`SELECT hq.director_take_back(${director}, ${run.id}, ${run.claim_token}, ${p.id}, 'research only, mine to decide') AS s`;
        const [j] = await tx`SELECT * FROM hq.director_start_build(${director}, ${run.id}, ${run.claim_token}, 'Fix it', 'Spec: fix it', 'bug_fix', ${['backend']}, 'Reproduced on prod: the count is off by the guest merges, checked twice.', ${p.id}::uuid)`;
        return { taken: r.s, stage: j.stage };
      });
      expect(result).toEqual({ taken: 'proposed', stage: 'queued' });
      expect((await sql`SELECT status FROM hq.tasks WHERE id = ${p.id}`)[0].status).toBe('done');
    });

    it('a chat sent back to the queue merges into a newer queued chat', async () => {
      const kinds = sql`ARRAY['task','standup','proposal','chat','brief']`;
      await sql`SELECT * FROM hq.director_chat_send(${founder}, 'first')`;
      const [a] = await sql`SELECT * FROM hq.claim_next_task('w1', false, ${kinds})`;
      const [{ task_id: b }] = await sql`SELECT * FROM hq.director_chat_send(${founder}, 'second')`;
      expect((await sql`SELECT hq.finish_task(${a.id}, ${a.claim_token}, 'todo', null, true) AS ok`)[0].ok).toBe(true);
      const rows = await sql`SELECT id, status FROM hq.tasks WHERE kind = 'chat' ORDER BY created_at`;
      expect(rows).toEqual([{ id: a.id, status: 'cancelled' }, { id: b, status: 'todo' }]);
      // a retried finish of the merged chat still reports success
      expect((await sql`SELECT hq.finish_task(${a.id}, ${a.claim_token}, 'todo', null, true) AS ok`)[0].ok).toBe(true);
      // with nothing else queued, a retry goes back to the queue as usual
      const [b2] = await sql`SELECT * FROM hq.claim_next_task('w1', false, ${kinds})`;
      await sql`SELECT hq.finish_task(${b2.id}, ${b2.claim_token}, 'todo', null, true)`;
      expect((await sql`SELECT status FROM hq.tasks WHERE id = ${b2.id}`)[0].status).toBe('todo');
    });

    it("a person's approval of a result is not undone by the review reset", async () => {
      const t = await newTask(agentA, { status: 'needs_approval' });
      await sql`UPDATE hq.tasks SET status = 'done', review_state = 'accepted', reviewed_at = now() WHERE id = ${t.id}`;
      expect((await sql`SELECT review_state FROM hq.tasks WHERE id = ${t.id}`)[0].review_state).toBe('accepted');
    });

    it('escalates any open task to the founder, once, on the version it read', async () => {
      const run = await directorRun();
      const t = await newTask(agentA);
      const [{ v }] = await sql`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${t.id}`;
      const esc = (note: string | null) =>
        sql`SELECT hq.director_escalate_task(${director}, ${run.id}, ${run.claim_token}, ${t.id}, ${v}::text::timestamptz, ${note}) AS s`;
      await expect(esc(null)).rejects.toThrow(/what the founder must decide/);
      expect((await esc('needs a budget call'))[0].s).toBe('todo');
      await expect(esc('again')).rejects.toThrow(/already sent|changed since/);
      const [row] = await sql`SELECT status, escalated_at IS NOT NULL AS up FROM hq.tasks WHERE id = ${t.id}`;
      expect(row).toEqual({ status: 'todo', up: true });
    });

    it('takes back only what he sent to the founder, with a reason; then it is his to decide again', async () => {
      const run = await directorRun();
      const takeBack = (id: string, note: string | null) =>
        sql`SELECT hq.director_take_back(${director}, ${run.id}, ${run.claim_token}, ${id}, ${note}) AS s`.then((r) => r[0].s as string);
      const idea = await proposal(agentA);
      await expect(takeBack(idea.id, 'it is mine to decide')).rejects.toThrow(/not something you sent to the founder/);
      expect(await decide(run, idea, 'escalate', 'founder call')).toBe('proposed');
      await expect(takeBack(idea.id, 'short')).rejects.toThrow(/say why it is yours/);
      expect(await takeBack(idea.id, 'research only, mine to decide')).toBe('proposed');
      const [row] = await sql`SELECT escalated_at, director_decision, director_note, updated_at::text AS v FROM hq.tasks WHERE id = ${idea.id}`;
      expect(row).toMatchObject({ escalated_at: null, director_decision: null, director_note: expect.stringMatching(/^Taken back by /) });
      expect(await decide(run, { id: idea.id, v: row.v }, 'approve')).toBe('todo');
      expect((await sql`SELECT count(*)::int AS n FROM hq.events WHERE type = 'director_took_back' AND task_id = ${idea.id}`)[0].n).toBe(1);

      // The founder's own decisions and finished work stay as they are.
      const approved = await proposal(agentA);
      await decide(run, approved, 'escalate', 'founder call');
      await sql`UPDATE hq.tasks SET founder_approved_at = now() WHERE id = ${approved.id}`;
      await expect(takeBack(approved.id, 'it is mine to decide')).rejects.toThrow(/not something you sent/);
      const done = await newTask(agentA);
      await sql`UPDATE hq.tasks SET status = 'done', escalated_at = now(), director_decision = 'escalated' WHERE id = ${done.id}`;
      await expect(takeBack(done.id, 'it is mine to decide')).rejects.toThrow(/only open tasks and ideas/);

      // Work for agents that change things keeps the founder's gate, even if he sent it up himself.
      const forFixer = await proposal(agentA);
      await decide(run, forFixer, 'escalate', 'founder call');
      await sql`UPDATE hq.members SET tools = ARRAY['metrics', 'content_fixer'] WHERE id = ${agentA}`;
      await expect(takeBack(forFixer.id, 'it is mine to decide')).rejects.toThrow(/needs the founder's approval to run/);
      await sql`UPDATE hq.members SET tools = ARRAY['metrics'], tier = 'act' WHERE id = ${agentA}`;
      await expect(takeBack(forFixer.id, 'it is mine to decide')).rejects.toThrow(/needs the founder's approval to run/);
      await sql`UPDATE hq.members SET tier = 'read' WHERE id = ${agentA}`;
      expect(await takeBack(forFixer.id, 'it is mine to decide')).toBe('proposed');
    });

    it("his standing instructions say code ideas are builds he starts and the founder accepts production", async () => {
      const [{ instructions }] = await sql`SELECT instructions FROM hq.members WHERE slug = 'director'`;
      expect(instructions).toMatch(/Ideas that need code become builds you start yourself/);
      expect(instructions).not.toMatch(/public posts, code, prod/);
    });

    it("today's plan: items wait for the founder, the director can't approve them, max 8 a day", async () => {
      const run = await directorRun();
      const plan = (title: string) =>
        sql`SELECT * FROM hq.director_plan_item(${director}, ${run.id}, ${run.claim_token}, ${title}, 'do it', 'because', ${agentA})`;
      const [{ id }] = await plan('Fix the funnel copy');
      const [row] = await sql`SELECT status, kind, escalated_at IS NOT NULL AS up, updated_at::text AS v FROM hq.tasks WHERE id = ${id}`;
      expect(row).toMatchObject({ status: 'proposed', kind: 'proposal', up: true });
      await expect(decide(run, { id, v: row.v }, 'approve')).rejects.toThrow(/take it back first/);
      for (let i = 2; i <= 8; i++) await plan(`Plan item ${i}`);
      await expect(plan('Ninth')).rejects.toThrow(/already has 8 items/);
    });

    it("Romero starts his own plan items for himself or read-only agents, never for agents that change things", async () => {
      await sql`DELETE FROM hq.tasks WHERE created_by_id = ${director} AND kind = 'proposal'`;
      await sql`UPDATE hq.members SET status = 'active', role = 'agent', runtime = 'hq', tier = 'read' WHERE id = ${agentA}`;
      await sql`UPDATE hq.members SET status = 'active', role = 'agent', runtime = 'hq', tier = 'act' WHERE id = ${agentB}`;
      const run = await directorRun();
      const plan = (title: string, assignee: string | null, start: boolean) =>
        sql`SELECT * FROM hq.director_plan_item(${director}, ${run.id}, ${run.claim_token}, ${title}, 'do it', 'because', ${assignee}, ${start})`;
      const [a] = await plan('Check the Grid fix holds', agentA, true);
      expect(a.started).toBe(true);
      const [row] = await sql`SELECT status, escalated_at, director_decision FROM hq.tasks WHERE id = ${a.id}`;
      expect(row).toEqual({ status: 'todo', escalated_at: null, director_decision: 'approved' });
      const [own] = await plan('Watch D1 for a week', null, true);
      expect((await sql`SELECT status, assignee_id FROM hq.tasks WHERE id = ${own.id}`)[0]).toEqual({ status: 'todo', assignee_id: director });
      await expect(plan('Ship the new banner', agentB, true)).rejects.toThrow(/cannot start on your say alone/);
      await sql`UPDATE hq.members SET tools = ARRAY['metrics', 'content_fixer'] WHERE id = ${agentA}`;
      await expect(plan('Fix the content gaps', agentA, true)).rejects.toThrow(/cannot start on your say alone/);
      await sql`UPDATE hq.members SET tools = ARRAY['metrics'] WHERE id = ${agentA}`;
      await sql`UPDATE hq.members SET status = 'paused' WHERE id = ${agentA}`;
      await expect(plan('While it is off', agentA, true)).rejects.toThrow(/cannot start on your say alone/);
      await sql`UPDATE hq.members SET status = 'active' WHERE id = ${agentA}`;

      const [waiting] = await plan('Second-source check', agentA, false);
      const [actWaiting] = await plan('Publish the page', agentB, false);
      const ver = async (id: string) => (await sql`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${id}`)[0].v as string;
      const start = (id: string, v: string, note: string) =>
        sql`SELECT hq.director_start_plan_item(${director}, ${run.id}, ${run.claim_token}, ${id}, ${v}::text::timestamptz, ${note}) AS n`;
      await expect(start(waiting.id, await ver(waiting.id), 'ok')).rejects.toThrow(/say why/);
      await expect(start(waiting.id, '2000-01-01', 'Worth it now: the Verifier reaches one publisher only.')).rejects.toThrow(/changed since/);
      expect(Number((await start(waiting.id, await ver(waiting.id), 'Worth it now: the Verifier reaches one publisher only.'))[0].n)).toBe(Number(waiting.number));
      expect((await sql`SELECT status, escalated_at FROM hq.tasks WHERE id = ${waiting.id}`)[0]).toEqual({ status: 'todo', escalated_at: null });
      await expect(start(actWaiting.id, await ver(actWaiting.id), 'Worth it now: the page is ready to go out.')).rejects.toThrow(/stays with the founder/);
      const other = await proposal(agentA);
      await expect(start(other.id, other.v, 'Not mine, but I would like to start it.')).rejects.toThrow(/only your own plan items/);
      await sql`UPDATE hq.members SET tier = 'read' WHERE id = ${agentB}`;
    });

    it('growth report: sign-ups by country, next-day comeback by first game, bot wins, daily actives', async () => {
      await sql`DELETE FROM public.match_players`;
      await sql`DELETE FROM public.matches`;
      // Tbilisi noon, N days ago
      const at = (n: number) => sql`SELECT ((((now() AT TIME ZONE 'Asia/Tbilisi')::date - ${n}::int) + time '12:00') AT TIME ZONE 'Asia/Tbilisi') AS t`.then((r) => r[0].t);
      const mk = async (country: string) => (await sql`INSERT INTO public.users (country, created_at) VALUES (${country}, now() - interval '5 days') RETURNING id`)[0].id;
      const [a, b, c, d2] = [await mk('BR'), await mk('BR'), await mk('BR'), await mk('BR')];
      const [{ id: bot }] = await sql`INSERT INTO public.users (is_ai, created_at) VALUES (true, now() - interval '30 days') RETURNING id`;
      const match = async (user: string, mode: string, daysAgo: number, extra: { winner?: string; variant?: string; dev?: boolean } = {}) => {
        const t = await at(daysAgo);
        const [m] = await sql`INSERT INTO public.matches (mode, status, started_at, ended_at, winner_user_id, game_variant, is_dev)
          VALUES (${mode}, 'completed', ${t}, ${t}::timestamptz + interval '12 minutes', ${extra.winner ?? null}, ${extra.variant ?? null}, ${extra.dev ?? false}) RETURNING id`;
        await sql`INSERT INTO public.match_players (match_id, user_id) VALUES (${m.id}, ${user})`;
      };
      await match(a, 'auction', 4, { winner: bot });  // first game auction, back next day (D1)
      await match(a, 'ranked', 3);
      await match(b, 'auction', 4);                    // back only on D2: not a comeback
      await match(b, 'ranked', 2);
      await match(c, 'auction', 4);                    // back on D1 but in a dev match: not a comeback
      await match(c, 'ranked', 3, { dev: true });
      await match(d2, 'friendly', 1, { variant: 'grid' }); // first played yesterday: next day not over, not in the cohort
      const [{ r }] = await sql`SELECT hq.growth_report(7) AS r`;
      expect(r.signups_by_country.find((x: any) => x.country === 'BR')).toMatchObject({ now: 4 });
      expect(r.first_game_comeback).toEqual([{ game: 'auction', new_players: 3, came_back_next_day_pct: 33, first_match_abandoned_pct: 0 }]);
      expect(r.games.find((g: any) => g.game === 'auction')).toMatchObject({ matches: 3, bot_wins_pct: 100, median_minutes: 12 });
      expect(r.games.find((g: any) => g.game === 'friendly:grid')).toMatchObject({ matches: 1 });
      expect(r.daily_active_players).toHaveLength(14);
      await sql`DELETE FROM public.match_players`;
      await sql`DELETE FROM public.matches`;
      await sql`DELETE FROM public.users WHERE id IN (${a}, ${b}, ${c}, ${d2}, ${bot})`;
    });

    it('growth report breakdown: next-day return by country × first game × first-match result, any game via the activity source', async () => {
      const tables = ['match_players', 'matches', 'football_grid_matches', 'ranked_early_forfeit_events', 'guest_daily_completions',
        'daily_challenge_completions', 'user_identities'];
      const users: string[] = [];
      const clean = async () => {
        for (const t of tables) await sql.unsafe(`DELETE FROM public.${t}`);
        await sql`DELETE FROM public.users WHERE id = ANY(${users})`;
      };
      await clean();
      onTestFinished(clean);
      await sql`DELETE FROM hq.activity_days`;
      await sql`UPDATE hq.activity_rollup_state SET computed_from = NULL, complete_through = NULL, refreshed_at = NULL`;
      // Tbilisi wall-clock time on the day N days ago
      const at = async (n: number, time = '12:00') =>
        (await sql`SELECT ((((now() AT TIME ZONE 'Asia/Tbilisi')::date - ${n}::int) + ${time}::time) AT TIME ZONE 'Asia/Tbilisi') AS t`)[0].t as Date;
      const user = async (country: string | null, extra: { guest?: boolean; ai?: boolean; daysOld?: number } = {}) => {
        const [{ id }] = await sql`INSERT INTO public.users (country, is_guest, is_ai, created_at)
          VALUES (${country}, ${extra.guest ?? false}, ${extra.ai ?? false}, now() - make_interval(days => ${extra.daysOld ?? 5})) RETURNING id`;
        users.push(id);
        return id as string;
      };
      const match = async (mode: string, variant: string, daysAgo: number, seats: { user: string; placement?: number }[],
        o: { status?: string; winner?: string | null; payload?: Record<string, unknown>; seconds?: number | null; dev?: boolean; time?: string } = {}) => {
        const t = await at(daysAgo, o.time);
        const secs = o.seconds === undefined ? 600 : o.seconds;
        const [m] = await sql`INSERT INTO public.matches (mode, game_variant, status, started_at, ended_at, winner_user_id, state_payload, is_dev)
          VALUES (${mode}, ${variant}, ${o.status ?? 'completed'}, ${t},
                  CASE WHEN ${secs}::float8 IS NULL THEN NULL ELSE ${t}::timestamptz + make_interval(secs => ${secs}::float8) END,
                  ${o.winner ?? null}, ${o.payload ? sql.json(o.payload as never) : null}, ${o.dev ?? false}) RETURNING id`;
        for (const [i, s] of seats.entries()) {
          await sql`INSERT INTO public.match_players (match_id, user_id, seat, placement) VALUES (${m.id}, ${s.user}, ${i + 1}, ${s.placement ?? null})`;
        }
        return m.id as string;
      };
      const grid = async (player: string, opponent: string, status: 'completed' | 'forfeited' | 'cancelled', winner: string | null) => {
        const id = await match('friendly', 'football_grid', 4, [{ user: player }, { user: opponent }],
          { status: status === 'cancelled' ? 'abandoned' : 'completed', winner });
        await sql`INSERT INTO public.football_grid_matches (match_id, status) VALUES (${id}, ${status})`;
      };
      const bot = await user(null, { ai: true, daysOld: 30 });
      const bot2 = await user(null, { ai: true, daysOld: 30 });
      const veteran = await user('BR', { daysOld: 90 });
      const veteran2 = await user('BR', { daysOld: 90 });

      for (let i = 0; i < 10; i++) {
        // BR guests: first match Auction, 2nd behind a bot; back the next Tbilisi day only through a daily, as the guest
        // session their account is linked to.
        const br = await user('BR', { guest: true });
        await sql`INSERT INTO public.user_identities (user_id, provider, subject) VALUES (${br}, 'guest', ${`t-sess-br-${i}`})`;
        await match('auction', 'auction', 4, [{ user: bot, placement: 1 }, { user: br, placement: 2 }, { user: bot2, placement: 3 }],
          { winner: bot, seconds: 2 });
        await sql`INSERT INTO public.guest_daily_completions (guest_id, challenge_type, completed_at, created_at)
                  VALUES (${`t-sess-br-${i}`}, 'pistas', ${await at(3)}, ${await at(3)})`;
        // TR registered: first match Grid, won against a bot; a daily two days later is not a next-day return.
        const tr = await user('TR');
        await grid(tr, bot, 'completed', tr);
        await sql`INSERT INTO public.daily_challenge_completions (user_id, challenge_type, completed_at) VALUES (${tr}, 'pistas', ${await at(2)})`;
        // DE registered: left their first ranked match (forfeit, both forfeited, early forfeit, abandoned), all back for
        // a match next day.
        const de = await user('DE');
        if (i < 4) {
          await match('ranked', 'ranked_sim', 4, [{ user: de }, { user: bot }],
            { winner: i < 2 ? bot : null, payload: { winnerDecisionMethod: 'forfeit' } });
        }
        else {
          const id = await match('ranked', 'ranked_sim', 4, [{ user: de }, { user: bot }], { status: 'abandoned', winner: null });
          if (i < 7) await sql`INSERT INTO public.ranked_early_forfeit_events (match_id, user_id) VALUES (${id}, ${de})`;
        }
        await match('ranked', 'ranked_sim', 3, [{ user: de }, { user: bot }], { winner: de });
        // FR registered: lost their first Grid to a person; and dropped out of their first Party quiz (by forfeit or a
        // disconnect timeout, recorded per player), the match then going on or ending as a forfeit.
        await grid(await user('FR'), veteran, 'completed', veteran);
        const party = await user('FR');
        await match('friendly', 'friendly_party_quiz', 4, [{ user: veteran }, { user: party }], {
          winner: veteran,
          payload: { variant: 'friendly_party_quiz', winnerDecisionMethod: i < 5 ? 'total_points' : 'forfeit', droppedUserIds: [party] },
        });
        // TR registered: shared 1st place in their first Auction (no winner recorded), some with the co-1st bot since
        // deleted by the AI cleanup (its seat gone).
        const tie = await user('TR');
        await match('auction', 'auction', 4,
          i < 7 ? [{ user: tie, placement: 1 }, { user: bot, placement: 1 }, { user: bot2, placement: 3 }]
            : [{ user: tie, placement: 1 }, { user: bot2, placement: 3 }],
          { winner: null, seconds: 2 });
        // US registered: forfeited their first Grid, or it was cancelled (no contest).
        const us = await user('US');
        await grid(us, bot, i < 5 ? 'forfeited' : 'cancelled', i < 5 ? bot : null);
        // GB registered: a drawn first ranked match, or the opponent's early forfeit cancelled it.
        const gb = await user('GB');
        if (i < 6) await match('ranked', 'ranked_sim', 4, [{ user: gb }, { user: bot }], { winner: null, payload: { winnerDecisionMethod: 'draw' } });
        else {
          const id = await match('ranked', 'ranked_sim', 4, [{ user: gb }, { user: veteran }], { status: 'abandoned', winner: null });
          await sql`INSERT INTO public.ranked_early_forfeit_events (match_id, user_id) VALUES (${id}, ${veteran})`;
        }
        // Ten single-player countries (outside the top 10: 'other'): lost a ranked match to a bot, back next day through
        // a registered daily at 00:30 Tbilisi time (still the first match's day in UTC).
        const x = await user(`X${i}`);
        await match('ranked', 'ranked_sim', 4, [{ user: x }, { user: bot }], { winner: bot, payload: { winnerDecisionMethod: 'goals' } });
        await sql`INSERT INTO public.daily_challenge_completions (user_id, challenge_type, completed_at) VALUES (${x}, 'pistas', ${await at(3, '00:30')})`;
        // Auction with other first players: DE sole 1st (the winner recorded); GB 2nd behind people only (a sole 1st, or
        // two sharing 1st with no winner); US 3rd behind a person and a bot sharing 1st (a bot among the 1st: lost_to_bot).
        const aw = await user('DE');
        await match('auction', 'auction', 4, [{ user: bot, placement: 2 }, { user: aw, placement: 1 }, { user: bot2, placement: 3 }],
          { winner: aw, seconds: 2 });
        const ah = await user('GB');
        await match('auction', 'auction', 4,
          i < 5 ? [{ user: veteran, placement: 1 }, { user: ah, placement: 2 }, { user: bot2, placement: 3 }]
            : [{ user: veteran, placement: 1 }, { user: veteran2, placement: 1 }, { user: ah, placement: 3 }],
          { winner: i < 5 ? veteran : null, seconds: 2 });
        const ab = await user('US');
        await match('auction', 'auction', 4, [{ user: veteran, placement: 1 }, { user: bot, placement: 1 }, { user: ab, placement: 3 }],
          { winner: null, seconds: 2 });
        // No country, guests not linked to a guest session ('a:<id>' in the activity source): lost an Auction to a
        // bot (some to a bot since deleted by the AI cleanup: its seat gone, the winner record cleared); half play a
        // match the next day.
        const nc = await user(null, { guest: true });
        await match('auction', 'auction', 4,
          i < 7 ? [{ user: bot, placement: 1 }, { user: bot2, placement: 2 }, { user: nc, placement: 3 }]
            : [{ user: bot2, placement: 2 }, { user: nc, placement: 3 }],
          { winner: i < 7 ? bot : null, seconds: 2 });
        if (i < 5) await match('ranked', 'ranked_sim', 3, [{ user: nc }, { user: bot }], { winner: bot, time: '23:30' });
      }
      // Small cells (3 + 2 + 2 + 2 players) pool into one 'other' row; JP, ES, IT, NL complete the top 10 countries.
      for (let i = 0; i < 3; i++) {
        const jp = await user('JP');
        await match('friendly', 'friendly_possession', 4, [{ user: jp }, { user: bot }], { winner: jp });
      }
      for (const country of ['ES', 'IT', 'NL', 'ES', 'IT', 'NL']) {
        const p = await user(country);
        await match('auction', 'auction', 4, [{ user: p, placement: 1 }, { user: bot, placement: 2 }, { user: bot2, placement: 3 }],
          { winner: p, seconds: 2 });
      }
      // A veteran's Auction rows: one completed without ended_at, one abandoned after 30 minutes, one dev match.
      await match('auction', 'auction', 2, [{ user: veteran }], { seconds: null });
      await match('auction', 'auction', 2, [{ user: veteran }], { status: 'abandoned', seconds: 1800 });
      await match('auction', 'auction', 2, [{ user: veteran }], { dev: true });

      // The report as it was before the breakdown (from its original migration), to compare the existing keys.
      const original = readFileSync(join(MIGRATIONS_DIR, '20261111190000_hq_growth_analyst.sql'), 'utf8');
      const start = original.indexOf('CREATE FUNCTION hq.growth_report(');
      await sql.unsafe(original.slice(start, original.indexOf('\n$$;', start) + 4)
        .replace('CREATE FUNCTION hq.growth_report(', 'CREATE OR REPLACE FUNCTION hq.t_growth_report_before('));
      const [{ r }] = await sql`SELECT hq.growth_report(7) AS r`;
      const [{ before }] = await sql`SELECT hq.t_growth_report_before(7) AS before`;
      await sql`DROP FUNCTION hq.t_growth_report_before(integer)`;

      const byKey = (rows: any[] | null, key: string) => [...(rows ?? [])].sort((p, q) => String(p[key]).localeCompare(String(q[key])));
      for (const key of Object.keys(before).filter((k) => !['generated_at', 'notes'].includes(k))) {
        const sortKey = key === 'signups_by_country' ? 'country' : 'game';
        if (Array.isArray(before[key]) && key !== 'daily_active_players') expect(byKey(r[key], sortKey)).toEqual(byKey(before[key], sortKey));
        else expect(r[key]).toEqual(before[key]);
      }
      expect(r.notes).toMatchObject(before.notes);

      // Bot-only matches (burn-in history), bots signing up and rows with no seats are nobody's games: the report
      // does not move.
      const lateBot = await user('AR', { ai: true, daysOld: 1 });
      await match('ranked', 'ranked_sim', 2, [{ user: bot }, { user: bot2 }], { winner: bot });
      await match('ranked', 'ranked_sim', 9, [{ user: lateBot }, { user: bot2 }], { winner: lateBot });
      await match('auction', 'auction', 3, [{ user: bot, placement: 1 }, { user: bot2, placement: 2 }], { winner: bot });
      await match('auction', 'auction', 3, []);
      const [{ r: withBots }] = await sql`SELECT hq.growth_report(7) AS r`;
      expect({ ...withBots, generated_at: null }).toEqual({ ...r, generated_at: null });
      // The classic-match metric counts the BR guests as lost: only the five no-country guests came back (5 of 66).
      expect(r.first_game_comeback.find((g: any) => g.game === 'auction:auction'))
        .toEqual({ game: 'auction:auction', new_players: 66, came_back_next_day_pct: 8, first_match_abandoned_pct: 0 });

      const row = (country: string, game: string, result: string, guest: boolean, n: number, match: number, any: number) => ({
        country, first_game: game, first_match_result: result, is_guest: guest, new_players: n,
        came_back_match_next_day_pct: match, came_back_any_game_next_day_pct: any,
      });
      const pooled = {
        country: 'other', first_game: 'other', first_match_result: 'other', is_guest: null, new_players: 9,
        came_back_match_next_day_pct: null, came_back_any_game_next_day_pct: null,
      };
      const cellKey = (x: any) => [x.country, x.first_game, x.first_match_result, x.is_guest].join('|');
      const cells = (rows: any[]) => [...rows].sort((p, q) => cellKey(p).localeCompare(cellKey(q)));
      expect(r.first_game_breakdown).toBeTruthy();
      expect(cells(r.first_game_breakdown)).toEqual(cells([
        row('BR', 'auction:auction', 'lost_to_bot', true, 10, 0, 100),
        row('TR', 'friendly:football_grid', 'won', false, 10, 0, 0),
        row('DE', 'ranked:ranked_sim', 'left', false, 10, 100, 100),
        row('FR', 'friendly:football_grid', 'lost_to_human', false, 10, 0, 0),
        row('FR', 'friendly:friendly_party_quiz', 'left', false, 10, 0, 0),
        row('TR', 'auction:auction', 'draw', false, 10, 0, 0),
        row('DE', 'auction:auction', 'won', false, 10, 0, 0),
        row('GB', 'auction:auction', 'lost_to_human', false, 10, 0, 0),
        row('US', 'auction:auction', 'lost_to_bot', false, 10, 0, 0),
        row('US', 'friendly:football_grid', 'left', false, 10, 0, 0),
        row('GB', 'ranked:ranked_sim', 'draw', false, 10, 0, 0),
        row('other', 'ranked:ranked_sim', 'lost_to_bot', false, 10, 0, 100),
        row('?', 'auction:auction', 'lost_to_bot', true, 10, 50, 50),
        pooled,
      ]));
      expect(r.first_game_breakdown.at(-1)).toEqual(pooled);
      expect(r.first_game_breakdown.slice(0, -1).every((x: any) => x.new_players >= 10)).toBe(true);

      expect(r.auction_recording_check).toEqual({
        matches: 68, by_status: { completed: 67, abandoned: 1 }, with_ended_at: 67, completed_without_ended_at: 1, median_minutes: 0,
      });
      for (const key of ['first_game_breakdown', 'first_match_result', 'auction_recording_check']) expect(typeof r.notes[key]).toBe('string');
      // Aggregates only: no ids anywhere in the report.
      expect(JSON.stringify(r)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);

      // A read-only caller cannot refresh a missing activity rollup: the any-game rate is unknown, not 0.
      await sql`DELETE FROM hq.activity_days`;
      await sql`UPDATE hq.activity_rollup_state SET computed_from = NULL, complete_through = NULL, refreshed_at = NULL`;
      const ro = await sql.begin('read only', async (tx: any) => (await tx`SELECT hq.growth_report(7) AS r`)[0].r);
      expect(ro.first_game_breakdown.find((x: any) => x.country === 'BR'))
        .toMatchObject({ new_players: 10, came_back_match_next_day_pct: 0, came_back_any_game_next_day_pct: null });

      // No new players' matches: still an (empty) array.
      await sql`DELETE FROM public.match_players`;
      await sql`DELETE FROM public.matches`;
      const [{ r: empty }] = await sql`SELECT hq.growth_report(7) AS r`;
      expect(empty.first_game_breakdown).toEqual([]);
      expect(empty.auction_recording_check).toEqual({
        matches: 0, by_status: {}, with_ended_at: 0, completed_without_ended_at: 0, median_minutes: null,
      });
    });

    it('cost report: the invoice ledger by month, what the database measures, HQ runs; agents only read it', async () => {
      await sql`DELETE FROM hq.costs`;
      // Last month in Tbilisi, so the window never ages out of the report.
      const [{ last }] = await sql`SELECT (date_trunc('month', now() AT TIME ZONE 'Asia/Tbilisi') - interval '1 month')::date::text AS last`;
      await sql`INSERT INTO hq.costs (service, month, kind, amount_cents, plan, usage, source)
                VALUES ('Supabase', ${last}::date, 'invoice', 61000, 'Pro', ${sql.json({ db_gb: 13 })}, 'invoice'),
                       ('Railway', ${last}::date, 'invoice', 4500, null, '{}', 'invoice'),
                       ('Supabase', '2020-01-01', 'invoice', 100, null, '{}', 'too old')`;
      await expect(sql`INSERT INTO hq.costs (service, month, amount_cents) VALUES ('X', ${last}::date + 14, 1)`).rejects.toThrow(/check/);
      await expect(sql`INSERT INTO hq.costs (service, month, kind, amount_cents) VALUES ('Railway', ${last}::date, 'invoice', 1)`).rejects.toThrow(/duplicate/);
      const [{ r }] = await sql`SELECT hq.cost_report(6) AS r`;
      expect(r.ledger.map((x: any) => [x.service, x.amount_cents])).toEqual([['Supabase', 61000], ['Railway', 4500]]);
      expect(r.ledger[0].usage).toEqual({ db_gb: 13 });
      expect(r.monthly_totals).toEqual([{ month: last, currency: 'USD', kind: 'invoice', amount_cents: 65500, services: 2 }]);
      // A text-heavy table's out-of-line (TOAST) data counts as table, not index.
      await sql`CREATE TABLE IF NOT EXISTS public.t_cost_toast (id int PRIMARY KEY, body text)`;
      await sql`INSERT INTO public.t_cost_toast SELECT g, (SELECT string_agg(md5(random()::text), '') FROM generate_series(1, 400)) FROM generate_series(1, 400) g ON CONFLICT DO NOTHING`;
      const [{ r: r2 }] = await sql`SELECT hq.cost_report(6) AS r`;
      const toast = r2.database.largest_tables.find((t: any) => t.table === 'public.t_cost_toast');
      if (toast) expect(toast.table_bytes).toBeGreaterThan(toast.index_bytes);
      await sql`DROP TABLE public.t_cost_toast`;
      for (const role of ['anon', 'authenticated']) {
        const [{ exists }] = await sql`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${role}) AS exists`;
        if (!exists) continue;
        await expect(sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${role}`);
          await tx`SELECT count(*) FROM hq.costs`;
        })).rejects.toThrow(/permission denied/);
      }
      expect(r.database.bytes).toBeGreaterThan(0);
      expect(r.database.largest_tables.length).toBeGreaterThan(0);
      expect(Array.isArray(r.hq_agents)).toBe(true);
      expect(Array.isArray(r.storage)).toBe(true);
      const [m] = await sql`SELECT status, tier, tools FROM hq.members WHERE slug = 'cost-optimizer'`;
      expect(m).toEqual({ status: 'paused', tier: 'read', tools: ['costs', 'metrics', 'web'] });
      await sql`DELETE FROM hq.costs`;
    });

    it('health snapshot: aggregates only, against a week ago', async () => {
      await sql`DELETE FROM public.match_players`;
      await sql`DELETE FROM public.matches`;
      const [{ h: base }] = await sql`SELECT hq.health_snapshot() AS h`;
      const [{ id: person }] = await sql`INSERT INTO public.users (nickname) VALUES ('t-health-person') RETURNING id`;
      const [{ id: bot }] = await sql`INSERT INTO public.users (nickname, is_ai) VALUES ('t-health-bot', true) RETURNING id`;
      const [{ id: bot2 }] = await sql`INSERT INTO public.users (nickname, is_ai) VALUES ('t-health-bot2', true) RETURNING id`;
      const [{ id: seed }] = await sql`INSERT INTO public.users (nickname, is_seed, created_at)
        VALUES ('t-health-seed', true, now() - interval '7 days 10 minutes') RETURNING id`;
      const seated = async (status: string, ago: string, seats: string[]) => {
        const [{ id }] = await sql`INSERT INTO public.matches (status, started_at) VALUES (${status}, now() - ${ago}::interval) RETURNING id`;
        for (const user of seats) await sql`INSERT INTO public.match_players (match_id, user_id) VALUES (${id}, ${user})`;
      };
      await seated('completed', '5 minutes', [person, bot]);
      await seated('abandoned', '10 minutes', [person]);
      await seated('completed', '7 days 10 minutes', [person]);
      // Bot-only matches (burn-in history) and matches with no seats never count, in either window.
      await seated('completed', '6 minutes', [bot, bot2]);
      await seated('abandoned', '11 minutes', [bot]);
      await seated('completed', '7 days 12 minutes', [bot, bot2]);
      await seated('completed', '7 minutes', [seed]);
      await seated('completed', '8 minutes', []);
      const [{ h }] = await sql`SELECT hq.health_snapshot() AS h`;
      expect(h).toMatchObject({ matches_30m: 2, matches_30m_week_ago: 1, matches_abandoned_60m: 1, matches_60m: 2 });
      expect(h.games).toMatchObject({ 'classic:?': [2, 1], grid: [0, 0] });
      // Signups: people only, never a bot or a seed filler.
      await sql`INSERT INTO public.users (nickname, is_ai, created_at) VALUES ('t-health-bot3', true, now() - interval '7 days 5 minutes')`;
      const [{ h: hw }] = await sql`SELECT hq.health_snapshot() AS h`;
      expect(hw.signups_60m - base.signups_60m).toBe(1);
      expect(hw.signups_60m_week_ago - base.signups_60m_week_ago).toBe(0);
      await sql`DELETE FROM public.match_players`;
      await sql`DELETE FROM public.users WHERE nickname LIKE 't-health-%'`;
      await sql`INSERT INTO public.room_matches (started_at, game) VALUES (now() - interval '5 minutes', 'tenable'), (now() - interval '7 days 5 minutes', 'imposter')`;
      const [{ h: h2 }] = await sql`SELECT hq.health_snapshot() AS h`;
      expect(h2.games).toMatchObject({ 'rooms:tenable': [1, 0], 'rooms:imposter': [0, 1] });
      await sql`DELETE FROM public.room_matches`;
      expect(Object.keys(h)).toEqual(expect.arrayContaining(['connections', 'max_connections', 'idle_in_txn_over_60s', 'longest_active_query_s', 'waiting_on_locks', 'db', 'signups_60m']));
      const [sentinel] = await sql`SELECT status, tier, tools FROM hq.members WHERE slug = 'sentinel'`;
      expect(sentinel).toMatchObject({ status: 'paused', tier: 'read' });
      await sql`DELETE FROM public.matches`;
    });

    it('progress updates reach the people who chat with the director, capped per day', async () => {
      expect((await sql`SELECT hq.director_post_update(${director}, null, 'Started the review') AS n`)[0].n).toBe(0);
      await sql`SELECT * FROM hq.director_chat_send(${founder}, 'hi')`;
      expect((await sql`SELECT hq.director_post_update(${director}, null, 'Started the review') AS n`)[0].n).toBe(1);
      const [m] = await sql`SELECT recipient_id, kind, channel FROM hq.messages WHERE author_id = ${director} ORDER BY id DESC LIMIT 1`;
      expect(m).toEqual({ recipient_id: founder, kind: 'comment', channel: 'director' });
    });

    it('a follow-up joins the queued chat turn or starts one', async () => {
      const a = (await sql`SELECT hq.director_chat_followup(${founder}, 'GPT answered #12') AS t`)[0].t;
      const b = (await sql`SELECT hq.director_chat_followup(${founder}, '#13 finished') AS t`)[0].t;
      expect(b).toBe(a);
      expect((await sql`SELECT body FROM hq.tasks WHERE id = ${a}`)[0].body).toBe('GPT answered #12\n\n#13 finished');
    });

    it('a merged chat hands its pending notes and depth to the surviving one', async () => {
      const kinds = sql`ARRAY['task','standup','proposal','chat','brief']`;
      await sql`SELECT hq.director_chat_followup(${founder}, 'GPT answered #12', 2)`;
      const [a] = await sql`SELECT * FROM hq.claim_next_task('w1', false, ${kinds})`;
      const [{ task_id: b }] = await sql`SELECT * FROM hq.director_chat_send(${founder}, 'and?')`;
      await sql`SELECT hq.finish_task(${a.id}, ${a.claim_token}, 'todo', null, true)`;
      const [row] = await sql`SELECT body, depth FROM hq.tasks WHERE id = ${b}`;
      expect(row).toEqual({ body: 'GPT answered #12', depth: 2 });
    });

    it('briefs reach the founder even after the daily update allowance is used', async () => {
      await sql`SELECT * FROM hq.director_chat_send(${founder}, 'hi')`;
      const [t] = await sql`INSERT INTO hq.tasks (title, kind, status, assignee_id) VALUES ('r', 'task', 'done', ${director}) RETURNING id`;
      const [b] = await sql`INSERT INTO hq.tasks (title, kind, status, assignee_id) VALUES ('Morning brief', 'brief', 'done', ${director}) RETURNING id`;
      for (let i = 0; i < 40; i++) await sql`SELECT hq.director_post_update(${director}, ${t.id}, ${`note ${i}`})`;
      expect((await sql`SELECT hq.director_post_update(${director}, ${t.id}, 'one more') AS n`)[0].n).toBe(0);
      expect((await sql`SELECT hq.director_post_update(${director}, ${b.id}, 'the brief', true) AS n`)[0].n).toBe(1);
    });

    it('automatic deliveries are idempotent per key', async () => {
      await sql`SELECT * FROM hq.director_chat_send(${founder}, 'hi')`;
      const [t] = await sql`INSERT INTO hq.tasks (title, kind, status, assignee_id) VALUES ('r', 'task', 'done', ${director}) RETURNING id`;
      const post = () => sql`SELECT hq.director_post_update(${director}, ${t.id}, 'Done: r', false, 'k1') AS n`.then((r) => r[0].n);
      expect(await post()).toBe(1);
      expect(await post()).toBe(0);
      const deliver = () => sql`SELECT hq.deliver_message(${t.id}, ${agentA}, ${director}, 'Answer', 'a1') AS ok`.then((r) => r[0].ok);
      expect(await deliver()).toBe(true);
      expect(await deliver()).toBe(false);
      const fu = () => sql`SELECT hq.director_chat_followup(${founder}, 'GPT answered #3', 0, 'f1') AS t`.then((r) => r[0].t);
      await fu();
      expect(await fu()).toBeNull();
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM hq.tasks WHERE kind = 'chat' AND body LIKE '%GPT answered #3%'`;
      expect(n).toBe(1);
    });

    it('a long backlog of founder messages gets another chat turn', async () => {
      const kinds = sql`ARRAY['task','standup','proposal','chat','brief']`;
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push((await sql`SELECT * FROM hq.director_chat_send(${founder}, ${`m${i}`})`)[0].message_id);
      const [run] = await sql`SELECT * FROM hq.claim_next_task('w1', false, ${kinds})`;
      await sql`SELECT hq.finish_chat(${run.id}, ${run.claim_token}, 'answered the first two', ${ids[1]})`;
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM hq.tasks WHERE kind = 'chat' AND status = 'todo'`;
      expect(n).toBe(1);
    });

    it('notes keep the newest text when they outgrow the limit', async () => {
      await sql`SELECT hq.director_chat_followup(${founder}, ${'x'.repeat(7999)})`;
      await sql`SELECT hq.director_chat_followup(${founder}, 'NEWEST')`;
      const [{ body }] = await sql`SELECT body FROM hq.tasks WHERE kind = 'chat' AND status = 'todo'`;
      expect(body.endsWith('NEWEST')).toBe(true);
      expect(body.length).toBe(8000);
    });

    it('cancels open research work on the version it read, never founder items or act-agent work', async () => {
      const run = await directorRun();
      const version = async (id: string) => (await sql`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${id}`)[0].v as string;
      const cancel = async (id: string, note: string | null = 'founder said drop it') =>
        (await sql`SELECT hq.director_cancel_task(${director}, ${run.id}, ${run.claim_token}, ${id}, ${await version(id)}::text::timestamptz, ${note}) AS s`)[0].s;
      const t = await newTask(agentA);
      await expect(cancel(t.id, ' ')).rejects.toThrow(/say why/);
      expect(await cancel(t.id)).toBe('cancelled');
      expect((await sql`SELECT body FROM hq.messages WHERE task_id = ${t.id}`)[0].body).toBe('Cancelled: founder said drop it');

      const up = await newTask(agentA);
      await sql`UPDATE hq.tasks SET escalated_at = now() WHERE id = ${up.id}`;
      await expect(cancel(up.id)).rejects.toThrow(/waiting for the founder/);
      await sql`UPDATE hq.members SET tier = 'act' WHERE id = ${agentB}`;
      const act = await newTask(agentB);
      await expect(cancel(act.id)).rejects.toThrow(/only the founder cancels/);
      await expect(cancel(run.id)).rejects.toThrow(/task you are running/);
      const theirs = await newTask(founder);
      await expect(cancel(theirs.id)).rejects.toThrow(/people decide their own work/);
      const idea = await proposal(agentA);
      expect(await cancel(idea.id)).toBe('cancelled');
      expect((await sql`SELECT director_decision FROM hq.tasks WHERE id = ${idea.id}`)[0].director_decision).toBe('declined');
      await sql`UPDATE hq.tasks SET status = 'cancelled', claim_token = NULL WHERE id = ${run.id}`;
      const late = await newTask(agentA);
      await expect(cancel(late.id)).rejects.toThrow(/no longer holds its task/);
    });

    it('runs the board: reassign, park, resume, block, unblock and priority, within the same fences', async () => {
      const run = await directorRun();
      const version = async (id: string) => (await sql`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${id}`)[0].v as string;
      const update = async (id: string, action: string, opts: { to?: string; priority?: number; note?: string } = {}) =>
        (await sql`SELECT hq.director_update_task(${director}, ${run.id}, ${run.claim_token}, ${id},
          ${await version(id)}::text::timestamptz, ${action}, ${opts.note ?? 'agent is off'},
          ${opts.to ?? null}::uuid, ${opts.priority ?? null}::smallint) AS s`)[0].s;
      const row = async (id: string) => (await sql`SELECT status, assignee_id, priority, attempts, claim_token FROM hq.tasks WHERE id = ${id}`)[0];

      const t = await newTask(agentA, { status: 'blocked' });
      await sql`UPDATE hq.tasks SET attempts = 3 WHERE id = ${t.id}`;
      expect(await update(t.id, 'unblock')).toBe('todo');
      expect((await row(t.id)).attempts).toBe(0);
      expect(await update(t.id, 'reassign', { to: agentB })).toBe('todo');
      expect((await row(t.id)).assignee_id).toBe(agentB);
      const [handoff] = await sql`SELECT body FROM hq.messages WHERE task_id = ${t.id} AND recipient_id = ${agentB}`;
      expect(handoff.body).toMatch(/^New for you: #\d+ t — agent is off/);
      await expect(update(t.id, 'reassign', { to: agentB })).rejects.toThrow(/already assigned/);
      expect(await update(t.id, 'park')).toBe('backlog');
      await expect(update(t.id, 'park')).rejects.toThrow(/already parked/);
      expect(await update(t.id, 'resume')).toBe('todo');
      expect(await update(t.id, 'priority', { priority: 1 })).toBe('todo');
      expect((await row(t.id)).priority).toBe(1);
      await expect(update(t.id, 'priority', { priority: 0 })).rejects.toThrow(/ask the founder for urgent/);
      expect(await update(t.id, 'block')).toBe('blocked');
      await expect(update(t.id, 'explode')).rejects.toThrow(/unknown action/);
      await expect(update(t.id, 'unblock', { note: ' ' })).rejects.toThrow(/say why/);

      // Taking running work away fences the run.
      const running = await newTask(agentA, { status: 'in_progress' });
      await sql`UPDATE hq.tasks SET claim_token = gen_random_uuid(), claimed_by = 'w1', claimed_at = now() WHERE id = ${running.id}`;
      expect(await update(running.id, 'reassign', { to: agentB })).toBe('todo');
      expect((await row(running.id)).claim_token).toBeNull();

      await expect(update(t.id, 'reassign', { to: founder })).rejects.toThrow(/not a person/);
      await sql`UPDATE hq.members SET tier = 'act' WHERE id = ${agentA}`;
      await expect(update(t.id, 'reassign', { to: agentA })).rejects.toThrow(/only the founder gives it work/);
      const up = await newTask(agentB);
      await sql`UPDATE hq.tasks SET escalated_at = now() WHERE id = ${up.id}`;
      await expect(update(up.id, 'park')).rejects.toThrow(/waiting for the founder/);
      const theirs = await newTask(founder);
      await expect(update(theirs.id, 'park')).rejects.toThrow(/people decide their own work/);
      await expect(update(run.id, 'park')).rejects.toThrow(/task you are running/);
      const idea = await proposal(agentB);
      await expect(update(idea.id, 'park')).rejects.toThrow(/only open tasks/);
      const stale = await newTask(agentB);
      await expect(
        sql`SELECT hq.director_update_task(${director}, ${run.id}, ${run.claim_token}, ${stale.id}, now() - interval '1 day', 'park', 'x')`,
      ).rejects.toThrow(/changed since you read it/);
      const [ev] = await sql`SELECT count(*)::int AS n FROM hq.events WHERE type = 'director_updated'`;
      expect(ev.n).toBe(7);
    });

    it('never moves act-agent work, never restarts a safety stop, and manages approved ideas', async () => {
      const run = await directorRun();
      const version = async (id: string) => (await sql`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${id}`)[0].v as string;
      const update = async (id: string, action: string, to: string | null = null) =>
        (await sql`SELECT hq.director_update_task(${director}, ${run.id}, ${run.claim_token}, ${id},
          ${await version(id)}::text::timestamptz, ${action}, 'why', ${to}::uuid, NULL::smallint) AS s`)[0].s;

      // Act-agent work (even parked and already approved) stays with the founder.
      await sql`UPDATE hq.members SET tier = 'act' WHERE id = ${agentB}`;
      const act = await newTask(agentB, { status: 'backlog' });
      await sql`UPDATE hq.tasks SET founder_approved_at = now() WHERE id = ${act.id}`;
      await expect(update(act.id, 'resume')).rejects.toThrow(/only the founder moves its work/);
      await expect(update(act.id, 'reassign', agentA)).rejects.toThrow(/only the founder moves its work/);
      await sql`UPDATE hq.members SET tier = 'read' WHERE id = ${agentB}`;

      // Blocked by failing runs → only the founder restarts it.
      const crashed = await newTask(agentA, { status: 'blocked' });
      await sql`UPDATE hq.tasks SET attempts = 3 WHERE id = ${crashed.id}`;
      await sql`INSERT INTO hq.runs (member_id, task_id, status, started_at) VALUES
        (${agentA}, ${crashed.id}, 'succeeded', now() - interval '2 hours'),
        (${agentA}, ${crashed.id}, 'timeout', now() - interval '1 hour')`;
      await expect(update(crashed.id, 'unblock')).rejects.toThrow(/stopped itself after failed runs/);
      await expect(update(crashed.id, 'reassign', agentB)).rejects.toThrow(/stopped itself after failed runs/);
      await expect(update(crashed.id, 'park')).rejects.toThrow(/stopped itself after failed runs/);
      // Blocked because the agent said it is waiting on something → the Director may lift it.
      const waiting = await newTask(agentA, { status: 'blocked' });
      await sql`INSERT INTO hq.runs (member_id, task_id, status, started_at) VALUES (${agentA}, ${waiting.id}, 'succeeded', now())`;
      expect(await update(waiting.id, 'unblock')).toBe('todo');

      // Parked work handed to someone else starts with fresh attempts.
      const parked = await newTask(agentA, { status: 'backlog' });
      await sql`UPDATE hq.tasks SET attempts = 3 WHERE id = ${parked.id}`;
      expect(await update(parked.id, 'reassign', agentB)).toBe('backlog');
      expect((await sql`SELECT attempts FROM hq.tasks WHERE id = ${parked.id}`)[0].attempts).toBe(0);

      // An approved idea is ordinary work; a pending one is not.
      const idea = await proposal(agentA);
      await expect(update(idea.id, 'park')).rejects.toThrow(/only open tasks/);
      await sql`UPDATE hq.tasks SET status = 'todo' WHERE id = ${idea.id}`;
      expect(await update(idea.id, 'park')).toBe('backlog');

      // A run fenced by a park can no longer finish the task.
      const busy = await newTask(agentA, { status: 'in_progress' });
      const [{ claim_token: tok }] = await sql`UPDATE hq.tasks SET claim_token = gen_random_uuid(), claimed_by = 'w1', claimed_at = now()
        WHERE id = ${busy.id} RETURNING claim_token`;
      expect(await update(busy.id, 'park')).toBe('backlog');
      const [{ ok }] = await sql`SELECT hq.finish_task(${busy.id}, ${tok}, 'done', 'late result') AS ok`;
      expect(ok).toBe(false);
      expect((await sql`SELECT status FROM hq.tasks WHERE id = ${busy.id}`)[0].status).toBe('backlog');
    });

    describe('builds', () => {
      let builder: string;
      let alfred: string;
      beforeEach(async () => {
        await sql`DELETE FROM hq.build_jobs`;
        await sql`DELETE FROM hq.build_requests`;
        await sql`DELETE FROM hq.members WHERE slug = 't-alfred'`;
        [{ id: builder }] = await sql`UPDATE hq.members SET status = 'active' WHERE slug = 'builder' RETURNING id`;
        await sql`UPDATE hq.members SET is_founder = true WHERE id = ${founder}`;
        [{ id: alfred }] = await sql`INSERT INTO hq.members (slug, kind, name, runtime) VALUES ('t-alfred', 'human', 'Alfred', 'none') RETURNING id`;
      });
      const submit = async (human: string, title = 'New mode') =>
        (await sql`SELECT * FROM hq.submit_build_request(${human}, ${title}, 'Spec: build it', 'game_mode', ${['web', 'backend']})`)[0] as Record<string, any>;
      const version = async (id: string) => (await sql`SELECT updated_at::text AS v FROM hq.build_requests WHERE id = ${id}`)[0].v as string;
      const decide = async (run: { id: string; claim_token: string }, id: string, decision: string, spec: string | null = null) =>
        (await sql`SELECT hq.director_decide_build(${director}, ${run.id}, ${run.claim_token}, ${id}, ${await version(id)}::text::timestamptz, ${decision}, 'looks right', ${spec}) AS s`)[0].s;

      it('only the founder or an allowed teammate can ask; the Director gets a review task', async () => {
        await expect(submit(alfred)).rejects.toThrow(/only the founder/);
        await sql`UPDATE hq.members SET can_request_builds = true WHERE id = ${alfred}`;
        const r = await submit(alfred);
        expect(r).toMatchObject({ status: 'submitted', repos: ['backend', 'web'] });
        const [t] = await sql`SELECT assignee_id, status, ref FROM hq.tasks WHERE id = ${r.review_task_id}`;
        expect(t).toMatchObject({ assignee_id: director, status: 'todo' });
        expect(t.ref.build_request).toBe(r.id);
      });

      it('a request can name its game; a malformed game id is refused, and a 5-argument call still works', async () => {
        const [r] = await sql`SELECT * FROM hq.submit_build_request(${founder}, 'Turn timer', 'Spec: build it', 'feature', ${['web']}, 'football_draft')`;
        expect(r.game).toBe('football_draft');
        const [ev] = await sql`SELECT data FROM hq.events WHERE type = 'build_requested' ORDER BY id DESC LIMIT 1`;
        expect(ev.data.game).toBe('football_draft');
        expect((await submit(founder)).game).toBeNull();
        const [blank] = await sql`SELECT * FROM hq.submit_build_request(${founder}, 'Blank game', 'Spec: build it', 'feature', ${['web']}, '  ')`;
        expect(blank.game).toBeNull();
        await expect(sql`SELECT * FROM hq.submit_build_request(${founder}, 'Bad', 'Spec: build it', 'feature', ${['web']}, 'Drop Table')`).rejects.toThrow(/check constraint/);
      });

      it('approving makes one job for the Builder with the edited spec; caps and requester checks hold', async () => {
        const run = await directorRun();
        const r = await submit(founder);
        expect(await decide(run, r.id, 'approve', 'Spec: build it, smaller')).toBe('approved');
        const [j] = await sql`SELECT * FROM hq.build_jobs WHERE request_id = ${r.id}`;
        expect(j).toMatchObject({ stage: 'queued', spec: 'Spec: build it, smaller' });
        const [bt] = await sql`SELECT assignee_id, status, founder_approved_at FROM hq.tasks WHERE id = ${j.task_id}`;
        expect(bt).toMatchObject({ assignee_id: builder, status: 'todo', founder_approved_at: null });
        // A builder task is never taken by the HQ worker: its runtime claims it.
        expect(await claim()).toBeUndefined();
        await expect(decide(run, r.id, 'approve')).rejects.toThrow(/not waiting for a decision/);
        // No daily limit (founder 12 Nov): the ninth today is approved too.
        for (const n of [2, 3, 4, 5, 6, 7, 8, 9]) expect(await decide(run, (await submit(founder, `mode ${n}`)).id, 'approve')).toBe('approved');
        // A requester who lost the right can't have a request approved.
        await sql`UPDATE hq.members SET can_request_builds = true WHERE id = ${alfred}`;
        const fromAlfred = await submit(alfred, 'alfred mode');
        await sql`UPDATE hq.members SET can_request_builds = false WHERE id = ${alfred}`;
        await sql`DELETE FROM hq.build_jobs`;
        await expect(decide(run, fromAlfred.id, 'approve')).rejects.toThrow(/may no longer ask/);
        expect(await decide(run, fromAlfred.id, 'decline')).toBe('declined');
      });

      it('builds run in parallel up to the slots, and a lapsed build is taken back before new ones start', async () => {
        const run = await directorRun();
        const reqs = [];
        for (const t of ['p1', 'p2', 'p3']) reqs.push(await submit(founder, t));
        for (const r of reqs) await decide(run, r.id, 'approve');
        await sql`UPDATE hq.settings SET build_slots = 2`;
        const [a] = await sql`SELECT * FROM hq.build_claim('w-1')`;
        const [b] = await sql`SELECT * FROM hq.build_claim('w-2')`;
        expect([a.request_id, b.request_id]).toEqual([reqs[0].id, reqs[1].id]);
        expect((await sql`SELECT id FROM hq.build_claim('w-3')`)[0].id).toBeNull();
        await sql`UPDATE hq.build_jobs SET lease_until = now() - interval '1 minute' WHERE id = ${b.id}`;
        const [c] = await sql`SELECT * FROM hq.build_claim('w-3')`;
        expect(c.id).toBe(b.id);
        expect((await sql`SELECT count(*)::int AS n FROM hq.build_jobs WHERE stage = 'queued'`)[0].n).toBe(1);
        await sql`UPDATE hq.settings SET build_slots = 3`;
        expect((await sql`SELECT * FROM hq.build_claim('w-4')`)[0].request_id).toBe(reqs[2].id);
        await sql`UPDATE hq.settings SET build_slots = 2`;
        // A build waiting on its review hands the lease back with a retry time: nobody retakes it before then.
        expect((await sql`SELECT hq.build_release(${a.id}, ${a.lease_token}, interval '3 minutes') AS ok`)[0].ok).toBe(true);
        expect((await sql`SELECT id FROM hq.build_claim('w-5')`)[0].id).toBeNull();
        await sql`UPDATE hq.build_jobs SET lease_until = now() - interval '1 second' WHERE id = ${a.id}`;
        expect((await sql`SELECT * FROM hq.build_claim('w-5')`)[0].id).toBe(a.id);
        // The old two-argument call still works (released now).
        const [a2] = await sql`SELECT lease_token FROM hq.build_jobs WHERE id = ${a.id}`;
        expect((await sql`SELECT hq.build_release(${a.id}, ${a2.lease_token}) AS ok`)[0].ok).toBe(true);
      });

      it('the Builder holds one job by a lease; writes need the token; cancelling fences it', async () => {
        const run = await directorRun();
        const a = await submit(founder, 'first');
        const b = await submit(founder, 'second');
        await decide(run, a.id, 'approve');
        await decide(run, b.id, 'approve');
        const [j] = await sql`SELECT * FROM hq.build_claim('box-1')`;
        expect(j).toMatchObject({ stage: 'building', lease_owner: 'box-1' });
        // One build per slot: with one slot a live lease is not taken and nothing else starts.
        await sql`UPDATE hq.settings SET build_slots = 1`;
        expect((await sql`SELECT id FROM hq.build_claim('box-2')`)[0].id).toBeNull();
        await sql`UPDATE hq.settings SET build_slots = 2`;
        const step = await sql`SELECT * FROM hq.build_checkpoint(${j.id}, ${j.lease_token}, 'testing', '{"step":3}'::jsonb, '{"tests":"ok"}'::jsonb, 'tests pass', 2)`;
        expect(step[0]).toMatchObject({ stage: 'testing', runs_used: 2 });
        await expect(sql`SELECT hq.build_checkpoint(${j.id}, gen_random_uuid(), 'rating')`).rejects.toThrow(/no longer yours/);
        await expect(sql`SELECT hq.build_checkpoint(${j.id}, ${j.lease_token}, 'reviewing')`).rejects.toThrow(/moves forward/);
        // A lapsed lease is taken back with a new token.
        await sql`UPDATE hq.build_jobs SET lease_until = now() - interval '1 minute' WHERE id = ${j.id}`;
        const [again] = await sql`SELECT * FROM hq.build_claim('box-2')`;
        expect(again.id).toBe(j.id);
        expect(again.lease_token).not.toBe(j.lease_token);
        await expect(sql`SELECT hq.build_finish(${j.id}, ${j.lease_token}, 'ready_to_publish', 'done')`).rejects.toThrow(/no longer yours/);
        // Only the founder or the Director stops a build; then nothing can move it.
        await expect(sql`SELECT hq.cancel_build(${alfred}, ${j.id}, 'stop')`).rejects.toThrow(/only the founder or the Director/);
        await sql`SELECT hq.cancel_build(${founder}, ${j.id}, 'wrong idea')`;
        expect((await sql`SELECT id FROM hq.build_heartbeat(${j.id}, ${again.lease_token})`)[0].id).toBeNull();
        await expect(sql`SELECT hq.build_checkpoint(${j.id}, ${again.lease_token}, 'rating')`).rejects.toThrow(/no longer yours/);
        // The next queued build starts.
        const [next] = await sql`SELECT * FROM hq.build_claim('box-1')`;
        expect(next.request_id).toBe(b.id);
        const [done] = await sql`SELECT * FROM hq.build_finish(${next.id}, ${next.lease_token}, 'ready_to_publish', 'Built and tested')`;
        expect(done.stage).toBe('ready_to_publish');
        const [handed] = await sql`SELECT status, result, escalated_at FROM hq.tasks WHERE id = ${next.task_id}`;
        expect(handed).toMatchObject({ status: 'done', result: 'Built and tested' });
        // A hand-in is Romero's; the founder sees the build once its PR is open (build_published).
        expect(handed.escalated_at).toBeNull();
      });

      it('a handed-in build is published once (draft PRs recorded) or fails publishing; a cancelled one never', async () => {
        const run = await directorRun();
        await decide(run, (await submit(founder, 'pub')).id, 'approve');
        const [j] = await sql`SELECT * FROM hq.build_claim('box-1')`;
        await expect(sql`SELECT * FROM hq.build_published(${j.id}, ${sql.json([{ repo: 'web', url: 'https://x/1' }])})`).rejects.toThrow(/not waiting to be published/);
        await sql`SELECT * FROM hq.build_finish(${j.id}, ${j.lease_token}, 'ready_to_publish', 'built')`;
        const [p] = await sql`SELECT * FROM hq.build_published(${j.id}, ${sql.json([{ repo: 'web', url: 'https://github.com/x/pull/1' }])})`;
        expect((await sql`SELECT escalated_at FROM hq.tasks WHERE id = ${j.task_id}`)[0].escalated_at).not.toBeNull();
        expect(p.stage).toBe('published');
        expect(p.evidence.prs[0].url).toBe('https://github.com/x/pull/1');
        const [msg] = await sql`SELECT body FROM hq.messages WHERE task_id = ${j.task_id} ORDER BY id DESC LIMIT 1`;
        expect(msg.body).toMatch(/Draft PRs to staging[\s\S]*web: https:\/\/github.com\/x\/pull\/1/);
        await expect(sql`SELECT * FROM hq.build_published(${j.id}, ${sql.json([{ repo: 'web', url: 'u' }])})`).rejects.toThrow(/not waiting to be published/);
        await expect(sql`SELECT * FROM hq.build_publish_failed(${j.id}, 'x')`).rejects.toThrow(/not waiting to be published/);
      });

      it('the Director starts a build himself with what he verified, linked to the task it fixes; caps hold', async () => {
        const run = await directorRun();
        const source = await newTask(agentA);
        const start = (title: string, evidence = 'Reproduced on prod: 0 of 12 ratings have comments; the prompt never asks why after 1-3 stars.', src: string | null = null) =>
          sql`SELECT * FROM hq.director_start_build(${director}, ${run.id}, ${run.claim_token}, ${title}, 'Spec: ask what went wrong after 1-3 stars', 'feature', ${['web', 'backend']}, ${evidence}, ${src}::uuid)`;
        await expect(start('short evidence', 'trust me')).rejects.toThrow(/say what you verified/);
        const [j] = await start('Ask why after low ratings', undefined, source.id);
        expect(j.stage).toBe('queued');
        const [req] = await sql`SELECT requested_by, status, director_note FROM hq.build_requests WHERE id = ${j.request_id}`;
        expect(req).toMatchObject({ requested_by: director, status: 'approved' });
        expect(req.director_note).toBe('Started by the Director after verifying the problem (evidence in HQ).');
        expect((await sql`SELECT body FROM hq.messages WHERE task_id = ${j.task_id}`)[0].body).toMatch(/^Why: Reproduced on prod/);
        const [bt] = await sql`SELECT assignee_id, parent_id FROM hq.tasks WHERE id = ${j.task_id}`;
        expect(bt).toMatchObject({ assignee_id: builder, parent_id: source.id });
        expect((await sql`SELECT body FROM hq.messages WHERE task_id = ${source.id}`)[0].body).toMatch(/started by .* to fix this/);
        // An idea (even one sent to the founder) that he turns into a build closes as that build.
        const idea = await sql`INSERT INTO hq.tasks (title, status, kind, assignee_id, escalated_at, director_decision) VALUES ('fix idea', 'proposed', 'proposal', ${agentA}, now(), 'escalated') RETURNING id`;
        const [ij] = await start('two', undefined, idea[0].id);
        const [closed] = await sql`SELECT status, escalated_at, result, review_state FROM hq.tasks WHERE id = ${idea[0].id}`;
        expect(closed).toMatchObject({ status: 'done', escalated_at: null, review_state: 'superseded' });
        expect(closed.result).toMatch(/^Became build #\d+/);
        expect((await sql`SELECT parent_id FROM hq.tasks WHERE id = ${ij.task_id}`)[0].parent_id).toBe(idea[0].id);
        // An escalated task he starts a fix for stays open but no longer waits for the founder.
        const bug = await newTask(agentA);
        await sql`UPDATE hq.tasks SET escalated_at = now(), director_decision = 'escalated' WHERE id = ${bug.id}`;
        await start('three', undefined, bug.id);
        expect((await sql`SELECT status, escalated_at FROM hq.tasks WHERE id = ${bug.id}`)[0]).toEqual({ status: 'todo', escalated_at: null });
        // An idea for an agent that changes things keeps its gate: it only gets the message.
        await sql`UPDATE hq.members SET tier = 'act' WHERE id = ${agentB}`;
        const gated = await sql`INSERT INTO hq.tasks (title, status, kind, assignee_id, escalated_at, director_decision) VALUES ('publish idea', 'proposed', 'proposal', ${agentB}, now(), 'escalated') RETURNING id`;
        await start('four', undefined, gated[0].id);
        const [kept] = await sql`SELECT status, escalated_at IS NOT NULL AS up FROM hq.tasks WHERE id = ${gated[0].id}`;
        expect(kept).toEqual({ status: 'proposed', up: true });
        for (const n of ['five', 'six', 'seven', 'eight']) await start(n);
        expect((await start('nine'))[0].stage).toBe('queued');
        // Only the founder (or the Director) can stop it.
        await expect(sql`SELECT hq.cancel_build_request(${alfred}, ${j.request_id}, 'x')`).rejects.toThrow(/only the founder or the requester/);
      });

      it('the Director resolves a task he checked is done; never a person\'s, an act agent\'s or the founder\'s', async () => {
        const run = await directorRun();
        const version = async (id: string) => (await sql`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${id}`)[0].v as string;
        const resolve = async (id: string) =>
          (await sql`SELECT hq.director_update_task(${director}, ${run.id}, ${run.claim_token}, ${id}, ${await version(id)}::text::timestamptz, 'resolve', 'Checked the live page: it shows the new address.') AS s`)[0].s;
        const t = await newTask(agentA, { status: 'blocked' });
        await sql`INSERT INTO hq.runs (member_id, task_id, status, started_at) VALUES (${agentA}, ${t.id}, 'failed', now())`;
        expect(await resolve(t.id)).toBe('done');
        const [row] = await sql`SELECT status, result, review_state, completed_at FROM hq.tasks WHERE id = ${t.id}`;
        expect(row).toMatchObject({ status: 'done', review_state: 'accepted' });
        expect(row.result).toMatch(/^Resolved by .*: Checked the live page/);
        const unassigned = await sql`INSERT INTO hq.tasks (title, status, kind) VALUES ('open', 'todo', 'task') RETURNING id`;
        expect(await resolve(unassigned[0].id)).toBe('done');
        const theirs = await newTask(founder);
        await expect(resolve(theirs.id)).rejects.toThrow(/people decide their own work/);
        await sql`UPDATE hq.members SET tier = 'act' WHERE id = ${agentB}`;
        const act = await newTask(agentB);
        await expect(resolve(act.id)).rejects.toThrow(/only the founder moves its work/);
        const up = await newTask(agentA);
        await sql`UPDATE hq.tasks SET escalated_at = now() WHERE id = ${up.id}`;
        await expect(resolve(up.id)).rejects.toThrow(/waiting for the founder/);
        // GPT's reviews can never be "resolved" into a fake approval.
        const review = await newTask(agentA);
        await sql`UPDATE hq.tasks SET ref = '{"review": true}'::jsonb WHERE id = ${review.id}`;
        await expect(resolve(review.id)).rejects.toThrow(/not resolved by hand/);
        const [{ id: advisor }] = await sql`UPDATE hq.members SET status = 'active' WHERE slug = 'gpt-advisor' RETURNING id`;
        const gptTask = await newTask(advisor);
        await expect(resolve(gptTask.id)).rejects.toThrow(/not resolved by hand/);
      });

      it('works as the service role (what the backend and the Builder use)', async () => {
        const run = await directorRun();
        await sql.begin(async (tx) => {
          await tx`SET LOCAL ROLE service_role`;
          const [r] = await tx`SELECT * FROM hq.submit_build_request(${founder}, 'As service role', 'Spec: build it', 'bug_fix', ${['backend']})`;
          const [{ v }] = await tx`SELECT updated_at::text AS v FROM hq.build_requests WHERE id = ${r.id}`;
          await tx`SELECT hq.director_decide_build(${director}, ${run.id}, ${run.claim_token}, ${r.id}, ${v}::text::timestamptz, 'approve', 'ok')`;
          const [j] = await tx`SELECT * FROM hq.build_claim('box-1')`;
          expect(j.stage).toBe('building');
          await tx`SELECT * FROM hq.build_checkpoint(${j.id}, ${j.lease_token}, 'building', '{}'::jsonb, NULL, NULL, 1)`;
          await tx`SELECT * FROM hq.build_finish(${j.id}, ${j.lease_token}, 'failed', 'could not')`;
          // A released (or finished) lease no longer writes.
          expect((await tx`SELECT hq.build_release(${j.id}, ${j.lease_token}) AS ok`)[0].ok).toBe(false);
        });
      });

      it('a build that uses up its runs is stopped', async () => {
        const run = await directorRun();
        const r = await submit(founder);
        await decide(run, r.id, 'approve');
        const [j] = await sql`SELECT * FROM hq.build_claim('box-1')`;
        await sql`UPDATE hq.build_jobs SET run_limit = 3 WHERE id = ${j.id}`;
        const [stopped] = await sql`SELECT * FROM hq.build_checkpoint(${j.id}, ${j.lease_token}, 'building', NULL, NULL, NULL, 4)`;
        expect(stopped).toMatchObject({ stage: 'failed', lease_token: null });
        expect((await sql`SELECT stage FROM hq.build_jobs WHERE id = ${j.id}`)[0].stage).toBe('failed');
        const [t] = await sql`SELECT status, result, escalated_at FROM hq.tasks WHERE id = ${j.task_id}`;
        expect(t.status).toBe('done');
        expect(t.result).toMatch(/^Build failed: stopped at its run limit/);
        expect(t.escalated_at).toBeNull();
        // The slot is free for the next build.
        const r2 = await submit(founder, 'next');
        await decide(run, r2.id, 'approve');
        expect((await sql`SELECT stage FROM hq.build_claim('box-1')`)[0].stage).toBe('building');
      });

      it('the founder or the requester cancels a request before approval; after, only the founder, which stops the build', async () => {
        await sql`UPDATE hq.members SET can_request_builds = true WHERE id = ${alfred}`;
        const r = await submit(alfred, 'alfred idea');
        await expect(sql`SELECT hq.cancel_build_request(${director}, ${r.id}, 'x')`).rejects.toThrow(/only the founder or the requester/);
        expect((await sql`SELECT hq.cancel_build_request(${alfred}, ${r.id}, 'changed my mind') AS s`)[0].s).toBe('cancelled');
        expect((await sql`SELECT status FROM hq.tasks WHERE id = ${r.review_task_id}`)[0].status).toBe('cancelled');
        const run = await directorRun();
        await expect(decide(run, r.id, 'approve')).rejects.toThrow(/not waiting for a decision/);
        const r2 = await submit(alfred, 'alfred second');
        await decide(run, r2.id, 'approve');
        await expect(sql`SELECT hq.cancel_build_request(${alfred}, ${r2.id}, 'stop')`).rejects.toThrow(/ask the founder or the Director/);
        expect((await sql`SELECT hq.cancel_build_request(${founder}, ${r2.id}, 'not now') AS s`)[0].s).toBe('build_stopped');
        expect((await sql`SELECT stage FROM hq.build_jobs WHERE request_id = ${r2.id}`)[0].stage).toBe('cancelled');
      });

      it('an expired lease can no longer write, even before anyone takes it over', async () => {
        const run = await directorRun();
        await decide(run, (await submit(founder)).id, 'approve');
        const [j] = await sql`SELECT * FROM hq.build_claim('box-1')`;
        await sql`UPDATE hq.build_jobs SET lease_until = now() - interval '1 second' WHERE id = ${j.id}`;
        expect((await sql`SELECT id FROM hq.build_heartbeat(${j.id}, ${j.lease_token})`)[0].id).toBeNull();
        await expect(sql`SELECT hq.build_checkpoint(${j.id}, ${j.lease_token}, 'testing')`).rejects.toThrow(/no longer yours/);
        await expect(sql`SELECT hq.build_finish(${j.id}, ${j.lease_token}, 'failed', 'x')`).rejects.toThrow(/no longer yours/);
      });
    });

    describe('agent_create_task', () => {
      const create = (run: { id: string; claim_token: string }, title: string, assignee: string | null, creator = director) =>
        sql`SELECT * FROM hq.agent_create_task(${creator}, ${run.id}, ${run.claim_token}, ${title}, '', ${assignee}, 2::smallint, 4, 3)`
          .then((r) => r[0] as { id: string; waiting_for_founder: boolean });

      it('is fenced by the run claim and refuses an identical open task', async () => {
        const run = await directorRun();
        await create(run, 'Check the funnel', agentA);
        await expect(create(run, ' check the FUNNEL ', agentA)).rejects.toThrow(/already open/);
        await sql`UPDATE hq.tasks SET claim_token = NULL, status = 'cancelled' WHERE id = ${run.id}`;
        await expect(create(run, 'Something else', agentA)).rejects.toThrow(/no longer holds its task/);
      });

      it("holds the director's daily cap under concurrent calls", async () => {
        const run = await directorRun();
        const results = await Promise.allSettled([1, 2, 3, 4, 5].map((i) => create(run, `Task number ${i}`, agentA)));
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
      });

      it("creates work for an 'act' agent waiting for the founder, and never parents it to a private chat", async () => {
        await sql`UPDATE hq.members SET tier = 'act' WHERE id = ${agentB}`;
        const [chat] = await sql`
          INSERT INTO hq.tasks (title, status, kind, assignee_id, created_by_id, claim_token, claimed_by, claimed_at)
          VALUES ('Chat', 'in_progress', 'chat', ${director}, ${founder}, gen_random_uuid(), 'w1', now())
          RETURNING id, claim_token`;
        const t = await create(chat as { id: string; claim_token: string }, 'Ship the fix', agentB);
        expect(t.waiting_for_founder).toBe(true);
        const [row] = await sql`SELECT parent_id, escalated_at IS NOT NULL AS waiting FROM hq.tasks WHERE id = ${t.id}`;
        expect(row).toEqual({ parent_id: null, waiting: true });
        expect(await claim()).toBeUndefined();
      });

      it('two different agents cannot both create the same open task', async () => {
        const runs = await Promise.all([agentA, agentB].map(async (who) => (await sql`
          INSERT INTO hq.tasks (title, status, kind, assignee_id, claim_token, claimed_by, claimed_at)
          VALUES ('work', 'in_progress', 'task', ${who}, gen_random_uuid(), 'w1', now()) RETURNING id, claim_token`)[0] as { id: string; claim_token: string }));
        const results = await Promise.allSettled([
          create(runs[0], 'Audit the leaderboard', null, agentA),
          create(runs[1], 'Audit the leaderboard', null, agentB),
        ]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      });

      it('other agents cannot hand work to the director', async () => {
        const [run] = await sql`
          INSERT INTO hq.tasks (title, status, kind, assignee_id, claim_token, claimed_by, claimed_at)
          VALUES ('work', 'in_progress', 'task', ${agentA}, gen_random_uuid(), 'w1', now()) RETURNING id, claim_token`;
        await expect(create(run as { id: string; claim_token: string }, 'Please review', director, agentA)).rejects.toThrow(/don't create tasks for/);
      });
    });

    it("stops claiming a member's work at its daily run cap, but not its chats", async () => {
      await sql`UPDATE hq.members SET daily_run_limit = 1 WHERE id = ${agentA}`;
      const done = await newTask(agentA, { status: 'done' });
      await sql`INSERT INTO hq.runs (task_id, member_id, status, started_at) VALUES (${done.id}, ${agentA}, 'succeeded', now())`;
      await newTask(agentA);
      expect(await claim()).toBeUndefined();
    });
  });
});
