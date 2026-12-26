-- The rules 20261228160000 added NOT VALID: checked here without blocking reads or writes.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.footballer_spellings
  VALIDATE CONSTRAINT footballer_spellings_in_place_check,
  VALIDATE CONSTRAINT footballer_spellings_spellings_check;
