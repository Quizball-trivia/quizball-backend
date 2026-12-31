-- An editor of HQ who is no admin gets up to three pages, each a right of its own: local questions, goals, doubtful answers.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE harness.local_desk_editors
  ADD COLUMN IF NOT EXISTS desk boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS goals boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS answers boolean NOT NULL DEFAULT false;

-- Goals that are or were in Guess the Goal: an editor is never shown one. Whoever puts one in, from HQ or by hand, is noticed.
CREATE TABLE harness.goals_published (
  goal_id uuid PRIMARY KEY REFERENCES public.goal_choreographies (id) ON DELETE CASCADE,
  since timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION harness.note_goal_published() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO harness.goals_published (goal_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION harness.note_goal_published() FROM PUBLIC;
CREATE TRIGGER trg_goal_published AFTER INSERT OR UPDATE OF status ON public.goal_choreographies
  FOR EACH ROW WHEN (NEW.status = 'published') EXECUTE FUNCTION harness.note_goal_published();
-- What is known of the time before: in the game now, put in or replaced by the Goal maker, or given to a player.
INSERT INTO harness.goals_published (goal_id)
SELECT g.id FROM public.goal_choreographies g
 WHERE g.status = 'published' OR EXISTS (SELECT 1 FROM harness.goal_boards b WHERE b.goal_id = g.id AND (b.state IN ('live', 'undone') OR b.before ->> 'status' = 'published'))
    OR EXISTS (SELECT 1 FROM public.guess_the_goal_sessions s WHERE s.goal_id = g.id)
ON CONFLICT DO NOTHING;

-- What an editor decided about goals and answers. (Local questions keep theirs in harness.local_desk_decisions.)
CREATE TABLE harness.editor_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  member text NOT NULL CHECK (length(member) <= 200),
  kind text NOT NULL CHECK (kind IN ('goal', 'doubt', 'refused')),
  item_id text NOT NULL,
  word text NOT NULL CHECK (word IN ('yes', 'no', 'unsure', 'again')),
  -- What it was about, for the line that offers to undo it.
  title text NOT NULL DEFAULT '' CHECK (length(title) <= 300),
  -- The row as it was, and the versions of everything it touched as it left them: one that differs was written since.
  before jsonb,
  after text,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  undone_at timestamptz
);
-- Two who decide at once: one of them is first. (A goal that was sent back can come again.)
CREATE UNIQUE INDEX editor_decisions_once ON harness.editor_decisions (kind, item_id) WHERE undone_at IS NULL AND kind <> 'goal';
CREATE INDEX idx_editor_decisions_last ON harness.editor_decisions (user_id, decided_at DESC);

ALTER TABLE harness.editor_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.goals_published ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.editor_decisions, harness.goals_published FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.editor_decisions, harness.goals_published TO service_role;
