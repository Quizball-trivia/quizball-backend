-- Easy, medium and hard corrected from what players really answer. Every change is written down here, so any night can be undone.
CREATE TABLE harness.label_changes (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  game         text NOT NULL,
  item_id      text NOT NULL,
  -- The question in the bank it was made from, when its label changed too, and what that one was.
  question_id  uuid,
  question_was text,
  was          text NOT NULL,
  now          text NOT NULL,
  right_count  integer NOT NULL,
  answers      integer NOT NULL,
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX harness_label_changes_recent ON harness.label_changes (game, at DESC);
ALTER TABLE harness.label_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.label_changes FROM PUBLIC;

-- Off until a person switches it on: it changes which boards players meet.
INSERT INTO harness.makers (id, on_switch, says) VALUES ('ttt-labels', false, '') ON CONFLICT (id) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.label_changes TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
