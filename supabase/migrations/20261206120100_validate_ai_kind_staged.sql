-- migrate:no-transaction
-- Validate the widened ai_kind check from 20261206120000 outside the transaction that added it.
ALTER TABLE public.users VALIDATE CONSTRAINT users_ai_kind_check;
