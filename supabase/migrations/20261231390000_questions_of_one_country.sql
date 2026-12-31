-- A question of the bank that only the players of one country may get: visibility 'local'. Every game asks for 'public', so it
-- passes these by, also on a server that knows nothing of them yet. It is never open to ranked play either: most reads ask for
-- that too, and the two together leave no game a way to it by forgetting one.
-- Which country it is for, and which solo game, stands in public.daily_home_items.
-- One statement and one ACCESS EXCLUSIVE lock on public.questions, for as long as it takes to write the catalog: nothing is
-- read (NOT VALID; the next file reads). Rather give up and be run again than let players queue behind it.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

ALTER TABLE public.questions
  DROP CONSTRAINT questions_visibility_check,
  ADD CONSTRAINT questions_visibility_check CHECK (visibility IN ('public', 'wl_private', 'local')) NOT VALID,
  ADD CONSTRAINT questions_local_never_ranked CHECK (visibility <> 'local' OR NOT ranked_eligible) NOT VALID;
