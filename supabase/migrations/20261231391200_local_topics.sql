-- Local desk: Kick Off topics of one country as ideas. The list is prepared by hand (harness.local_topics); a topic is suggested once its
-- picture, its names and enough number questions are there. A yes makes its category one that only the country sees, still closed, and
-- gives it to the question line; the backend opens it when it is full. Off until local_desk.ideas.topics is true.
-- Locks: harness.local_desk_ideas ACCESS EXCLUSIVE for a moment (a few hundred rows, no player reads them).
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE harness.local_topics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  country text NOT NULL CHECK (country ~ '^[a-z]{2,8}$'),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{1,80}$'),
  -- A new category gets this id; null for one that is there already and was switched off.
  new_category uuid UNIQUE,
  category_id uuid,
  -- What the topic is called in every language, what the page says of it, and what the writers have to know.
  names jsonb NOT NULL CHECK (jsonb_typeof(names) = 'object' AND names ->> 'en' <> ''),
  why jsonb NOT NULL CHECK (why ->> 'en' <> '' AND why ->> 'ka' <> ''),
  direction text NOT NULL DEFAULT '' CHECK (length(direction) <= 1000),
  image_url text CHECK (image_url ~ '^https://'),
  -- ready: may be suggested. filling: somebody said yes. open: players of the country have it. stopped: by a person.
  state text NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'filling', 'open', 'stopped')),
  idea_id uuid UNIQUE,
  editor_id uuid,
  editor_name text,
  started_at timestamptz,
  opened_at timestamptz,
  stopped_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT local_topics_begun CHECK (state = 'ready' OR (category_id IS NOT NULL AND idea_id IS NOT NULL AND editor_id IS NOT NULL AND started_at IS NOT NULL))
);

-- Number questions that wait for their topic: made from our football facts and written in every language before, never by an AI. The
-- backend hands them to the daily check as it needs them (request_id: with which request).
CREATE TABLE harness.local_topic_numbers (
  topic_id uuid NOT NULL REFERENCES harness.local_topics (id) ON DELETE CASCADE,
  place integer NOT NULL,
  item jsonb NOT NULL CHECK (jsonb_typeof(item -> 'prompt') = 'object' AND item -> 'prompt' ->> 'en' <> '' AND jsonb_typeof(item -> 'value') = 'number'),
  -- The question as Kick Off compares it: the same file twice adds nothing.
  key text NOT NULL,
  request_id uuid,
  -- Why it was not handed to the checkers after all. What they said of the others stands in harness.content_write_items.
  left_out text,
  PRIMARY KEY (topic_id, place),
  UNIQUE (topic_id, key)
);
ALTER TABLE harness.local_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.local_topic_numbers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.local_topics, harness.local_topic_numbers FROM PUBLIC, anon, authenticated;
GRANT ALL ON harness.local_topics, harness.local_topic_numbers TO service_role;

ALTER TABLE harness.local_desk_ideas
  DROP CONSTRAINT local_desk_ideas_kind_check,
  ADD CONSTRAINT local_desk_ideas_kind_check CHECK (kind IN ('questions', 'campaign', 'topic'));

INSERT INTO harness.policies (key, value, note) VALUES
  ('local_desk.ideas.topics', 'false', 'Local desk: Kick Off topics of one country may be suggested, filled and opened. Off stops all three; what is open stays open. Works only while local_desk.ideas.by_country is on.'),
  ('local_topics.at_once', '2', 'Local desk: so many Kick Off topics may be filled at the same time, all countries together, and one a country.'),
  ('local_topics.numbers', '20', 'Local desk: number questions a Kick Off topic of one country gets (12 at least, or it cannot open).'),
  ('local_topics.numbers_per_day', '40', 'Local desk: number questions handed to the daily check in a day (Georgian days), all topics together.'),
  ('content_check.zone_match.written_per_round', '10', 'Kick Off: places for written questions in a round of the daily check, 10 of its 20 at most: the other half stays for questions that are live.')
ON CONFLICT (key) DO NOTHING;
CREATE FUNCTION harness.local_topics_on() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT count(*) = 2 FROM harness.policies WHERE key IN ('local_desk.ideas.topics', 'local_desk.ideas.by_country') AND value = 'true'::jsonb
$$;
REVOKE ALL ON FUNCTION harness.local_topics_on() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harness.local_topics_on() TO service_role;
