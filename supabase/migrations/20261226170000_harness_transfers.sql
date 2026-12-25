-- HQ → Content → Transfers: who joined which club this season, and whether our games count it already. The Transfer
-- Watcher on the football database's computer sends the whole season every day (harness.transfers.ts).
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.transfers (
  season      integer NOT NULL CHECK (season BETWEEN 2020 AND 2100),   -- 2026 is 2026/27
  id          text NOT NULL,                                           -- the watcher's own key of the man and his new club
  name        text NOT NULL,
  from_club   text NOT NULL DEFAULT '',
  to_club     text NOT NULL,
  league      text,                                                    -- our key of a league the games ask for; null: another one
  kind        text NOT NULL CHECK (kind IN ('move', 'loan')),
  day         date,
  games       integer NOT NULL DEFAULT 0 CHECK (games >= 0),
  state       text NOT NULL CHECK (state IN ('counted', 'missing', 'waits', 'unsure', 'unknown')),
  lacks       text[] NOT NULL DEFAULT '{}',                            -- what the games do not count yet, in words
  first_seen  timestamptz NOT NULL DEFAULT now(),
  counted_at  timestamptz,                                             -- the first time the games counted it
  sent_at     timestamptz NOT NULL,
  PRIMARY KEY (season, id)
);
CREATE INDEX harness_transfers_shown ON harness.transfers (season, state, day DESC NULLS LAST);
ALTER TABLE harness.transfers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.transfers FROM PUBLIC;
