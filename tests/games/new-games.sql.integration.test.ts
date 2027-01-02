import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Real-Postgres CI regression for supabase/templates/new_daily_games.sql (the template migration
// promoted into supabase/migrations/ when the first new daily game is registered).
// Uses the same throwaway Postgres 16 superuser URL as `npm run test:hq-sql` (HQ_SQL_TEST_DB_URL),
// creates an isolated database `new_games_sql_test`, compares existing reporting before & after applying
// the template, verifies `harness.add_daily_game(...)`, `hq.daily_coverage()`, `audience.activity()`,
// `harness.new_game_runs`, and `hq.activity_source_linked(...)`, and drops the database afterwards.
const ADMIN_URL = process.env.HQ_SQL_TEST_DB_URL;
const DB_NAME = 'new_games_sql_test';
const MIGRATIONS_DIR = join(__dirname, '../../supabase/migrations');
const TEMPLATE_SQL = join(__dirname, '../../supabase/templates/new_daily_games.sql');

const STUBS = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
END $$;
ALTER ROLE service_role BYPASSRLS;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS harness;
CREATE SCHEMA IF NOT EXISTS audience;
CREATE OR REPLACE FUNCTION public.trigger_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TABLE harness.policies (key text PRIMARY KEY, value jsonb NOT NULL, note text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), role text DEFAULT 'user', is_deleted boolean DEFAULT false,
  deleted_at timestamptz, partner_slug text, nickname text, email text, is_ai boolean DEFAULT false, is_seed boolean DEFAULT false,
  is_guest boolean DEFAULT false, created_at timestamptz DEFAULT now(), country text);
CREATE TABLE public.guest_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token_hash text NOT NULL DEFAULT '', created_at timestamptz DEFAULT now());
CREATE TABLE audience.guest_accounts (user_id uuid PRIMARY KEY, guest_id text);
CREATE TABLE public.matches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), mode text, status text, started_at timestamptz,
  ended_at timestamptz, is_dev boolean DEFAULT false, created_at timestamptz DEFAULT now(), winner_user_id uuid, game_variant text, state_payload jsonb);
