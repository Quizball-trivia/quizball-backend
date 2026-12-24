-- What the quality judge says about a question: would a fan enjoy it, as the editors marked theirs (23 December 2026).
-- Kept apart from content_checks, which says whether a question is true. `text_hash` is of the English question, options
-- and answer as judged: a reworded question counts as not judged, a corrected translation does not. Private.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.content_quality (
  game       text NOT NULL CHECK (char_length(game) BETWEEN 1 AND 40),
  item_id    text NOT NULL CHECK (char_length(item_id) BETWEEN 1 AND 64),
  text_hash  text NOT NULL CHECK (text_hash ~ '^[0-9a-f]{32}$'),
  verdict    text NOT NULL CHECK (verdict IN ('good', 'medium', 'bad')),
  reasons    text[] NOT NULL DEFAULT '{}',
  models     text[] NOT NULL CHECK (cardinality(models) > 0),
  judged_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game, item_id)
);
ALTER TABLE public.content_quality ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.content_quality FROM PUBLIC, anon, authenticated;
