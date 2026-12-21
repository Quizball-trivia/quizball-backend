-- Season 3 crates (W3): the server owns each confirmed open. An intent is created before the open (one pending intent
-- per member and crate, so every tab and device gets the same request id) and settles exactly once, under the wallet
-- lock: 'opened' (the receipt in store_crate_opens has the same request id) or 'refused' (the refusal is stored and
-- returned to every later copy of the request). New, empty table: RLS on, no client grants.
-- Rollback: supabase/rollback/20261205130030_season3_crate_intents_rollback.sql
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.store_crate_intents (
  request_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  crate_id text NOT NULL,
  -- The crate version the member confirmed.
  version integer NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  refusal_code text,
  -- The refusal as returned (status, message, details), so a repeat gets the same answer.
  refusal jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CONSTRAINT chk_store_crate_intents_status CHECK (status IN ('pending', 'opened', 'refused')),
  CONSTRAINT chk_store_crate_intents_settled CHECK (
    (status = 'pending' AND settled_at IS NULL AND refusal_code IS NULL)
    OR (status = 'opened' AND settled_at IS NOT NULL AND refusal_code IS NULL)
    OR (status = 'refused' AND settled_at IS NOT NULL AND refusal_code IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_store_crate_intents_pending ON public.store_crate_intents (user_id, crate_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_store_crate_intents_user ON public.store_crate_intents (user_id, created_at DESC);
ALTER TABLE public.store_crate_intents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.store_crate_intents FROM PUBLIC, anon, authenticated;
