-- Questions made by hand, with their proof, on the same shelf as the ordered ones: harness.local_desk_questions, never the
-- question bank. They come from a file (scripts/desk-questions-import.ts), so no order, round of writing or run stands behind
-- them; `by_hand` says what does. Their cards are open to every editor of the desk, whether orders are open or not. To players
-- they go the one way of all desk questions, the draw of 20261231290000: ready, called good, the country switched on.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE harness.local_desk_questions
  -- {key, made_by, quotes: [{url, title, quote, …}], checks: {source, blind, language, …: {state, by?, note?}}}. Null: made for an order.
  ADD COLUMN by_hand jsonb,
  ALTER COLUMN brief_id DROP NOT NULL,
  ALTER COLUMN order_id DROP NOT NULL,
  ALTER COLUMN writer_run DROP NOT NULL,
  DROP CONSTRAINT local_desk_questions_checked,
  DROP CONSTRAINT local_desk_questions_ready,
  ADD CONSTRAINT local_desk_questions_checked CHECK (by_hand IS NOT NULL OR state NOT IN ('checked', 'translated', 'ready') OR (checker_maker IS NOT NULL AND prover_maker IS NOT NULL AND comparer_maker IS NOT NULL AND proof IS NOT NULL AND compared IS NOT NULL)),
  ADD CONSTRAINT local_desk_questions_ready CHECK (by_hand IS NOT NULL OR state <> 'ready' OR (translator_maker IS NOT NULL AND reader_run IS NOT NULL AND reader_maker IS NOT NULL AND harness.local_desk_whole(prompt, options))),
  -- An ordered one keeps its order and its run; one by hand has none and always its proof.
  ADD CONSTRAINT local_desk_questions_origin CHECK (CASE WHEN by_hand IS NULL THEN brief_id IS NOT NULL AND order_id IS NOT NULL AND writer_run IS NOT NULL
    ELSE brief_id IS NULL AND order_id IS NULL AND writer_run IS NULL AND proof IS NOT NULL AND harness.local_desk_whole(prompt, options) AND state IN ('written', 'ready') END),
  -- Ready, which the draw asks for, exactly when all three checks have passed and none of the others says no.
  ADD CONSTRAINT local_desk_questions_by_hand_ready CHECK (by_hand IS NULL OR (state = 'ready') = coalesce(
    by_hand #>> '{checks,source,state}' = 'passed' AND by_hand #>> '{checks,blind,state}' = 'passed' AND by_hand #>> '{checks,language,state}' = 'passed'
    AND coalesce(by_hand #>> '{checks,country,state}', '') <> 'failed' AND coalesce(by_hand #>> '{checks,repeat,state}', '') <> 'failed', false));

-- Like an ordered card it has no row among the home items and is not in the counters.
ALTER TABLE harness.local_desk_cards
  ADD COLUMN by_hand boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT local_desk_cards_one_origin CHECK (NOT by_hand OR order_id IS NULL);

NOTIFY pgrst, 'reload schema';
