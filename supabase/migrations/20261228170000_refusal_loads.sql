-- What the nightly loader put into the games by itself, and what it took back: one line a day on the page of the refused answers.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE harness.refused_checks
  -- {on, spellings, facts, undone, waiting, note, items: [{answer, means, game, state, why}]}
  ADD COLUMN IF NOT EXISTS loads jsonb CHECK (jsonb_typeof(loads) = 'object');