CREATE TABLE public.match_players (match_id uuid, user_id uuid, seat int, placement smallint);
CREATE TABLE public.ranked_early_forfeit_events (match_id uuid, user_id uuid, created_at timestamptz DEFAULT now(), PRIMARY KEY (match_id, user_id));
CREATE TABLE public.user_identities (id uuid DEFAULT gen_random_uuid(), user_id uuid, provider text, subject text, email text, created_at timestamptz DEFAULT now());
CREATE TABLE public.game_feedback (id uuid DEFAULT gen_random_uuid(), user_id uuid, game text, mode text, rating int, comment text,
  locale text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE TABLE public.daily_challenge_completions (user_id uuid, challenge_type text, completed_at timestamptz, score int);
CREATE TABLE public.guest_daily_completions (guest_id text, challenge_type text, completed_at timestamptz, created_at timestamptz);
CREATE TABLE public.wl_tournaments (id uuid, is_test boolean DEFAULT false, starts_at timestamptz, config jsonb NOT NULL DEFAULT '{}');
CREATE TABLE public.wl_answers (tournament_id uuid, user_id uuid, game_index int, answered_at timestamptz, created_at timestamptz);
CREATE TABLE public.duel_matches (id uuid, started_at timestamptz, created_at timestamptz, game text);
CREATE TABLE public.duel_participants (match_id uuid, user_id uuid);
CREATE TABLE public.room_matches (id uuid, started_at timestamptz, created_at timestamptz, room_id uuid, game text);
CREATE TABLE public.room_seats (match_id uuid, user_id uuid, room_id uuid, admitted boolean DEFAULT true);
CREATE TABLE public.minuto_runs (user_id uuid, guest_id uuid, created_at timestamptz);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['squad_spin_rounds', 'trivia_mines_rounds', 'free_kicks_rounds', 'road_to_goal_rounds'] LOOP
    EXECUTE format('CREATE TABLE public.%I (user_id uuid, created_at timestamptz)', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['buscaminas_runs', 'guess_the_goal_sessions', 'tenable_runs', 'shared_player_runs', 'sky_shot_runs',
                           'ultimo_runs', 'pistas_runs', 'name_chain_runs', 'football_race_runs', 'codenames_runs',
                           'dato_falso_runs', 'conexiones_runs', 'darts501_runs', 'grid_daily_runs',
                           'draft_runs_budget', 'draft_runs_classic', 'draft_runs_knowledge', 'draft_free_runs'] LOOP
    EXECUTE format('CREATE TABLE public.%I (user_id uuid, guest_id uuid, created_at timestamptz)', t);
  END LOOP;
END $$;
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

describe.skipIf(!ADMIN_URL)('new_daily_games template migration on real Postgres (CI)', () => {
  let admin: Sql;
  let sql: Sql;
  let beforeCoveragePistas: { game: string; missing_next_14_days: number; runs_out_on: string } | undefined;
  let beforeActivity: Array<{ ident: string; mode: string }> = [];

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB_NAME}`;
    const loader = postgres(url.toString(), { max: 1, onnotice: () => {}, connection: { check_function_bodies: 'off' } as never });
    await loader.unsafe(STUBS);
    const hqFiles = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_hq_.*\.sql$/.test(f)).sort();
    for (const f of hqFiles) await loader.unsafe(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
    await loader.unsafe(readFileSync(join(MIGRATIONS_DIR, '20261210120100_activity_sky_shot.sql'), 'utf8'));
    // Snapshot existing reporting (daily_coverage + audience.activity) BEFORE applying the template migration
    const [{ today }] = await loader<Array<{ today: string }>>`SELECT (now() AT TIME ZONE 'Asia/Tbilisi')::date::text AS today`;
    await loader`INSERT INTO public.pistas_days (day) VALUES (${today}::date + 1) ON CONFLICT DO NOTHING`;
    const existingUser = randomUUID();
    await loader`INSERT INTO public.users (id, nickname) VALUES (${existingUser}, 'existing-player')`;
    await loader`INSERT INTO public.pistas_runs (user_id, created_at) VALUES (${existingUser}, now())`;
    beforeCoveragePistas = (await loader<Array<{ of: Array<{ game: string; missing_next_14_days: number; runs_out_on: string }> }>>`SELECT hq.daily_coverage() AS of`)[0]!
      .of.find((g) => g.game === 'pistas');
    beforeActivity = await loader<Array<{ ident: string; mode: string }>>`SELECT ident, mode FROM audience.activity(now() - interval '1 hour', now() + interval '1 hour') ORDER BY ident, mode`;
    await loader.unsafe(readFileSync(TEMPLATE_SQL, 'utf8'));
    await loader.end();
    sql = postgres(url.toString(), { max: 2, onnotice: () => {} });
  }, 120_000);

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin?.end();
  });

  const coverage = async (name: string) =>
    (await sql<Array<{ of: Array<{ game: string; missing_next_14_days: number; runs_out_on: string }> }>>`SELECT hq.daily_coverage() AS of`)[0]!
      .of.find((g) => g.game === name);

  it('preserves existing daily_coverage and activity identically when the new-games registry is empty', async () => {
    expect(await sql`SELECT * FROM harness.new_games`).toEqual([]);
    expect(await sql`SELECT * FROM harness.new_game_runs`).toEqual([]);
    const [{ today }] = await sql<Array<{ today: string }>>`SELECT (now() AT TIME ZONE 'Asia/Tbilisi')::date::text AS today`;
    const pistas = await coverage('pistas');
    expect(pistas).toEqual(beforeCoveragePistas);
    expect(pistas!.missing_next_14_days).toBeGreaterThanOrEqual(1);
    expect(pistas!.runs_out_on).toBe(today);
    const afterActivity = await sql<Array<{ ident: string; mode: string }>>`SELECT ident, mode FROM audience.activity(now() - interval '1 hour', now() + interval '1 hour') ORDER BY ident, mode`;
    expect(afterActivity).toEqual(beforeActivity);
    expect(afterActivity).toHaveLength(1);
  });

  it('creates tables, default-off policies, scoped coverage, and activity wiring via harness.add_daily_game', async () => {
    const [{ startDay }] = await sql<Array<{ startDay: string }>>`SELECT ((now() AT TIME ZONE 'Asia/Tbilisi')::date + 5)::text AS "startDay"`;
    await sql`SELECT harness.add_daily_game('moon-ball', 'Moon Ball', 30, ${startDay}::date)`;

    expect(await sql`SELECT key, name, starts_on::text AS starts_on FROM harness.new_games WHERE key = 'moon-ball'`).toEqual([
      { key: 'moon-ball', name: 'Moon Ball', starts_on: startDay },
    ]);
    const policies = await sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key LIKE 'days.moon-ball.%' ORDER BY key`;
    expect(policies).toEqual([
      { key: 'days.moon-ball.ahead', value: 30 },
      { key: 'days.moon-ball.judge', value: true },
      { key: 'days.moon-ball.store', value: false },
    ]);

    // Store switch OFF -> omitted from daily_coverage
    expect(await coverage('moon_ball')).toBeUndefined();

    // Store switch ON -> days strictly before starts_on are NOT missing; days from starts_on onward ARE missing
    await sql`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'days.moon-ball.store'`;
    const beforeFill = await coverage('moon_ball');
    expect(beforeFill).toBeDefined();
    expect(beforeFill!.missing_next_14_days).toBe(9);
    expect(beforeFill!.runs_out_on).toBe(startDay);

    // Existing game (pistas) is STILL strict on missing today even after a new game is registered
    const [{ today }] = await sql<Array<{ today: string }>>`SELECT (now() AT TIME ZONE 'Asia/Tbilisi')::date::text AS today`;
    expect((await coverage('pistas'))!.runs_out_on).toBe(today);

    // Play recorded in moon_ball_runs appears in harness.new_game_runs and hq.activity_source_linked
    const uid = randomUUID();
    await sql`INSERT INTO public.users (id, nickname) VALUES (${uid}, 'moon-ci-user')`;
    await sql`INSERT INTO public.moon_ball_days (day, number, content_version, content) VALUES (${startDay}::date, 1, 1, '{"parts":[]}'::jsonb)`;
    await sql`INSERT INTO public.moon_ball_runs (user_id, day, content_version, state, closes_at) VALUES (${uid}, ${startDay}::date, 1, '{}'::jsonb, ${startDay}::date + interval '2 days')`;
    expect(await sql`SELECT mode, user_id FROM harness.new_game_runs`).toEqual([{ mode: 'moon_ball', user_id: uid }]);
    const aud = await sql<Array<{ user_id: string | null; mode: string }>>`SELECT user_id, mode FROM audience.activity(now() - interval '1 hour', now() + interval '1 hour') WHERE mode = 'moon_ball'`;
    expect(aud).toEqual([{ user_id: uid, mode: 'moon_ball' }]);
    const activity = await sql<Array<{ ident: string; user_id: string | null }>>`SELECT ident, user_id FROM hq.activity_source_linked(now() - interval '1 hour', now() + interval '1 hour')`;
    expect(activity.some((r) => r.user_id === uid)).toBe(true);
  });
});
