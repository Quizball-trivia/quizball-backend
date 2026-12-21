-- Drops the coin debt. Outstanding debts are lost (the coins stay taken); check store_coin_debts first.
DROP TRIGGER IF EXISTS trg_users_repay_coin_debt ON public.users;
DROP FUNCTION IF EXISTS public.repay_coin_debt();
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_coin_debt_minor_check;
ALTER TABLE public.users DROP COLUMN IF EXISTS coin_debt_minor;
DROP TABLE IF EXISTS public.store_coin_debts;
