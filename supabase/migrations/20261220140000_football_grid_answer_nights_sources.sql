-- Which data a nightly update of the Tic Tac Toe answers read (the football database build date, how many nights of
-- typed names), shown in HQ beside the night. Counts and dates only, never a name or an answer.
-- A short wait for the table's lock: the deploy fails rather than queue behind a long read.
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.football_grid_answer_nights
  ADD COLUMN IF NOT EXISTS sources jsonb
  CHECK (sources IS NULL OR (jsonb_typeof(sources) = 'object' AND pg_column_size(sources) <= 2000));
