-- migrate:no-transaction
-- CMS Analytics forfeit tiles: without it every completed match's out-of-line state_payload is unpacked (12-16 s).
CREATE INDEX CONCURRENTLY IF NOT EXISTS matches_forfeit_ended_idx
  ON public.matches (ended_at)
  WHERE status = 'completed' AND NOT is_dev
    AND game_variant IN ('ranked_sim', 'friendly_possession', 'friendly_party_quiz')
    AND (state_payload->>'winnerDecisionMethod') = 'forfeit';
