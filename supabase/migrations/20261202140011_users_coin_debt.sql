-- Season 3 coin debt, the users side (see 20261202140010): the outstanding total and the trigger that repays it from
-- any later gain in coins. Own file: only the users lock. Constant default (metadata-only); the CHECK is added NOT
-- VALID and validated by 20261202140012.
-- Rollback: supabase/rollback/20261202140010_store_coin_debts_rollback.sql (covers both files)
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS coin_debt_minor bigint NOT NULL DEFAULT 0;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_coin_debt_minor_check' AND conrelid = 'public.users'::regclass) THEN
    ALTER TABLE public.users ADD CONSTRAINT users_coin_debt_minor_check CHECK (coin_debt_minor >= 0) NOT VALID;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.repay_coin_debt() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  gained bigint := (NEW.coins::bigint * 100 + COALESCE(NEW.coin_fraction_minor, 0))
                 - (OLD.coins::bigint * 100 + COALESCE(OLD.coin_fraction_minor, 0));
  repay bigint;
  remaining bigint;
BEGIN
  IF gained <= 0 OR NEW.coin_debt_minor <= 0 THEN
    RETURN NEW;
  END IF;
  repay := LEAST(gained, NEW.coin_debt_minor);
  remaining := NEW.coins::bigint * 100 + COALESCE(NEW.coin_fraction_minor, 0) - repay;
  NEW.coins := (remaining / 100)::integer;
  NEW.coin_fraction_minor := (remaining % 100)::smallint;
  NEW.coin_debt_minor := NEW.coin_debt_minor - repay;
  INSERT INTO public.store_coin_debts (user_id, purchase_id, amount_minor, reason) VALUES (NEW.id, NULL, -repay, 'repaid');
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.repay_coin_debt() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_users_repay_coin_debt ON public.users;
CREATE TRIGGER trg_users_repay_coin_debt
  BEFORE UPDATE OF coins, coin_fraction_minor ON public.users
  FOR EACH ROW
  WHEN (NEW.coin_debt_minor > 0)
  EXECUTE FUNCTION public.repay_coin_debt();
