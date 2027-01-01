-- The settlement ledger for Kick Off: a player is settled once per match. Not CONCURRENTLY: the table is small (tens of
-- thousands of rows, none with a room match yet), and a concurrent build would run outside a transaction.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE UNIQUE INDEX IF NOT EXISTS uq_partner_ranked_entries_room_match_user
  ON public.partner_ranked_entries (room_match_id, user_id) WHERE room_match_id IS NOT NULL;
