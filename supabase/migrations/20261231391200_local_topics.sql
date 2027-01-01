-- Local desk: Kick Off topics of one country as ideas. The list is prepared by hand (harness.local_topics); a topic is suggested once its
-- picture, its names and enough number questions are there. A yes makes its category one that only the country sees, still closed, and
-- gives it to the question line; the backend opens it when it is full. Off until local_desk.ideas.topics is true.
-- Locks: harness.local_desk_ideas ACCESS EXCLUSIVE for a moment (a few hundred rows, no player reads them); public.categories and
-- public.questions SHARE ROW EXCLUSIVE for the two triggers: players read on, a writer waits that moment. Nothing is read of either.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE harness.local_topics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  country text NOT NULL CHECK (country ~ '^[a-z]{2,8}$'),
  -- Never the place where the questions of a country's solo games stand.
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{1,80}$' AND slug NOT LIKE 'local-football-%'),
  -- A new category gets this id; null for one that is there already and was switched off.
  new_category uuid UNIQUE,
  category_id uuid UNIQUE,
  -- What the topic is called in every language, what the page says of it, and what the writers have to know.
  names jsonb NOT NULL CHECK (jsonb_typeof(names) = 'object' AND length(names ->> 'en') BETWEEN 1 AND 120),
  why jsonb NOT NULL CHECK (why ->> 'en' <> '' AND why ->> 'ka' <> ''),
  direction text NOT NULL DEFAULT '' CHECK (length(direction) <= 1000),
  image_url text CHECK (image_url ~ '^https://' AND length(image_url) <= 500),
  -- ready: may be suggested. filling: somebody said yes. open: players of the country have it. stopped: by a person. short: too few of its
  -- number questions passed, and there are no more.
  state text NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'filling', 'open', 'stopped', 'short')),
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
  -- Which fact of our football database it asks about, for whoever looks into one.
  fact text,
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

