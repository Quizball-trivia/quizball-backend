-- (No row has a room match yet, so nothing that runs now locks both tables in the other order.)
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_partner_ranked_entries_room_match' AND conrelid = 'public.partner_ranked_entries'::regclass) THEN
    ALTER TABLE public.partner_ranked_entries
      ADD CONSTRAINT fk_partner_ranked_entries_room_match FOREIGN KEY (room_match_id) REFERENCES public.room_matches(id) NOT VALID;
  END IF;
END $$;
