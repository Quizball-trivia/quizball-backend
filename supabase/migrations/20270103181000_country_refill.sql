-- HQ refills the countries' own careers and line-ups by itself: when one lasts less than local-content.floor days it writes an order
-- here (harness.refill.ts), the football database's server hands in drafts for it, and the line of the daily questions checks them
-- like every other one. Off until somebody switches it on.
SET LOCAL lock_timeout = '3s';

CREATE TABLE harness.refill_orders (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  game       text NOT NULL CHECK (game IN ('careerPath', 'missingXi')),
  market     text NOT NULL CHECK (market ~ '^[a-z]{2,8}$'),
  wanted     integer NOT NULL CHECK (wanted BETWEEN 1 AND 20),
  -- How long it lasted when this was ordered.
  days_left  integer NOT NULL CHECK (days_left >= 0),
  -- open: nobody has brought anything yet. filled: drafts came. Why it ended with nothing (`reason` in words): nothing: nothing good
  -- can be made; refused: no draft passed the checks; expired: nobody brought any in time; cancelled: a person took it back.
  state      text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'filled', 'nothing', 'refused', 'expired', 'cancelled')),
  reason     text NOT NULL DEFAULT '' CHECK (length(reason) <= 400),
  -- How many more could have been brought, and for how long after it ended this game and country is not ordered for again.
  more       integer NOT NULL DEFAULT 0 CHECK (more >= 0),
  rest_days  integer NOT NULL DEFAULT 0 CHECK (rest_days BETWEEN 0 AND 90),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at  timestamptz,
  CHECK ((state = 'open') = (closed_at IS NULL)),
  CHECK (state IN ('open', 'filled') OR length(btrim(reason)) > 0)
);
CREATE UNIQUE INDEX refill_orders_one_open ON harness.refill_orders (game, market) WHERE state = 'open';
CREATE INDEX refill_orders_recent ON harness.refill_orders (game, market, created_at DESC);

-- The drafts of an order, why they are the country's, and the page that says so.
CREATE TABLE harness.refill_items (
  question_id  uuid PRIMARY KEY REFERENCES public.questions(id) ON DELETE CASCADE,
  order_id     uuid NOT NULL REFERENCES harness.refill_orders(id) ON DELETE CASCADE,
  why          text NOT NULL CHECK (length(btrim(why)) BETWEEN 1 AND 500),
  quote        text NOT NULL CHECK (length(btrim(quote)) BETWEEN 1 AND 1000),
  source_title text NOT NULL CHECK (length(btrim(source_title)) BETWEEN 1 AND 300),
  source_url   text NOT NULL CHECK (source_url = '' OR source_url ~ '^https?://' AND length(source_url) <= 600),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refill_items_order ON harness.refill_items (order_id);

ALTER TABLE harness.refill_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE harness.refill_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON harness.refill_orders, harness.refill_items FROM PUBLIC, anon, authenticated;

-- The one way drafts come in for an order. As many as were ordered at most, for that country alone, and never as more than drafts.
-- None, with the reason: said once in HQ, and this game and country is not asked for again for a month. `p_more`: how many more
-- there would have been.
CREATE FUNCTION harness.refill_hand_in(p_order uuid, p_items jsonb, p_reason text DEFAULT '', p_more integer DEFAULT 0) RETURNS integer
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  o harness.refill_orders;
  v_type text;
  v_category uuid;
  v_count integer := jsonb_array_length(coalesce(p_items, '[]'::jsonb));
BEGIN
  SELECT * INTO o FROM harness.refill_orders WHERE id = p_order FOR UPDATE;
  IF o.id IS NULL THEN RAISE EXCEPTION 'No such order'; END IF;
  IF o.state <> 'open' THEN RAISE EXCEPTION 'This order is closed already'; END IF;
  IF NOT EXISTS (SELECT 1 FROM harness.policies WHERE key = 'local-content.refill.on' AND value = 'true'::jsonb) THEN RAISE EXCEPTION 'The refill is switched off'; END IF;
  IF v_count = 0 THEN
    UPDATE harness.refill_orders SET state = 'nothing', reason = left(btrim(p_reason), 400), rest_days = 30, closed_at = now() WHERE id = o.id;
    INSERT INTO harness.events (type, level, message) VALUES ('local_refill', 'info', left(format('Nothing new for %s in %s: %s', CASE o.game WHEN 'careerPath' THEN 'Career Path' ELSE 'Missing XI' END, upper(o.market), btrim(p_reason)), 1000));
    RETURN 0;
  END IF;
  IF v_count > o.wanted THEN RAISE EXCEPTION 'Ordered were %, handed in %', o.wanted, v_count; END IF;
  v_type := CASE o.game WHEN 'careerPath' THEN 'career_path' ELSE 'missing_xi' END;
  SELECT id INTO v_category FROM public.categories WHERE slug = 'local-football-' || o.market AND market_only;
  IF v_category IS NULL THEN RAISE EXCEPTION 'This country has no place for its questions'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) i WHERE i -> 'payload' ->> 'type' IS DISTINCT FROM v_type) THEN RAISE EXCEPTION 'Another kind of question than was ordered'; END IF;
  INSERT INTO public.questions (id, category_id, type, difficulty, status, prompt, visibility, ranked_eligible)
  SELECT (i ->> 'id')::uuid, v_category, v_type, i ->> 'difficulty', 'draft', i -> 'prompt', 'local', false FROM jsonb_array_elements(p_items) i;
  INSERT INTO public.question_payloads (question_id, payload) SELECT (i ->> 'id')::uuid, i -> 'payload' FROM jsonb_array_elements(p_items) i;
  INSERT INTO harness.refill_items (question_id, order_id, why, quote, source_title, source_url)
  SELECT (i ->> 'id')::uuid, o.id, i ->> 'why', i ->> 'quote', i ->> 'source_title', coalesce(i ->> 'source_url', '') FROM jsonb_array_elements(p_items) i;
  UPDATE harness.refill_orders SET state = 'filled', more = greatest(0, coalesce(p_more, 0)), closed_at = now() WHERE id = o.id;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION harness.refill_hand_in(uuid, jsonb, text, integer) FROM PUBLIC, anon, authenticated;

INSERT INTO harness.policies (key, value, note) VALUES
  ('local-content.refill.on', 'false', 'HQ orders careers and line-ups of a country by itself when they last less than local-content.floor days.')
ON CONFLICT (key) DO NOTHING;