-- ── its questions reach nobody but Kick Off ────────────────────────────────
-- From the yes on, also after a stop: whatever is written for its category goes into the bank hidden, as the questions of one country do.
CREATE FUNCTION harness.is_local_topic(p_category uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM harness.local_topics t WHERE t.category_id = p_category AND t.state <> 'ready')
$$;
REVOKE ALL ON FUNCTION harness.is_local_topic(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harness.is_local_topic(uuid) TO service_role;

-- ── its category stays what it is ──────────────────────────────────────────
-- From the yes on, for good. Kick Off and every other game go by the category alone (market, market_only, is_active), so those three are kept
-- right here, whoever writes them: HQ, the CMS, a script. Every refusal names the constraint "country_topic"; the backend shows its words.
CREATE FUNCTION harness.country_topic_category() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  t harness.local_topics;
BEGIN
  SELECT * INTO t FROM harness.local_topics WHERE category_id = OLD.id AND state <> 'ready';
  IF NOT FOUND THEN RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END; END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'This category is a Kick Off topic for one country and cannot be deleted. Switch it off instead.' USING ERRCODE = '23514', CONSTRAINT = 'country_topic';
  END IF;
  IF NEW.id <> OLD.id OR NEW.slug <> OLD.slug OR NEW.campaign_only OR NOT NEW.market_only OR NEW.market IS DISTINCT FROM t.country THEN
    RAISE EXCEPTION 'This category is a Kick Off topic for one country. Who sees it cannot be changed.' USING ERRCODE = '23514', CONSTRAINT = 'country_topic';
  END IF;
  IF NEW.is_active AND t.state <> 'open' THEN
    RAISE EXCEPTION 'This Kick Off topic is not open: % It cannot be switched on by hand.', CASE t.state WHEN 'filling' THEN 'it is being filled, and opens by itself.' ELSE 'it was stopped, or had too few number questions.' END
      USING ERRCODE = '23514', CONSTRAINT = 'country_topic';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER country_topic_stays BEFORE UPDATE OF id, slug, market, market_only, is_active, campaign_only OR DELETE ON public.categories
  FOR EACH ROW EXECUTE FUNCTION harness.country_topic_category();

-- The other side: a topic begins, opens and ends only with its category as it has to be, and its row is never lost while it says whose it is.
CREATE FUNCTION harness.country_topic_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.state <> 'ready' THEN
    IF TG_OP = 'DELETE' OR NEW.state = 'ready' OR NEW.category_id IS DISTINCT FROM OLD.category_id OR NEW.country <> OLD.country OR NEW.slug <> OLD.slug THEN
      RAISE EXCEPTION 'a Kick Off topic that somebody said yes to keeps its row, country and category' USING ERRCODE = '23514', CONSTRAINT = 'country_topic';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.state <> 'ready' THEN
    -- Held, so that nobody changes it between this look and the end of the step.
    PERFORM 1 FROM public.categories c WHERE c.id = NEW.category_id AND c.slug = NEW.slug AND c.market_only AND c.market = NEW.country AND NOT c.campaign_only AND (NOT c.is_active OR NEW.state = 'open') FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'the category of a Kick Off topic has to be its country''s own, and closed until the topic is open' USING ERRCODE = '23514', CONSTRAINT = 'country_topic'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER country_topic_row BEFORE INSERT OR UPDATE OR DELETE ON harness.local_topics FOR EACH ROW EXECUTE FUNCTION harness.country_topic_row();

-- And a hidden question stays where it was approved: in another category it would be another country's.
CREATE FUNCTION harness.country_topic_question() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  -- Both held before the look below: a yes takes its category FOR UPDATE, so one of the two waits and then sees what the other did.
  PERFORM 1 FROM public.categories c WHERE c.id IN (OLD.category_id, NEW.category_id) ORDER BY c.id FOR KEY SHARE;
  IF EXISTS (SELECT 1 FROM harness.local_topics t WHERE t.category_id IN (OLD.category_id, NEW.category_id) AND t.state <> 'ready') THEN
    RAISE EXCEPTION 'This question is only for the players of one country. It cannot be moved into or out of a Kick Off topic.' USING ERRCODE = '23514', CONSTRAINT = 'country_topic';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER country_topic_question BEFORE UPDATE OF category_id ON public.questions
  FOR EACH ROW WHEN (OLD.category_id IS DISTINCT FROM NEW.category_id AND (OLD.visibility = 'local' OR NEW.visibility = 'local')) EXECUTE FUNCTION harness.country_topic_question();
REVOKE ALL ON FUNCTION harness.country_topic_category(), harness.country_topic_row(), harness.country_topic_question() FROM PUBLIC;

-- As in 20261231390200, and for a topic.
CREATE OR REPLACE FUNCTION harness.publish_item(
  p_item uuid,
  p_version integer,
  p_status text,
  p_prompt jsonb,
  p_explanation jsonb,
  p_payload jsonb,
  p_created_by uuid DEFAULT NULL
)
RETURNS SETOF harness.items
LANGUAGE plpgsql
SET search_path = harness, public, pg_temp
AS $$
DECLARE
  it harness.items;
  b harness.briefs;
  v_local boolean;
  -- For a Kick Off topic of one country: as hidden as a local one, but no solo game has it and nobody looks at a card of it.
  v_topic boolean;
  found text;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('draft', 'published') THEN
    RAISE EXCEPTION 'status must be draft or published' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO it FROM harness.items WHERE id = p_item FOR UPDATE;
  IF it.id IS NULL OR it.stage <> 'approved' OR it.version IS DISTINCT FROM p_version THEN RETURN; END IF;
  SELECT * INTO b FROM harness.briefs WHERE id = it.brief_id;
  v_local := b.local_game IS NOT NULL;
  -- Held to the end, as the new question holds it anyway: a yes that makes this category a topic comes before the look below, or after the question.
  PERFORM 1 FROM public.categories c WHERE c.id = it.category_id FOR KEY SHARE;
  v_topic := NOT v_local AND harness.is_local_topic(it.category_id);
  -- Questions are released as drafts now: one for a country has no place to wait among those. It stays as it is, says why, and
  -- goes in by itself when they are released again.
  IF (v_local OR v_topic) AND p_status = 'draft' THEN
    UPDATE harness.items SET updated_at = now(), last_issues = '[{"code": "release-is-draft", "path": "release", "message": "classic.release_status is \"draft\". A question for one country waits until it is \"published\"."}]' WHERE id = it.id;
    RETURN;
  END IF;

  -- The question carries its item's id. A draft with that id was left by a release that was cut off, maybe before the item
  -- was written anew: it gets the words that passed the checks. One that is in the game or was taken out stays as it is.
  INSERT INTO public.questions AS q (id, category_id, type, difficulty, status, prompt, explanation, created_by, visibility, ranked_eligible)
  VALUES (it.id, it.category_id, 'mcq_single', it.difficulty, 'draft', p_prompt, p_explanation, p_created_by, CASE WHEN v_local OR v_topic THEN 'local' ELSE 'public' END, NOT (v_local OR v_topic))
  ON CONFLICT (id) DO UPDATE SET category_id = EXCLUDED.category_id, difficulty = EXCLUDED.difficulty, prompt = EXCLUDED.prompt, explanation = EXCLUDED.explanation
   WHERE q.status = 'draft';
  SELECT status INTO found FROM public.questions WHERE id = it.id FOR UPDATE;
  -- A local question never goes out as one for everybody, whatever stood there before.
  IF (v_local OR v_topic) AND NOT EXISTS (SELECT 1 FROM public.questions WHERE id = it.id AND visibility = 'local') THEN
    RAISE EXCEPTION 'question % was ordered for one country and stands in the bank for everybody', it.id USING ERRCODE = '42501';
  END IF;
  -- Also when its answers are missing: the words of a question that stays as it is get no answers from here.
  IF found = 'draft' THEN
    INSERT INTO public.question_payloads (question_id, payload) VALUES (it.id, p_payload)
    ON CONFLICT (question_id) DO UPDATE SET payload = EXCLUDED.payload;
  END IF;
  IF p_status = 'published' AND found = 'draft' THEN
    IF v_local THEN PERFORM harness.local_item_filed(it, b, p_prompt, p_payload); END IF;
    UPDATE public.questions SET status = 'published' WHERE id = it.id;
  END IF;

  RETURN QUERY SELECT * FROM harness.transition(
    it.id, 'approved', it.version,
    -- Taken out by a person: the item is not in the game either.
    CASE WHEN found = 'archived' THEN 'retired' WHEN p_status = 'published' OR found = 'published' THEN 'live' ELSE 'approved' END,
    jsonb_build_object('question_id', it.id) || CASE WHEN v_local OR v_topic THEN '{"last_issues": []}'::jsonb ELSE '{}' END);
END;
$$;

-- As in 20261231370000, and the hidden questions of a topic wait there too.
CREATE OR REPLACE FUNCTION harness.kick_off_health(p_target integer, p_per_day integer, p_next text[])
RETURNS TABLE (
  category_id uuid, slug text, views_30d bigint, pool bigint, in_pipeline bigint, needed bigint, shortage bigint,
  pool_easy bigint, pool_medium bigint, pool_hard bigint, pipe_easy bigint, pipe_medium bigint, pipe_hard bigint
)
LANGUAGE sql
STABLE
SET search_path = public, harness, pg_temp
AS $$
  WITH shelf AS (
    -- Not live yet: one the daily check is still to answer for (content_pending).
    SELECT (rp.payload->'category'->>'id')::uuid AS category_id, rp.difficulty, rp.enabled AS live
      FROM public.room_pool rp
     WHERE rp.game = 'zone_match' AND rp.tags @> ARRAY['mcq']::text[]
       AND (rp.enabled OR EXISTS (SELECT 1 FROM public.content_pending w WHERE w.game = rp.game AND w.item_id = rp.item_id))
       AND rp.payload->'category'->>'id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  ), wanted AS (
    SELECT DISTINCT s.category_id, p_target AS n FROM shelf s WHERE s.live
    UNION ALL
    SELECT c.id, least(p_target, 60) FROM public.categories c
     WHERE c.slug = ANY(p_next) AND NOT EXISTS (SELECT 1 FROM shelf s WHERE s.live AND s.category_id = c.id)
  ), bank AS MATERIALIZED (
    -- What a ranked game may ask at all (rankedBankSql in room.repo.ts), but for its picture: see `waiting`.
    SELECT q.id, q.category_id, q.difficulty, 'zq-' || left(encode(sha256(convert_to(q.id::text, 'UTF8')), 'hex'), 16) AS item_id
      FROM public.questions q
     WHERE q.type = 'mcq_single' AND q.status = 'published'
       -- Those of a topic of one country are hidden from every other game (rankedBankSql says the same).
       AND (q.visibility = 'public' AND q.ranked_eligible OR q.visibility = 'local' AND q.category_id IN (SELECT t.category_id FROM harness.local_topics t WHERE t.state IN ('filling', 'open')))
       AND left(md5(q.id::text), 1) NOT IN ('0', '1', '2', '3')
       AND q.category_id IN (SELECT w.category_id FROM wanted w)
  ), ruled AS MATERIALIZED (
    SELECT DISTINCT i.question_id FROM harness.items i
      JOIN harness.contracts k ON k.mode = i.mode AND k.version = i.contract_version AND k.body @> '{"bar": 1}'::jsonb
     WHERE i.stage = 'live' AND i.question_id IS NOT NULL
  ), judged AS MATERIALIZED (
    SELECT j.item_id, j.verdict, j.text_hash FROM public.content_quality j WHERE j.game = 'zone_match'
  ), out_of_it AS MATERIALIZED (
    -- In the game already; or turned down by a checker, or asked by the daily check before: it will not get in.
    SELECT rp.item_id FROM public.room_pool rp WHERE rp.game = 'zone_match'
    UNION
    SELECT k.item_id FROM public.content_checks k WHERE k.game = 'zone_match' AND (k.checker IN ('codex', 'claude') OR k.verdict NOT IN ('ok', 'unsure'))
  ), hopes AS MATERIALIZED (
    -- Called good by the quality judge, or written under the editors' rules and not judged otherwise. Only of these few the
    -- texts are read below: read for the whole bank, that is most of what this function does, and too slow after a restart.
    SELECT b.id, b.category_id, b.difficulty, j.text_hash FROM bank b
      LEFT JOIN judged j ON j.item_id = b.item_id LEFT JOIN ruled r ON r.question_id = b.id LEFT JOIN out_of_it x ON x.item_id = b.item_id
     WHERE x.item_id IS NULL AND (j.verdict = 'good' OR (j.verdict IS NULL AND r.question_id IS NOT NULL))
  ), waiting AS (
    SELECT h.category_id, h.difficulty FROM hopes h
      JOIN public.questions q ON q.id = h.id JOIN public.question_payloads qp ON qp.question_id = h.id
     WHERE NOT (qp.payload ? 'image') AND harness.kick_off_shape(qp.payload)
       AND (h.text_hash IS NULL OR h.text_hash = harness.kick_off_text_hash(q.prompt, qp.payload))
  ), pool AS (
    SELECT s.category_id, count(*) AS n,
           count(*) FILTER (WHERE s.difficulty = 'easy') AS e,
           count(*) FILTER (WHERE s.difficulty = 'medium') AS m,
           count(*) FILTER (WHERE s.difficulty = 'hard') AS h
      FROM (SELECT f.category_id, f.difficulty FROM shelf f UNION ALL SELECT * FROM waiting) s GROUP BY 1
  ), pipe AS (
    SELECT i.category_id, count(*) AS n,
           count(*) FILTER (WHERE i.difficulty = 'easy') AS e,
           count(*) FILTER (WHERE i.difficulty = 'medium') AS m,
           count(*) FILTER (WHERE i.difficulty = 'hard') AS h
      FROM harness.items i
      LEFT JOIN public.questions pq ON pq.id = i.question_id
     WHERE i.mode = 'classic'
       AND i.stage IN ('draft', 'validated', 'verified', 'localized', 'approved')
       AND (pq.id IS NULL OR pq.status = 'draft')
       AND NOT (i.released_at IS NOT NULL AND i.question_id IS NULL)
     GROUP BY 1
  ), ordered AS (
    SELECT b.category_id, sum(b.count) AS n, count(*) AS briefs FROM harness.briefs b WHERE b.mode = 'classic' AND b.status = 'open' GROUP BY 1
  ), failed AS (
    -- What was asked for in the last seven days and what came to nothing: questions turned down, and orders given up.
    -- Imported items are excluded from maker failure rates.
    SELECT t.category_id, sum(t.bad) AS n, sum(t.asked) AS asked FROM (
      SELECT i.category_id, count(*) FILTER (WHERE i.stage IN ('rejected', 'escalated')) AS bad, count(*) AS asked FROM harness.items i
       WHERE i.mode = 'classic'
         AND coalesce(jsonb_typeof(i.scope -> 'import_origin'), 'null') = 'null'
         AND i.created_at > now() - interval '7 days' GROUP BY 1
      UNION ALL
      SELECT b.category_id, sum(b.count), sum(b.count) FROM harness.briefs b
       WHERE b.mode = 'classic' AND b.status = 'cancelled' AND b.source = 'health' AND b.created_at > now() - interval '7 days'
         AND NOT EXISTS (SELECT 1 FROM harness.items i WHERE i.brief_id = b.id) GROUP BY 1
    ) t GROUP BY 1
  ), orders AS (
    SELECT greatest(1, coalesce((SELECT floor((p.value #>> '{}')::numeric)::int FROM harness.policies p WHERE p.key = 'classic.brief_size' AND jsonb_typeof(p.value) = 'number'), 10)) AS size,
           greatest(1, coalesce((SELECT floor((p.value #>> '{}')::numeric)::int FROM harness.policies p WHERE p.key = 'classic.max_open_briefs_per_category' AND jsonb_typeof(p.value) = 'number'), 1)) AS briefs,
           -- Without the editors' rules in the active contract nothing they write could get in: order nothing.
           CASE WHEN EXISTS (SELECT 1 FROM harness.contracts k WHERE k.mode = 'classic' AND k.active AND k.body @> '{"bar": 1}'::jsonb)
             -- Ordered and not written yet counts too; imported items do not consume ordinary daily writing allowance.
             THEN p_per_day - (SELECT count(*) FROM harness.items i WHERE i.mode = 'classic'
                    AND coalesce(jsonb_typeof(i.scope -> 'import_origin'), 'null') = 'null'
                    AND i.created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi')
                  - (SELECT coalesce(sum(o.n), 0) FROM ordered o)
             ELSE 0 END AS remaining
  ), played AS MATERIALIZED (
    -- What players of each country played in the last four weeks: offered to them, and not banned but chosen or dealt.
    SELECT p.market, p.key, sum(p.plays)::numeric AS n FROM harness.country_plays p
     WHERE p.game = 'zone-match' AND p.key ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' AND p.day >= (now() AT TIME ZONE 'Asia/Tbilisi')::date - 28
     GROUP BY 1, 2 HAVING sum(p.plays) > 0
  ), lands AS (
    SELECT p.market, sum(p.n) AS n FROM played p GROUP BY 1
  ), liked AS (
    -- A country counts by the square root of its plays: a small one is heard, a big one still weighs more.
    SELECT p.key::uuid AS category_id, sum(p.n / l.n * sqrt(l.n)) / (SELECT sum(sqrt(a.n)) FROM lands a) AS share
      FROM played p JOIN lands l ON l.market = p.market GROUP BY 1
  ), topics AS (
    -- Players see the World Cup as one card (zone-match.topics.ts): its own category and four of the others share its plays.
    SELECT w.category_id, c.slug = 'world-cup' AS card,
           c.slug IN ('wcgroupstage', 'argentina-1978', 'mexico-1970', 'west-germany-1974') OR (c.slug ~ '(^|-)world-cup(-|$)' AND c.slug !~ '(^|-)club-world-cup(-|$)') AS cup
      FROM wanted w JOIN public.categories c ON c.id = w.category_id
  ), cup AS (
    SELECT sum(l.share) AS share, count(*) AS n FROM topics t LEFT JOIN liked l ON l.category_id = t.category_id WHERE t.cup
  ), demand AS (
    SELECT t.category_id, CASE WHEN NOT t.cup OR u.n < 2 THEN l.share WHEN t.card THEN u.share / 5 ELSE u.share * 4 / 5 / (u.n - 1) END AS share
      FROM topics t CROSS JOIN cup u LEFT JOIN liked l ON l.category_id = t.category_id
  ), rows AS (
    SELECT c.id, c.slug, w.n AS needed, coalesce(p.n, 0) AS pool, coalesce(x.n, 0) AS pipe, coalesce(o.n, 0) AS ordered,
           w.n - coalesce(p.n, 0) - coalesce(x.n, 0) - coalesce(o.n, 0) AS gap,
           CASE WHEN coalesce(o.briefs, 0) >= (SELECT r.briefs FROM orders r) THEN 0 ELSE (SELECT r.size * r.briefs FROM orders r) - coalesce(o.n, 0) END AS room,
           coalesce(t.priority, 'normal') AS priority, coalesce(f.n, 0) AS failed, coalesce(f.n >= 10 AND f.n * 2 > f.asked, false) AS failing,
           w.category_id IN (SELECT harness.kick_off_first()) AS first,
           coalesce(p.n, 0) + coalesce(x.n, 0) + coalesce(o.n, 0) < 45 AS starved,
           coalesce(d.share, 0) / greatest(coalesce(p.n, 0) + coalesce(x.n, 0) + coalesce(o.n, 0), 1) AS worn,
           md5(c.id::text || (now() AT TIME ZONE 'Asia/Tbilisi')::date::text) AS chance,
           coalesce(p.e, 0) AS pe, coalesce(p.m, 0) AS pm, coalesce(p.h, 0) AS ph, coalesce(x.e, 0) AS xe, coalesce(x.m, 0) AS xm, coalesce(x.h, 0) AS xh
      FROM wanted w
      -- One being prepared (p_next) may still be closed to the other games.
      JOIN public.categories c ON c.id = w.category_id AND (c.is_active OR c.slug = ANY(p_next))
      LEFT JOIN demand d ON d.category_id = w.category_id
      LEFT JOIN pool p ON p.category_id = w.category_id
      LEFT JOIN pipe x ON x.category_id = w.category_id
      LEFT JOIN ordered o ON o.category_id = w.category_id
      LEFT JOIN failed f ON f.category_id = w.category_id
      LEFT JOIN harness.steering t ON t.category_id = w.category_id
  ), wants AS (
    SELECT r.*, CASE WHEN r.priority = 'hold' THEN 0 ELSE greatest(0, least(r.gap, r.room)) END AS want FROM rows r
  ), places AS (
    SELECT v.*, row_number() OVER (PARTITION BY v.want > 0 ORDER BY v.worn DESC, v.gap - v.failed DESC, v.chance) AS by_play,
           row_number() OVER (PARTITION BY v.want > 0 ORDER BY v.gap - v.failed DESC, v.chance) AS by_gap FROM wants v
  ), turns AS (
    -- First what the team asked for, then what is close to leaving the draft (it needs 30), then where the questions wear
    -- out fastest: most played for the questions it has. Every fifth place is for the emptiest of the rest.
    -- One whose questions mostly come to nothing goes last for a week, or it would take every day's number.
    SELECT v.*, row_number() OVER (ORDER BY v.failing, v.first DESC, v.starved DESC, least(v.by_play, v.by_gap * 5), v.by_gap, v.chance) AS turn FROM places v
  ), shared AS (
    SELECT v.*, greatest(0, least(v.want, (SELECT r.remaining FROM orders r) - coalesce(sum(v.want) OVER (ORDER BY v.turn ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0))) AS share FROM turns v
  )
  -- The worker takes what is ordered off again, so that is added back.
  SELECT s.id, s.slug, 0::bigint, s.pool, s.pipe, s.needed::bigint, CASE WHEN s.share > 0 THEN s.ordered + s.share ELSE 0 END::bigint,
         s.pe, s.pm, s.ph, s.xe, s.xm, s.xh
    FROM shared s
   ORDER BY 7 DESC, s.turn;
$$;

-- As in 20261221130000, but never for a topic that was stopped.
CREATE OR REPLACE FUNCTION harness.content_write_take(p_kind text, p_writer text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = harness, public, pg_temp
AS $$
DECLARE
  r harness.content_write_requests;
  cat text;
  category jsonb;
  v_claim uuid := gen_random_uuid();
BEGIN
  LOOP
    SELECT * INTO r FROM harness.content_write_requests WHERE game = 'zone_match' AND kind = p_kind AND status = 'waiting'
     ORDER BY requested_at LIMIT 1 FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN NULL; END IF;
    cat := r.category_id;
    IF cat IS NULL THEN
      -- The thinnest category, but not one already being written for, nor one whose writer came back empty lately:
      -- otherwise a category with nothing left to write would be asked again every day and the next never reached.
      -- Only a category in play (live four-option questions): one the last pool load retired is brought back by hand.
      SELECT c.id INTO cat FROM (
        SELECT payload->'category'->>'id' AS id FROM public.room_pool
         WHERE game = 'zone_match' AND enabled AND tags @> ARRAY['mcq']::text[] AND payload->'category'->>'id' ~ '^[0-9a-f-]{36}$'
           -- Nothing more is made for a topic of one country that was stopped.
           AND payload->'category'->>'id' NOT IN (SELECT t.category_id::text FROM harness.local_topics t WHERE t.state IN ('stopped', 'short')) GROUP BY 1) c
        LEFT JOIN public.room_pool p ON p.game = 'zone_match' AND p.enabled AND p.tags @> ARRAY[p_kind]::text[] AND p.payload->'category'->>'id' = c.id
       GROUP BY c.id
       ORDER BY EXISTS (SELECT 1 FROM harness.content_write_requests q WHERE q.game = 'zone_match' AND q.kind = p_kind AND q.category_id = c.id AND q.id <> r.id
                         AND (q.status IN ('writing', 'checking') OR (q.status = 'failed' AND q.finished_at > now() - interval '3 days'))),
                count(p.item_id), c.id
       LIMIT 1;
    END IF;
    SELECT payload->'category' INTO category FROM public.room_pool
     WHERE game = 'zone_match' AND tags @> ARRAY['mcq']::text[] AND payload->'category'->>'id' = cat ORDER BY enabled DESC, item_id LIMIT 1;
    EXIT WHEN category IS NOT NULL;
    UPDATE harness.content_write_requests SET status = 'failed', note = 'No such category', updated_at = now(), finished_at = now() WHERE id = r.id;
  END LOOP;
  UPDATE harness.content_write_requests SET status = 'writing', category_id = cat, claim = v_claim, note = left('Writing: ' || p_writer, 500), updated_at = now() WHERE id = r.id;
  RETURN jsonb_build_object(
    'id', r.id, 'claim', v_claim, 'kind', r.kind, 'wanted', r.wanted, 'category', category,
    'asked', coalesce((SELECT jsonb_agg(x.prompt) FROM (
      SELECT payload->'prompt'->>'en' AS prompt FROM public.room_pool WHERE game = 'zone_match' AND payload->'category'->>'id' = cat
      UNION SELECT payload->'prompt'->>'en' FROM harness.content_write_items WHERE game = 'zone_match' AND payload->'category'->>'id' = cat) x
     WHERE x.prompt IS NOT NULL), '[]'::jsonb));
END;
$$;

NOTIFY pgrst, 'reload schema';
