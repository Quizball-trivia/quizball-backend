-- Season 3 coin debt (PROGRESSION-SYSTEM v2 E7): when a refund or dispute takes back coins the wallet no longer holds,
-- the rest is owed, never a negative balance. store_coin_debts is the ledger (positive: owed by a reversal; negative:
-- cancelled because the reversal was undone, or repaid). users.coin_debt_minor is the outstanding total in minor units
-- (1 coin = 100), and the trigger below takes any later gain in coins (earned or bought) to repay it first. While it
-- is 0 (everyone today) the trigger's WHEN clause skips the function entirely. Split by lock: this file only creates
-- the new table (its foreign keys briefly lock users and store_purchases); users is altered alone in 20261202140011.
-- Rollback: supabase/rollback/20261202140010_store_coin_debts_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.store_coin_debts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  purchase_id uuid REFERENCES public.store_purchases(id) ON DELETE SET NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  reason text NOT NULL CHECK (reason IN ('reversal', 'reversal_undone', 'repaid')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_store_coin_debts_user ON public.store_coin_debts (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_store_coin_debts_purchase ON public.store_coin_debts (purchase_id) WHERE purchase_id IS NOT NULL;
ALTER TABLE public.store_coin_debts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.store_coin_debts FROM PUBLIC, anon, authenticated;
