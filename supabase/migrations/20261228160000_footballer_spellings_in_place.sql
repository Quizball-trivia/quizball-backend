-- Texts that mean a footballer only in a question he answers ("Olo" for Olo Varnik, whoever else is called so), beside the
-- spellings that are his everywhere. Versioned, sealed and undone with the list they are in. A footballer may have only these.
-- The rules are only added here: the table is read by every game, and 20261228165000 checks the old rows without holding it.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

ALTER TABLE public.footballer_spellings ADD COLUMN IF NOT EXISTS in_place text[] NOT NULL DEFAULT '{}';

ALTER TABLE public.footballer_spellings
  DROP CONSTRAINT IF EXISTS footballer_spellings_in_place_check,
  ADD CONSTRAINT footballer_spellings_in_place_check
    CHECK (cardinality(in_place) <= 120 AND array_position(in_place, NULL) IS NULL) NOT VALID,
  DROP CONSTRAINT IF EXISTS footballer_spellings_spellings_check,
  ADD CONSTRAINT footballer_spellings_spellings_check
    CHECK (cardinality(spellings) <= 120 AND cardinality(spellings) + cardinality(in_place) > 0 AND array_position(spellings, NULL) IS NULL) NOT VALID;
