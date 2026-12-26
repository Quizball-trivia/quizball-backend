-- Before the servers go back to the code before 20261228160000. The column and its rules stay: sealed lists never change, and
-- without it every list that has such texts would be damaged for good. The old code does not read the column, so all it needs
-- is an active list without them: activate one first (scripts/footballer-spellings-seed.ts --activate <version>). This only checks it.
DO $$
DECLARE bad text;
BEGIN
  SELECT v.version INTO bad FROM public.footballer_spelling_versions v
    WHERE v.active AND EXISTS (SELECT 1 FROM public.footballer_spellings s WHERE s.version = v.version AND cardinality(s.in_place) > 0);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'The active spelling list % has texts for own questions: activate an older one first', bad;
  END IF;
END $$;
