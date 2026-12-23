-- One in ten of the typed answers a game credited, so wrong acceptances can be found too. Nobody has checked them, so they
-- are kept apart from content_gaps: HQ, its counts and the Content Fixer never meet them, and they take no room from the
-- gaps. No user or guest ids. Private: RLS on, no grants. The server drops them after 14 days.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.accepted_answer_samples (
  game text NOT NULL CHECK (char_length(game) BETWEEN 1 AND 40),
  mode text NOT NULL CHECK (char_length(mode) BETWEEN 1 AND 20),
  board_key text NOT NULL CHECK (char_length(board_key) BETWEEN 1 AND 160),
  context_fp text NOT NULL CHECK (char_length(context_fp) BETWEEN 1 AND 200),
  norm text NOT NULL CHECK (char_length(norm) BETWEEN 1 AND 80),
  typed text NOT NULL CHECK (char_length(typed) BETWEEN 1 AND 160),
  locale text NOT NULL CHECK (char_length(locale) = 2),
  resolved_id text CHECK (char_length(resolved_id) BETWEEN 1 AND 80),
  count integer NOT NULL DEFAULT 1 CHECK (count > 0),
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, board_key, context_fp, norm)
);
CREATE INDEX IF NOT EXISTS accepted_answer_samples_last_seen_idx ON public.accepted_answer_samples (last_seen);
ALTER TABLE public.accepted_answer_samples ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.accepted_answer_samples FROM PUBLIC, anon, authenticated;
