-- Live checks of typed Tic Tac Toe answers. A footballer we know, refused only because the pinned judge version does
-- not list him for the square, is checked by a model (in ranked: only a web search with a source counts). The decision
-- is stored once per move and is the only thing that lets the claim trigger accept him. Judge version rows are never
-- written; accepted checks go to HQ and the nightly update as proposals.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.football_grid_live_checks (
  command_inbox_id uuid PRIMARY KEY REFERENCES public.football_grid_command_inbox(id) ON DELETE CASCADE,
  match_id uuid NOT NULL REFERENCES public.football_grid_matches(match_id) ON DELETE CASCADE,
  turn_number integer NOT NULL CHECK (turn_number >= 0),
  state_version integer NOT NULL CHECK (state_version >= 0),
  actor_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  cell_index smallint NOT NULL CHECK (cell_index BETWEEN 0 AND 8),
  football_player_id uuid NOT NULL REFERENCES public.football_players(id) ON DELETE RESTRICT,
  judge_version_id uuid NOT NULL REFERENCES public.football_grid_judge_versions(id) ON DELETE RESTRICT,
  row_key text NOT NULL,
  column_key text NOT NULL,
  typed text NOT NULL CHECK (length(typed) <= 120),
  policy text NOT NULL CHECK (policy IN ('ranked', 'unranked')),
  outcome text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'accepted', 'refused', 'unsure', 'timeout', 'unavailable')),
  verdict text CHECK (verdict IN ('yes', 'no', 'unsure')),
  searched boolean NOT NULL DEFAULT false,
  source_url text CHECK (source_url IS NULL OR length(source_url) <= 500),
  model text,
  review text NOT NULL DEFAULT 'pending' CHECK (review IN ('pending', 'confirmed', 'refused')),
  started_at timestamptz NOT NULL DEFAULT now(),
  cutoff_at timestamptz NOT NULL,
  decided_at timestamptz,
  CHECK ((outcome = 'pending') = (decided_at IS NULL)),
  CHECK (cutoff_at > started_at),
  -- In ranked only a web search that found a page and said yes may accept a footballer.
  CHECK (outcome <> 'accepted' OR policy <> 'ranked'
    OR COALESCE(searched AND verdict = 'yes' AND length(source_url) > 0, false))
);
CREATE INDEX IF NOT EXISTS idx_football_grid_live_checks_match ON public.football_grid_live_checks (match_id, actor_user_id);
CREATE INDEX IF NOT EXISTS idx_football_grid_live_checks_review ON public.football_grid_live_checks (outcome, review, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_football_grid_live_checks_verdict ON public.football_grid_live_checks
  (judge_version_id, row_key, column_key, football_player_id, decided_at DESC);
CREATE INDEX IF NOT EXISTS idx_football_grid_live_checks_actor ON public.football_grid_live_checks (actor_user_id, started_at DESC);
ALTER TABLE public.football_grid_live_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.football_grid_live_checks FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.football_grid_live_checks TO service_role;

-- As 20261118140010, with one more way to meet the cell's criteria under a pinned version: an accepted live check of
-- the command being completed in this transaction (its inbox row is marked completed before the claim is written)
-- for this very move (match, turn, actor, cell, footballer, version). Every other check is unchanged.
CREATE OR REPLACE FUNCTION public.football_grid_validate_claim()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  persisted_turn integer;
  next_actor uuid;
  persisted_phase text;
  pinned_version uuid;
BEGIN
  SELECT gm.turn_number, gm.current_player_user_id, gm.phase, gm.judge_version_id
    INTO persisted_turn, next_actor, persisted_phase, pinned_version
    FROM public.football_grid_matches gm
   WHERE gm.match_id = NEW.match_id;
  IF persisted_turn IS NULL OR (
    (persisted_phase = 'terminal' AND NEW.turn_number <> persisted_turn)
    OR (persisted_phase <> 'terminal' AND NEW.turn_number <> persisted_turn - 1)
  ) THEN
    RAISE EXCEPTION 'football grid claim has an invalid turn';
  END IF;
  IF next_actor IS NOT NULL AND next_actor = NEW.claimant_user_id THEN
    RAISE EXCEPTION 'football grid claim actor does not own the resolved turn';
  END IF;
  IF pinned_version IS NULL THEN
    IF NEW.accepted_judge_alias_id IS NOT NULL THEN
      RAISE EXCEPTION 'a legacy football grid claim cannot name a judge version alias';
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM public.football_grid_matches gm
        JOIN public.football_grid_board_answers a
          ON a.board_id = gm.board_id
         AND a.cell_index = NEW.cell_index
         AND a.football_player_id = NEW.football_player_id
       WHERE gm.match_id = NEW.match_id
    ) THEN
      RAISE EXCEPTION 'football grid claim is not valid for the pinned board cell';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.football_grid_judge_versions v
     WHERE v.id = pinned_version AND v.status IN ('ready', 'active')
  ) THEN
    RAISE EXCEPTION 'football grid claim judge version is not servable';
  END IF;
  IF NEW.accepted_alias_id IS NOT NULL THEN
    RAISE EXCEPTION 'a versioned football grid claim cannot name a release alias';
  END IF;
  IF NEW.accepted_judge_alias_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.football_grid_judge_aliases al
     WHERE al.id = NEW.accepted_judge_alias_id
       AND al.judge_version_id = pinned_version
       AND al.football_player_id = NEW.football_player_id
  ) THEN
    RAISE EXCEPTION 'football grid claim alias is not in the pinned judge version';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM public.football_grid_matches gm
      JOIN public.football_grid_boards b ON b.id = gm.board_id
      JOIN public.football_grid_criterion_bindings rb
        ON rb.judge_version_id = pinned_version
       AND rb.criterion_id = b.row_criteria[NEW.cell_index / 3 + 1]
       AND rb.status = 'bound'
      JOIN public.football_grid_criterion_bindings cb
        ON cb.judge_version_id = pinned_version
       AND cb.criterion_id = b.column_criteria[NEW.cell_index % 3 + 1]
       AND cb.status = 'bound'
      JOIN public.football_grid_criterion_players rp
        ON rp.judge_version_id = pinned_version
       AND rp.definition_id = rb.definition_id
       AND rp.football_player_id = NEW.football_player_id
      JOIN public.football_grid_criterion_players cp
        ON cp.judge_version_id = pinned_version
       AND cp.definition_id = cb.definition_id
       AND cp.football_player_id = NEW.football_player_id
     WHERE gm.match_id = NEW.match_id
  ) AND NOT EXISTS (
    SELECT 1 FROM public.football_grid_live_checks lc
      JOIN public.football_grid_command_inbox i
        ON i.id = lc.command_inbox_id
       AND i.match_id = NEW.match_id
       AND i.status = 'completed'
       AND i.completed_at = now()
     WHERE lc.match_id = NEW.match_id
       AND lc.turn_number = NEW.turn_number
       AND lc.actor_user_id = NEW.claimant_user_id
       AND lc.cell_index = NEW.cell_index
       AND lc.football_player_id = NEW.football_player_id
       AND lc.judge_version_id = pinned_version
       AND lc.outcome = 'accepted'
       -- A ranked match (or one without an origin) takes only a ranked decision.
       AND (lc.policy = 'ranked'
         OR COALESCE((SELECT m.origin FROM public.football_grid_matches m WHERE m.match_id = NEW.match_id), 'random') <> 'random')
  ) THEN
    RAISE EXCEPTION 'football grid claim is not valid for the cell under the pinned judge version';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.football_grid_validate_claim() FROM PUBLIC, anon, authenticated;
