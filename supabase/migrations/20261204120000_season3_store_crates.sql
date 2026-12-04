-- Season 3 store crates (owner 12-04, prototype): one random store item per open, odds published before buying.
-- One receipt per open: the roll, the prize, coins spent and any duplicate coins back. New, empty table: nothing
-- reads or writes it while SEASON3_CRATES_ENABLED is off. Private: RLS on, no client grants.
-- Rollback: supabase/rollback/20261204120000_season3_store_crates_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.store_crate_opens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  -- The member's purchase intent: a retry with the same id returns this row instead of opening again.
  request_id text NOT NULL,
  crate_id text NOT NULL,
  crate_version integer NOT NULL,
  prize_product_id uuid NOT NULL REFERENCES public.store_products(id),
  prize_rarity text NOT NULL,
  -- The draw in [0, 1) that picked the rarity, kept for audits.
  roll double precision NOT NULL,
  duplicate boolean NOT NULL,
  coins_spent integer NOT NULL,
  coins_back integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_store_crate_opens_request UNIQUE (user_id, request_id),
  CONSTRAINT chk_store_crate_opens_spent CHECK (coins_spent > 0),
  CONSTRAINT chk_store_crate_opens_back CHECK (coins_back >= 0 AND (duplicate OR coins_back = 0)),
  CONSTRAINT chk_store_crate_opens_roll CHECK (roll >= 0 AND roll < 1)
);
CREATE INDEX IF NOT EXISTS idx_store_crate_opens_user_time ON public.store_crate_opens (user_id, created_at DESC);
ALTER TABLE public.store_crate_opens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.store_crate_opens FROM PUBLIC, anon, authenticated;
