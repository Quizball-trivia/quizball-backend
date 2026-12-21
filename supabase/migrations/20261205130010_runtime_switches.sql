-- Runtime switches: a feature turned off without a deploy (BACKEND-COMPLETION-PLAN.md W3). First switch:
-- 'store_crates' (Season 3 crates). New opens read it fresh; the list re-reads it at most every 30 s. A missing row or a
-- failed read means off; replays of paid opens and the history stay readable while it is off. Turn off:
-- UPDATE public.runtime_switches SET enabled = false, updated_at = now() WHERE key = 'store_crates'.
-- New table: RLS on, no client grants.
-- Rollback: supabase/rollback/20261205130010_runtime_switches_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.runtime_switches (
  key text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT true,
  note text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.runtime_switches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.runtime_switches FROM PUBLIC, anon, authenticated;

INSERT INTO public.runtime_switches (key, enabled, note)
VALUES ('store_crates', true, 'Season 3 store crates (list + open); the env flag SEASON3_CRATES_ENABLED still gates them')
ON CONFLICT (key) DO NOTHING;
