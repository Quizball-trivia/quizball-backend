-- No alert bodies, names, texts, or editor identifiers.
-- An alarm is one row on the day it began (Georgia time), however long it lasts.
CREATE TABLE harness.alarm_days (
  day date NOT NULL,
  source text NOT NULL,
  key text NOT NULL,
  first_seen timestamptz NOT NULL,
  last_seen timestamptz NOT NULL,
  stopped_at timestamptz,
  cleared_at timestamptz,
  person boolean NOT NULL DEFAULT false,
  retried boolean NOT NULL DEFAULT false,
  marked_false boolean NOT NULL DEFAULT false,
  PRIMARY KEY (day,source,key)
);
CREATE INDEX alarm_days_open ON harness.alarm_days(source) WHERE cleared_at IS NULL;
CREATE TABLE harness.proof_days (
  day date NOT NULL,
  source text NOT NULL,
  sampled_at timestamptz NOT NULL,
  waiting integer,
  PRIMARY KEY (day,source)
);
ALTER TABLE harness.alarm_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.proof_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.alarm_days, harness.proof_days FROM PUBLIC;
