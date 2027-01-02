-- How many times a seat has dropped out of its running match. Freecroco's matches allow three (contract §7.1); no Quizball
-- rule reads it. A constant default: metadata only.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.room_seats ADD COLUMN IF NOT EXISTS absences integer NOT NULL DEFAULT 0;
