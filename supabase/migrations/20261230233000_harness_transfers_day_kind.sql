-- HQ → Content → Transfers: is the day the day of the move, or only the day of the news story the list cites?
SET LOCAL lock_timeout = '3s';

ALTER TABLE harness.transfers ADD COLUMN day_kind text CHECK (day_kind IN ('moved', 'news'));
