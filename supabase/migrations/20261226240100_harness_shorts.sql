-- HQ → Marketing → Shorts (harness.shorts.ts). The Shorts Maker runs on its own server and keeps its work there. It sends HQ
-- what the page shows, and takes with it what people asked for in the meantime.
SET LOCAL lock_timeout = '3s';

-- One row: the page as the maker last sent it.
CREATE TABLE harness.shorts_board (
  one        boolean PRIMARY KEY DEFAULT true CHECK (one),
  view       jsonb CHECK (view IS NULL OR jsonb_typeof(view) = 'object'),
  -- When the maker last asked for work, and when a person last had the page open (it asks more often then).
  seen_at    timestamptz,
  looked_at  timestamptz
);
INSERT INTO harness.shorts_board DEFAULT VALUES;
ALTER TABLE harness.shorts_board ENABLE ROW LEVEL SECURITY;

-- What a person asked for on the page, done by the maker in this order.
CREATE TABLE harness.shorts_asks (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  path       text[] NOT NULL CHECK (cardinality(path) BETWEEN 1 AND 3),
  body       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(body) = 'object'),
  by_user    uuid,
  by_name    text NOT NULL,
  state      text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'done', 'refused')),
  message    text,
  -- The person was still there when the maker refused it. Else the page shows it for a day.
  told       boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at    timestamptz
);
CREATE INDEX harness_shorts_asks_open ON harness.shorts_asks (id) WHERE state = 'waiting' OR (state = 'refused' AND NOT told);
ALTER TABLE harness.shorts_asks ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON harness.shorts_board, harness.shorts_asks TO service_role;
  END IF;
  -- The finished Shorts and the small face pictures. Private: the page gets links that run out.
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES ('hq-shorts', 'hq-shorts', false, 52428800, ARRAY['video/mp4', 'image/jpeg'])
    ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit, allowed_mime_types = EXCLUDED.allowed_mime_types;
  END IF;
END $$;
