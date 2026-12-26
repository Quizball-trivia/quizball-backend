-- How often each refused text was typed on each Georgian day: the row itself only has its total and the last time, so what
-- came before midnight was counted on the day after. And what HQ says of the reading: how many readers an answer had, the
-- random check weighted by the size of the games, and the games nobody collects yet.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.content_gap_days (
  gap_id bigint NOT NULL REFERENCES public.content_gaps (id) ON DELETE CASCADE,
  day    date NOT NULL,
  count  integer NOT NULL CHECK (count > 0),
  PRIMARY KEY (gap_id, day)
);
CREATE INDEX content_gap_days_old ON public.content_gap_days (day);
ALTER TABLE public.content_gap_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.content_gap_days FROM PUBLIC, anon, authenticated;

ALTER TABLE harness.refused_days
  -- Of the judged ones: read by one outside reader, by two. The rest was clear from our own football database.
  ADD COLUMN read_once  integer,
  ADD COLUMN read_twice integer;
-- (No more than were judged is checked by the server: one that does not know these two yet still changes `judged` alone.)
ALTER TABLE harness.refused_days ADD CONSTRAINT refused_days_readers CHECK (least(read_once, read_twice) >= 0) NOT VALID;
ALTER TABLE harness.refused_checks
  -- The random check over all games, each weighted by how many refusals it has: {days, read, wrong: {share, low, high}, open: {…}} in percent.
  ADD COLUMN sample        jsonb CHECK (jsonb_typeof(sample) = 'object'),
  -- [{game, why}]: games whose refused answers are not collected.
  ADD COLUMN not_collected jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(not_collected) = 'array');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN GRANT ALL ON public.content_gap_days TO service_role; END IF;
END $$;
NOTIFY pgrst, 'reload schema';
