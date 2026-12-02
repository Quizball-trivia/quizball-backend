-- Validates users.coin_debt_minor >= 0, added NOT VALID by 20261202140011 (every row is 0 from its default).
ALTER TABLE public.users VALIDATE CONSTRAINT users_coin_debt_minor_check;
