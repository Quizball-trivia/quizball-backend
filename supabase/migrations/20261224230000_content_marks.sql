-- What the team thinks of what a game asks: good or bad, and why, on any question, puzzle or day HQ shows. The agents
-- that write and judge read the latest ones; for what a script makes, the reasons say which rule to change.
CREATE TABLE harness.content_marks (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Where it stands in HQ: harness.game-shelves.ts (game, shelf) and the item's id there.
  game       text NOT NULL CHECK (length(game) BETWEEN 1 AND 40),
  shelf      text NOT NULL CHECK (length(shelf) BETWEEN 1 AND 40),
  item_id    text NOT NULL CHECK (length(item_id) BETWEEN 1 AND 200),
  mark       text NOT NULL CHECK (mark IN ('good', 'bad')),
  reasons    text[] NOT NULL DEFAULT '{}',
  note       text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  -- As it read then: the item may be changed or taken out because of this mark.
  title      text NOT NULL DEFAULT '',
  lines      jsonb NOT NULL DEFAULT '[]'::jsonb,
  tags       text[] NOT NULL DEFAULT '{}',
  made_by    text NOT NULL DEFAULT '',
  -- Who said it: the name as it was, and the HQ member it belongs to.
  member     text NOT NULL,
  member_id  text NOT NULL,
  marked_at  timestamptz NOT NULL DEFAULT now(),
  -- A bad one somebody dealt with.
  settled_by text,
  settled_at timestamptz,
  UNIQUE (game, shelf, item_id, member_id)
);
CREATE INDEX content_marks_latest ON harness.content_marks (game, marked_at DESC);
ALTER TABLE harness.content_marks ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON harness.content_marks TO service_role';
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
