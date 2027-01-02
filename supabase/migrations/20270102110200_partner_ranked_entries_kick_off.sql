-- A Freecroco ranked play may be on a Kick Off match. engine: which game the play was reserved for; search_id: the Kick
-- Off search that holds it now (only that one may return the play or take it into a match: a retry replaces the search
-- and keeps the play).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.partner_ranked_entries
  ADD COLUMN IF NOT EXISTS room_match_id uuid,
  ADD COLUMN IF NOT EXISTS engine text NOT NULL DEFAULT 'quiz',
  ADD COLUMN IF NOT EXISTS search_id uuid;
-- A play is on one match at most: of the old quiz or of Kick Off.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_partner_ranked_entries_match' AND conrelid = 'public.partner_ranked_entries'::regclass) THEN
    ALTER TABLE public.partner_ranked_entries
      ADD CONSTRAINT chk_partner_ranked_entries_match CHECK (
        engine IN ('quiz', 'kick_off')
        AND (match_id IS NULL OR engine = 'quiz') AND (room_match_id IS NULL OR engine = 'kick_off')
        AND (state <> 'playing' OR match_id IS NOT NULL OR room_match_id IS NOT NULL)
        AND (state <> 'searching' OR (match_id IS NULL AND room_match_id IS NULL))) NOT VALID;
  END IF;
END $$;
-- Replaced by the check above (it knew only the old quiz's matches).
ALTER TABLE public.partner_ranked_entries DROP CONSTRAINT IF EXISTS chk_partner_ranked_entries_playing;
