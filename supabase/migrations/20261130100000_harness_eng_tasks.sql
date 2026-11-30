-- Engineering tasks (HQ, straight to prod): work on the game itself, which no agent builds.
--   eng_tasks  one thing for the engineers to build by hand. It comes from an idea a person accepted: the HQ
--              Assistant wrote what is wanted and a brief to give to Claude Code. The engineers take it, and mark
--              it done or dropped. Nothing here starts a build or touches the game.

CREATE SEQUENCE harness.eng_task_number;

CREATE TABLE harness.eng_tasks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number      integer NOT NULL UNIQUE DEFAULT nextval('harness.eng_task_number'),
  title       text NOT NULL CHECK (length(title) BETWEEN 3 AND 200),
  -- What it is and why, in plain words, for the list.
  what        text NOT NULL DEFAULT '' CHECK (length(what) <= 2000),
  -- The whole text an engineer gives to Claude Code: where the work is, the idea in the team's words, the brief.
  prompt      text NOT NULL CHECK (length(prompt) BETWEEN 1 AND 12000),
  -- The idea it came from. An idea is one piece of work: it can put one task here.
  idea_id     uuid REFERENCES harness.ideas(id) ON DELETE SET NULL,
  created_by  text,
  -- open: nobody has it · doing: someone took it · done · dropped: will not be built
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'doing', 'done', 'dropped')),
  -- Who last moved it: who took it, finished it or dropped it.
  status_by   text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.eng_tasks ENABLE ROW LEVEL SECURITY;
CREATE UNIQUE INDEX harness_eng_tasks_one_per_idea ON harness.eng_tasks (idea_id) WHERE idea_id IS NOT NULL;
CREATE INDEX harness_eng_tasks_recent ON harness.eng_tasks (status, updated_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON harness.eng_tasks TO service_role';
    EXECUTE 'GRANT USAGE ON SEQUENCE harness.eng_task_number TO service_role';
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
