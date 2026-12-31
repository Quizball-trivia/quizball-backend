-- The gate 'spot_check' opens a question by its checks alone, so it has to know which text those checks were made on: a
-- question is open while it still is, word for word and in every language, what was checked. A change closes it at once, and
-- the checks open it again (harness.home-checks.ts). 'wait_for_good' stays as it was. No switch and no gate is touched.
-- Locks: public.daily_home_items ACCESS EXCLUSIVE for a moment (two thousand rows, read by no player while the switches are
-- off). It gives up after two seconds and is run again.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- harness.local_version of the text the checks passed. Null: they have not passed since this was written down, and
-- 'spot_check' opens nothing.
ALTER TABLE public.daily_home_items ADD COLUMN checked_version text CHECK (checked_version ~ '^[0-9a-f]{32}$');

-- What comes in ready was checked as it stands: the line's own questions, and those of the desk's shelf.
CREATE FUNCTION harness.home_item_as_checked() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  NEW.checked_version := (SELECT harness.local_version(q.prompt, p.payload) FROM public.questions q JOIN public.question_payloads p ON p.question_id = q.id WHERE q.id = NEW.question_id);
  RETURN NEW;
END $$;
CREATE TRIGGER home_item_as_checked BEFORE INSERT ON public.daily_home_items
  FOR EACH ROW WHEN (NEW.ready_at IS NOT NULL AND NEW.checked_version IS NULL) EXECUTE FUNCTION harness.home_item_as_checked();

-- Those that came in before, when nobody has touched the question since. The questions of everybody (public) get theirs from
-- the first look of the morning.
UPDATE public.daily_home_items h SET checked_version = harness.local_version(q.prompt, p.payload)
  FROM public.questions q JOIN public.question_payloads p ON p.question_id = q.id
 WHERE q.id = h.question_id AND q.visibility = 'local' AND h.ready_at IS NOT NULL AND greatest(q.updated_at, p.updated_at) <= h.created_at;

-- As in 20261231390200, and on 'spot_check': the checks passed for this very text; a wish for another wording has had its turn
-- once the text is another one; and any other "no" of a person holds, whatever the text says by now.
CREATE OR REPLACE FUNCTION harness.local_item_open(p_game text, p_country text, p_question uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH gate AS (SELECT harness.local_gate(p_country) = 'spot_check' AS by_checks),
  there AS (
    SELECT EXISTS (SELECT 1 FROM gate, public.daily_home_items h JOIN public.questions q ON q.id = h.question_id LEFT JOIN public.question_payloads p ON p.question_id = q.id
                    WHERE h.challenge_type = p_game AND h.market = p_country AND h.question_id = p_question AND h.ready_at IS NOT NULL AND h.out_at IS NULL
                      AND q.status = 'published' AND (q.visibility = 'local' OR (q.visibility = 'public' AND q.ranked_eligible))
                      AND (NOT gate.by_checks OR h.checked_version = harness.local_version(q.prompt, p.payload)))
        -- On the desk's own shelf, and only there. One that went into the bank is closed here for good, also when it is deleted there.
        OR EXISTS (SELECT 1 FROM harness.local_desk_questions d JOIN harness.local_desk_cards c ON c.question_id = d.id AND c.market = d.country AND c.challenge_type = d.game AND c.out_at IS NULL
                    WHERE d.id = p_question AND d.game = p_game AND d.country = p_country AND d.state = 'ready' AND d.bank_question_id IS NULL) AS yes),
  word AS (
    SELECT (SELECT m.mark FROM gate, harness.content_marks m CROSS JOIN LATERAL (SELECT m.text_seen = harness.local_text_now(p_question) AS now) t
             WHERE m.game = 'local-' || p_game AND m.shelf = 'home:' || p_country AND m.item_id = p_question::text
               AND CASE WHEN m.mark = 'good' THEN t.now
                        WHEN gate.by_checks AND m.reasons = '{unclear}' AND m.note LIKE 'change:%' THEN coalesce(t.now, true)
                        ELSE true END ORDER BY m.marked_at DESC, m.mark LIMIT 1) AS last)
  SELECT there.yes AND CASE WHEN gate.by_checks THEN coalesce(word.last, 'good') = 'good' AND NOT harness.question_in_doubt(p_question)
                            ELSE coalesce(word.last, '') = 'good' END
    FROM gate, there, word
$$;

REVOKE ALL ON FUNCTION harness.home_item_as_checked() FROM PUBLIC, anon, authenticated;
