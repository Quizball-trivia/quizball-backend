-- Rules that settle a player report without a person (src/modules/harness/harness.report-rules.ts). Off until a person sets
-- reports.rules.on to true. How many items each rule has taken, so that every 10th goes to a person as a sample: a counter, not chance.
-- New table and one policy row only: no existing row is read or rewritten.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

CREATE TABLE IF NOT EXISTS harness.report_rule_counts (
  rule text PRIMARY KEY CHECK (rule ~ '^[a-z0-9-]{2,40}$'),
  n integer NOT NULL DEFAULT 0 CHECK (n >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE harness.report_rule_counts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.report_rule_counts FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.report_rule_counts TO service_role;
  END IF;
END $$;

INSERT INTO harness.policies (key, value, note) VALUES
  ('reports.rules.on', 'false', 'Let rules close player reports that need no person (Tic Tac Toe refusals our records explain, closed Top 10 and What Minute? days not used again), and park reports only the player''s words could explain. Every 10th closure of a rule goes to a person.')
ON CONFLICT (key) DO NOTHING;
