-- A new daily game gets its tables, its switches in HQ and its place in the play counts from one line in a migration of its own:
--   SELECT harness.add_daily_game('<key>', '<name>', <days ahead>, '<starts>');
-- The key and starts date are the ones in src/modules/games/new-games.ts. Nothing changes for the games that are there.
SET LOCAL lock_timeout = '5s';

CREATE TABLE harness.new_games (
  key        text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$' AND length(key) <= 30),
  name       text NOT NULL,
  starts_on  date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.new_games ENABLE ROW LEVEL SECURITY;

-- Every run of every new game, for the two functions that count players. Made anew when a game is added.
CREATE VIEW harness.new_game_runs WITH (security_invoker = true) AS
  SELECT NULL::text AS mode, NULL::uuid AS user_id, NULL::uuid AS guest_id, NULL::timestamptz AS created_at WHERE false;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN GRANT SELECT ON harness.new_games, harness.new_game_runs TO service_role; END IF;
END $$;

CREATE FUNCTION harness.add_daily_game(p_key text, p_name text, p_ahead integer DEFAULT 30, p_starts date DEFAULT (now() AT TIME ZONE 'Asia/Tbilisi')::date)
RETURNS void
LANGUAGE plpgsql
SET search_path = harness, public, pg_temp
AS $fn$
DECLARE
  id text := replace(p_key, '-', '_');
BEGIN
  INSERT INTO harness.new_games (key, name, starts_on) VALUES (p_key, p_name, p_starts);
  EXECUTE format($q$
    CREATE TABLE public.%1$I (
      day date PRIMARY KEY,
      number integer NOT NULL CHECK (number > 0),
      content_version bigint NOT NULL CHECK (content_version > 0),
      -- {parts: [...]}: the puzzles with their answers. Players only get what the server shows of them.
      content jsonb NOT NULL CHECK (jsonb_typeof(content -> 'parts') = 'array'),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )$q$, id || '_days');
  EXECUTE format($q$
    CREATE TABLE public.%1$I (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
      guest_id uuid REFERENCES public.guest_sessions(id) ON DELETE CASCADE,
      day date NOT NULL,
      ranked boolean NOT NULL DEFAULT false,
      content_version bigint NOT NULL CHECK (content_version > 0),
      state jsonb NOT NULL,
      state_version integer NOT NULL DEFAULT 0 CHECK (state_version >= 0),
      done boolean NOT NULL DEFAULT false,
      score integer CHECK (score >= 0),
      secs integer CHECK (secs BETWEEN 0 AND 172800),
      completed_at timestamptz,
      closes_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (user_id, day),
      CHECK ((user_id IS NULL) <> (guest_id IS NULL)),
      CHECK (NOT ranked OR user_id IS NOT NULL),
      CHECK (done = (completed_at IS NOT NULL)),
      CHECK (NOT done OR (score IS NOT NULL AND secs IS NOT NULL)),
      CHECK (closes_at > day::timestamp AT TIME ZONE 'UTC')
    )$q$, id || '_runs');
  EXECUTE format('CREATE UNIQUE INDEX %I ON public.%I (guest_id, day) WHERE guest_id IS NOT NULL', id || '_runs_guest_day', id || '_runs');
  EXECUTE format('CREATE INDEX %I ON public.%I (day, score DESC NULLS LAST, secs ASC NULLS LAST, completed_at) WHERE ranked AND done', id || '_runs_board', id || '_runs');
  EXECUTE format($q$CREATE INDEX %I ON public.%I (((state->>'dl')::float8)) WHERE NOT done AND state->>'open' = 'true'$q$, id || '_runs_open_clock', id || '_runs');
  EXECUTE format('CREATE INDEX %I ON public.%I (created_at)', id || '_runs_created', id || '_runs');
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', id || '_days');
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', id || '_runs');
  EXECUTE format('REVOKE ALL ON public.%I, public.%I FROM PUBLIC, anon, authenticated', id || '_days', id || '_runs');
  EXECUTE format('GRANT ALL ON public.%I, public.%I TO service_role', id || '_days', id || '_runs');
  EXECUTE format('CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at()', id || '_days');
  EXECUTE format('CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at()', id || '_runs');

  -- Off until a person switches it on in HQ and looks at its first days there; the website opens the game only after that.
  INSERT INTO harness.policies (key, value, note) VALUES
    (format('days.%s.ahead', p_key), to_jsonb(p_ahead), p_name || ': how many days after today should already be stored. HQ makes the missing days itself.'),
    (format('days.%s.store', p_key), 'false'::jsonb, p_name || ': whether HQ stores the days it makes. Off = no new days are added.'),
    (format('days.%s.judge', p_key), 'true'::jsonb, p_name || ': the Day Judge reads every day before it is stored. Off = days are stored as the script made them.')
  ON CONFLICT (key) DO NOTHING;

  EXECUTE 'CREATE OR REPLACE VIEW harness.new_game_runs WITH (security_invoker = true) AS ' || (
    SELECT string_agg(format('SELECT %L::text AS mode, user_id, guest_id, created_at FROM public.%I', replace(g.key, '-', '_'), replace(g.key, '-', '_') || '_runs'), ' UNION ALL ' ORDER BY g.key) FROM harness.new_games g);
END;
$fn$;
REVOKE ALL ON FUNCTION harness.add_daily_game(text, text, integer, date) FROM PUBLIC;

-- The functions that count players and stored days go through the new games as well. Their text stays as the last migration left it, but for this.
DO $$
DECLARE
  body text;
  old text;
BEGIN
  body := pg_get_functiondef('audience.activity(timestamptz, timestamptz)'::regprocedure);
  old := 'UNION ALL SELECT NULL::uuid, g.guest_id::text, ''daily:'' || g.challenge_type::text, g.created_at FROM guest_daily_completions g';
  IF (length(body) - length(replace(body, old, ''))) / length(old) <> 1 THEN RAISE EXCEPTION 'audience.activity is not as expected: add harness.new_game_runs to it by hand'; END IF;
  EXECUTE replace(body, old, 'UNION ALL SELECT r.user_id, r.guest_id::text, r.mode, r.created_at FROM harness.new_game_runs r WHERE r.created_at >= p_from AND r.created_at < p_to
    ' || old);

  body := pg_get_functiondef('hq.activity_source_linked(timestamptz, timestamptz)'::regprocedure);
  old := '''sky_shot_runs''] LOOP';
  IF (length(body) - length(replace(body, old, ''))) / length(old) <> 1 THEN RAISE EXCEPTION 'hq.activity_source_linked is not as expected: add the new games to it by hand'; END IF;
  EXECUTE replace(body, old, '''sky_shot_runs''] || ARRAY(SELECT replace(n.key, ''-'', ''_'') || ''_runs'' FROM harness.new_games n ORDER BY n.key) LOOP');

  body := pg_get_functiondef('hq.daily_coverage()'::regprocedure);
  old := 'FOREACH g IN ARRAY v_games LOOP';
  IF (length(body) - length(replace(body, old, ''))) / length(old) <> 1 THEN RAISE EXCEPTION 'hq.daily_coverage is not as expected: add the new games to it by hand'; END IF;
  body := replace(body, old, 'FOREACH g IN ARRAY v_games || ARRAY(SELECT replace(n.key, ''-'', ''_'') FROM harness.new_games n
      WHERE EXISTS (SELECT 1 FROM harness.policies p WHERE p.key = ''days.'' || n.key || ''.store'' AND p.value = ''true''::jsonb) ORDER BY n.key) LOOP');
  -- Before its declared start date a new game is not open yet, so no day is missing there. Existing games have no row in harness.new_games and keep checking from $1 (today).
  old := 'WHERE x.day = d::date)'', g || ''_days'')';
  IF (length(body) - length(replace(body, old, ''))) / length(old) <> 1 THEN RAISE EXCEPTION 'hq.daily_coverage is not as expected: add the new games to it by hand'; END IF;
  EXECUTE replace(body, old, 'WHERE x.day = d::date) AND d::date >= coalesce((SELECT n.starts_on FROM harness.new_games n WHERE n.key = %L), $1)'', g || ''_days'', replace(g, ''_'', ''-''))');
END $$;

NOTIFY pgrst, 'reload schema';
