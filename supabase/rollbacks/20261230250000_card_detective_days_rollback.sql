-- The days themselves stay in daily_card_detective_sets, which the game reads.
DELETE FROM harness.policies WHERE key IN ('days.card-detective.store', 'days.card-detective.ahead', 'days.card-detective.judge');
DROP TABLE IF EXISTS public.fifa_card_words;
DROP TABLE IF EXISTS public.card_detective_days;
