-- Georgia calendar days. Only aggregate counts and controlled game keys. The two account
-- rows use one bit per hour so multiple observations in an hour count just once.
CREATE TABLE harness.maker_cost_days (
  day date NOT NULL,
  game text NOT NULL,
  live integer NOT NULL DEFAULT 0,
  runs numeric NOT NULL DEFAULT 0,
  tokens numeric NOT NULL DEFAULT 0,
  refused_tokens numeric NOT NULL DEFAULT 0,
  list_cents numeric NOT NULL DEFAULT 0,
  tokens_per_live numeric GENERATED ALWAYS AS (round(tokens / nullif(live, 0), 2)) STORED,
  runs_per_live numeric GENERATED ALWAYS AS (round(runs / nullif(live, 0), 2)) STORED,
  refused_share numeric GENERATED ALWAYS AS (round(refused_tokens / nullif(tokens, 0), 5)) STORED,
  counted boolean NOT NULL DEFAULT false,
  observed bit(24),
  unavailable bit(24),
  hours_seen integer GENERATED ALWAYS AS (bit_count(observed)) STORED,
  hours_without_account integer GENERATED ALWAYS AS (bit_count(unavailable)) STORED,
  PRIMARY KEY (day, game)
);
COMMENT ON COLUMN harness.maker_cost_days.list_cents IS 'USD cents at list price, nothing is paid';
ALTER TABLE harness.maker_cost_days ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'qb_ai_readonly') THEN
    GRANT SELECT ON harness.maker_cost_days TO qb_ai_readonly;
    CREATE POLICY read_maker_costs ON harness.maker_cost_days FOR SELECT TO qb_ai_readonly USING (true);
  END IF;
END $$;
