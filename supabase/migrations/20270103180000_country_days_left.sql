-- How many days a country's questions last for somebody who plays every day. HQ counts it itself every hour (harness.home-days.ts);
-- until it has, these are empty and the page says what the counters say.
SET LOCAL lock_timeout = '3s';
ALTER TABLE harness.local_desk_summaries
  ADD COLUMN days_left integer CHECK (days_left >= 0),
  -- Of how many players of the last seven days it is the fewest. 0: nobody played, so it is that of somebody new.
  ADD COLUMN days_players integer CHECK (days_players >= 0),
  ADD COLUMN days_counted_at timestamptz,
  -- Since when it is under the alarm. HQ says it once, and again only after it was over it.
  ADD COLUMN low_since timestamptz;

INSERT INTO harness.policies (key, value, note) VALUES
  ('labels.career_path', 'false', 'Career Path. At midnight UTC change up to five bank levels from member answers.')
ON CONFLICT (key) DO NOTHING;

-- As in 20270103170000, and for Career Path too.
CREATE OR REPLACE FUNCTION harness.undo_daily_levels(kind text, OUT restored int, OUT skipped int) LANGUAGE plpgsql AS $$
DECLARE
  daily text := CASE kind WHEN 'stat_sniper' THEN 'statSniper' WHEN 'missing_xi' THEN 'missingXi' WHEN 'career_path' THEN 'careerPath' END;
  wanted uuid[];
  mine uuid[];
  seen uuid[];
BEGIN
  IF daily IS NULL THEN RAISE EXCEPTION 'Unknown daily type'; END IF;
  -- The nightly count holds this row until it ends, so what it changes is put back too.
  UPDATE harness.policies SET value = 'false' WHERE key = 'labels.' || kind;
  WITH latest AS (
    SELECT DISTINCT ON (question_id) question_id, at, now
      FROM harness.label_changes WHERE game = daily ORDER BY question_id, id DESC
  )
  SELECT coalesce(array_agg(q.id), '{}') INTO wanted
    FROM latest l JOIN public.questions q ON q.id = l.question_id JOIN public.question_payloads qp ON qp.question_id = q.id
   WHERE q.type = kind AND q.difficulty = l.now AND q.updated_at = l.at AND qp.updated_at <= l.at
     AND NOT EXISTS (SELECT 1 FROM public.campaign_quiz_questions c WHERE c.question_id = q.id)
     AND NOT EXISTS (SELECT 1 FROM public.campaign_quiz_manual_questions m WHERE m.question_id = q.id);
  -- Held against the record again under the lock.
  SELECT coalesce(array_agg(x.id), '{}') INTO mine FROM (
    SELECT q.id FROM public.questions q JOIN public.question_payloads qp ON qp.question_id = q.id
     WHERE q.id = ANY(wanted) AND EXISTS (SELECT 1 FROM harness.label_changes c
       WHERE c.game = daily AND c.question_id = q.id AND c.at = q.updated_at AND c.now = q.difficulty AND qp.updated_at <= c.at)
     ORDER BY q.id FOR NO KEY UPDATE OF q, qp SKIP LOCKED
  ) x;
  -- One the Question Checker had read stays read: a level is not a part of what it reads.
  SELECT coalesce(array_agg(q.id), '{}') INTO seen
    FROM public.questions q JOIN public.question_payloads qp ON qp.question_id = q.id JOIN harness.question_watch w ON w.question_id = q.id
   WHERE q.id = ANY(mine) AND date_trunc('milliseconds', greatest(q.updated_at, qp.updated_at)) <= w.seen_at;
  UPDATE public.questions q SET difficulty = l.question_was FROM (
    SELECT DISTINCT ON (question_id) question_id, question_was
      FROM harness.label_changes WHERE game = daily AND question_id = ANY(mine) ORDER BY question_id, id DESC
  ) l WHERE q.id = l.question_id;
  GET DIAGNOSTICS restored = ROW_COUNT;
  UPDATE harness.question_watch w SET seen_at = greatest(w.seen_at, q.updated_at) FROM public.questions q WHERE q.id = w.question_id AND q.id = ANY(seen);
  skipped := cardinality(wanted) - restored;
END $$;
REVOKE ALL ON FUNCTION harness.undo_daily_levels(text) FROM PUBLIC;
