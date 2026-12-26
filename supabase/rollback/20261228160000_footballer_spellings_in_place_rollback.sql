-- Undo of 20261228160000_footballer_spellings_in_place.sql. First activate a list without such texts and put the servers back
-- on the code before it (it reads the column). The old rule comes back unchecked for rows that have only these texts.
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.footballer_spellings DROP CONSTRAINT IF EXISTS footballer_spellings_spellings_check;
ALTER TABLE public.footballer_spellings DROP COLUMN IF EXISTS in_place;
ALTER TABLE public.footballer_spellings
  ADD CONSTRAINT footballer_spellings_spellings_check
    CHECK (cardinality(spellings) BETWEEN 1 AND 120 AND array_position(spellings, NULL) IS NULL) NOT VALID;
