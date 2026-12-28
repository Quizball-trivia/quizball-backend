-- Pass Chain joins the Daily questions maker (harness.daily-types.ts): its puzzles are drafts like the others, taken only
-- once its own switch is on, too. The rule of the kinds only gets wider; 20261230270100 checks the rows that are there.
SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  rule text;
  kinds text;
BEGIN
  SELECT conname, pg_get_expr(conbin, conrelid) INTO rule, kinds FROM pg_constraint
   WHERE conrelid = 'harness.type_drafts'::regclass AND contype = 'c' AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'harness.type_drafts'::regclass AND attname = 'kind')];
  IF rule IS NULL THEN RAISE EXCEPTION 'harness.type_drafts is missing the rule of its kinds'; END IF;
  EXECUTE format('ALTER TABLE harness.type_drafts DROP CONSTRAINT %I', rule);
  EXECUTE format('ALTER TABLE harness.type_drafts ADD CONSTRAINT %I CHECK ((%s) OR kind = ''pass_chain'') NOT VALID', rule, kinds);
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('types.pass_chain', 'false'::jsonb, 'Daily questions maker: whether it also takes the puzzles that wait for Pass Chain. Works only while the maker itself is on.')
ON CONFLICT (key) DO NOTHING;
